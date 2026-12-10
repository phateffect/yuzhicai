import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { createJob, getJob } from "../../src/db/jobs.js";
import { insertSnapshot, publishSnapshot } from "../../src/db/snapshots.js";
import { registerManagedSandbox } from "../../src/db/sandboxes.js";
import { Yuzhicai } from "../../src/core/yuzhicai.js";
import { UnsupportedCapabilityError } from "../../src/core/errors.js";
import { snapshotSource } from "../../src/snapshots/source.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let db: AppDatabase;
let config: Config;
let store: ConfigStore;
let backend: FakeBackend;
let core: Yuzhicai;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-core-"));
  db = createDatabase(":memory:");
  backend = new FakeBackend();
  config = parseConfig({
    defaults: { backend: "local", network: "public", concurrency: 4 },
    backends: { local: { driver: "gondolin", template: "coding-base", concurrency: 1 } },
    "network-profiles": { public: {} },
    projects: {
      app: { repository: "https://example.test/app.git", backends: ["local"] },
      second: { repository: "https://example.test/second.git", backends: ["local"] },
      disabled: { repository: "https://example.test/disabled.git", backends: ["local"], enabled: false },
    },
  });
  store = new ConfigStore(join(directory, "config.toml"));
  await store.update((draft) => { Object.assign(draft, config); });
  core = new Yuzhicai({
    db, config, store, backend: () => backend,
    snapshotsDir: join(directory, "snapshots"), jobsDir: join(directory, "jobs"), env: {},
  });
});

afterEach(async () => {
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

function seedSnapshot(id = "snapshot-1"): void {
  insertSnapshot(db, {
    id, projectId: "app", backendId: "local", providerSnapshotRef: `/fake/${id}.qcow2`,
    templateRef: "coding-base", gitCommit: "base-commit", createdAt: "2026-12-04T00:00:00.000Z",
    expiresAt: null, status: "pending", metadata: JSON.stringify({ source: snapshotSource(config.projects.app!, config.backends.local!) }),
  });
  publishSnapshot(db, id);
}

describe("Yuzhicai project API", () => {
  it("registers and removes projects through the TOML Config Store", async () => {
    await core.register("added", { repository: "https://example.test/added.git", backends: ["local"], enabled: true, trusted: false });
    expect((await store.load()).projects.added?.repository).toBe("https://example.test/added.git");
    await core.removeProject("added");
    expect((await store.load()).projects.added).toBeUndefined();
  });

  it("rejects disabled projects", async () => {
    await expect(core.prepare("disabled")).rejects.toThrow(/disabled/i);
  });
});

describe("Yuzhicai concurrency", () => {
  it("allows only one prepare per project/backend across competing callers", async () => {
    let release: (() => void) | undefined;
    let blocked = true;
    backend.execHandler = async (command) => {
      if (blocked) {
        blocked = false;
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return { exitCode: 0, stdout: command.argv.includes("rev-parse") ? "commit\n" : "", stderr: "" };
    };
    const other = new Yuzhicai({
      db, config, store, backend: () => backend,
      snapshotsDir: join(directory, "other-snapshots"), jobsDir: join(directory, "other-jobs"), env: {},
    });
    const first = core.prepare("app");
    const second = other.prepare("app");
    const settled = Promise.allSettled([first, second]);
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    release?.();
    const results = await settled;
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
    expect(backend.operations.filter((operation) => operation === "create")).toHaveLength(1);
  });

  it("enforces the configured backend concurrency across projects", async () => {
    let active = 0;
    let maximum = 0;
    backend.execHandler = async (command) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return { exitCode: 0, stdout: command.argv.includes("rev-parse") ? "commit\n" : "", stderr: "" };
    };
    await core.prepareAll();
    expect(maximum).toBe(1);
  });
});

describe("Yuzhicai environment consumption", () => {
  it("rejects credentialed overrides before preparing a missing snapshot", async () => {
    config["network-profiles"].private = {
      denied: [], paths: {}, headers: { "example.test": { Authorization: "env:GIT_TOKEN" } },
    };
    await expect(core.launch({ project: "app", network: "private" })).rejects.toThrow(/explicitly trusted/i);
    expect(backend.operations).toEqual([]);
  });

  it.each([
    ["repository", "https://example.test/replacement.git"],
    ["workspace", "/workspace/replacement"],
  ] as const)("rejects reuse after %s changes", async (field, value) => {
    const first = await core.prepare("app");
    config.projects.app![field] = value;
    await expect(core.launch({ project: "app", ifMissing: "fail" })).rejects.toThrow(/snapshot/i);
    const replacement = await core.prepare("app");
    expect(replacement.id).not.toBe(first.id);
    expect(backend.operations.filter((operation) => operation === "create")).toHaveLength(2);
    expect(backend.operations.some((operation) => operation.startsWith("restore:"))).toBe(false);
    expect(backend.commands.findLast(({ argv }) => argv[1] === "clone")?.argv).toContain(value);
  });

  it("rejects snapshot reuse after the managed base image changes", async () => {
    const managed = (image: string) => parseConfig({ backends: { cloud: {
      driver: "e2b", provider: "aliyun", build: {
        region: "cn-beijing", teamId: "team", cpu: 1, memoryGiB: 1, image, prebuilt: true,
      },
    } } }).backends.cloud!;
    config.backends.cloud = managed("registry.example.test/team/yuzhicai:1");
    config.defaults.backend = "cloud";
    config.projects.app!.backends = ["cloud"];

    const first = await core.prepare("app");
    config.backends.cloud = managed("registry.example.test/team/yuzhicai:2");
    const replacement = await core.prepare("app");

    expect(replacement.id).not.toBe(first.id);
    expect(backend.operations.map((operation) => operation.split(":")[0])).toEqual([
      "create", "snapshot", "destroy", "create", "snapshot", "destroy",
    ]);
  });

  it("launches an initialized native handle and transfers disposal ownership", async () => {
    seedSnapshot();
    const environment = await core.launch({ project: "app", ref: "feature/demo" });
    expect(environment.descriptor).toMatchObject({
      project: "app", backend: "local", sandboxId: "vm-1", snapshotRef: "/fake/snapshot-1.qcow2",
      commit: "a82f9c1",
    });
    expect(environment.native).toEqual({ id: "vm-1" });
    expect(backend.commands.map(({ argv }) => argv)).toEqual(expect.arrayContaining([
      ["git", "checkout", "--detach", "feature/demo"],
      ["mise", "install"],
      ["mise", "run", "prepare"],
    ]));
    expect(backend.destroyed).toEqual([]);
    await environment.dispose();
    await environment.dispose();
    expect(backend.destroyed).toEqual(["vm-1"]);
  });

  it("runs a foreground command, propagates its exit code and destroys the sandbox", async () => {
    seedSnapshot();
    backend.execHandler = (command) => ({
      exitCode: command.argv[3] === "exit" ? 23 : 0,
      stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : "",
      stderr: "",
    });
    const result = await core.run({ project: "app", command: ["exit", "23"] });
    expect(result.exitCode).toBe(23);
    expect(result.descriptor.sandboxId).toBe("vm-1");
    expect(backend.commands.at(-1)).toMatchObject({ argv: ["mise", "exec", "--", "exit", "23"], cwd: "/workspace/app" });
    expect(backend.destroyed).toEqual(["vm-1"]);
  });

  it("prepares a missing snapshot by default for foreground run", async () => {
    const result = await core.run({ project: "app", command: ["true"] });
    expect(result.descriptor.snapshotRef).toMatch(/^fake-snapshot:/);
    expect(backend.operations.map((operation) => operation.split(":")[0])).toEqual([
      "create", "snapshot", "destroy", "restore", "destroy",
    ]);
  });

  it("injects common and selected authorization env into run, launch and detach", async () => {
    config.defaults.env = { HTTPS_PROXY: "http://proxy.example.test:1080", COMMON_ONLY: "common", SHARED: "common" };
    config.authorization.selected = {
      host: "nexus.example.test", type: "header", args: ["X-Key", "env:AUTH_TOKEN"],
      env: { AUTH_ONLY: "selected", SHARED: "authorization" },
    };
    config.authorization.unused = {
      host: "unused.example.test", type: "header", args: ["X-Key", "env:AUTH_TOKEN"], env: { UNSELECTED: "unused" },
    };
    config.projects.app!.authorizations = ["selected"];
    config.projects.app!.trusted = true;
    config.projects.app!.env = { PROJECT_ONLY: "project", SHARED: "project" };
    core = new Yuzhicai({
      db, config, store, backend: () => backend,
      snapshotsDir: join(directory, "snapshots"), jobsDir: join(directory, "jobs"), env: { AUTH_TOKEN: "real-canary" },
    });
    const restored = vi.spyOn(backend, "restore");
    const env = {
      HTTPS_PROXY: "http://proxy.example.test:1080",
      COMMON_ONLY: "common",
      AUTH_ONLY: "selected",
      PROJECT_ONLY: "project",
      SHARED: "project",
      NO_PROXY: "localhost,127.0.0.1,nexus.example.test",
      no_proxy: "localhost,127.0.0.1,nexus.example.test",
    };

    seedSnapshot();
    await core.run({ project: "app", command: ["java", "-version"] });
    const launched = await core.launch({ project: "app" });
    await launched.dispose();
    await core.detach({ project: "app" });

    expect(restored).toHaveBeenCalledTimes(3);
    for (const call of restored.mock.calls) {
      expect(call[1]).toMatchObject({ env });
      expect(JSON.stringify(call[1].env)).not.toContain("real-canary");
    }
    expect(backend.commands.length).toBeGreaterThan(0);
    for (const command of backend.commands) {
      expect(command.env).toEqual(env);
      expect(command.env).not.toHaveProperty("UNSELECTED");
      expect(JSON.stringify(command.env)).not.toContain("real-canary");
    }
    expect(backend.commands).toContainEqual(expect.objectContaining({
      argv: ["mise", "exec", "--", "java", "-version"], env,
    }));
  });

  it("cleans up the sandbox when a foreground command is cancelled", async () => {
    seedSnapshot();
    const controller = new AbortController();
    const cancellable = new Yuzhicai({
      db, config, store, backend: () => backend, snapshotsDir: join(directory, "snapshots"),
      jobsDir: join(directory, "jobs"), env: {}, signal: controller.signal,
    });
    let started = false;
    backend.execHandler = async (command) => {
      if (command.argv[3] !== "sleep") {
        return { exitCode: 0, stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : "", stderr: "" };
      }
      started = true;
      return await new Promise<never>((_resolve, reject) => {
        command.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    };
    const running = cancellable.run({ project: "app", command: ["sleep", "60"] });
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(running).rejects.toThrow(/cancelled/i);
    expect(backend.destroyed).toEqual(["vm-1"]);
  });

  it("rejects PTY execution before restore when the backend has no PTY capability", async () => {
    const capabilities = backend.capabilities();
    vi.spyOn(backend, "capabilities").mockReturnValue({ ...capabilities, pty: false });
    await expect(core.run({ project: "app", command: ["bash"], pty: true })).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(backend.operations).toEqual([]);
  });

  it("delivers a detached sandbox only after initialization", async () => {
    seedSnapshot();
    const descriptor = await core.detach({ project: "app" });
    expect(descriptor.sandboxId).toBe("vm-1");
    expect(backend.destroyed).toEqual([]);
  });

  it("fails closed when detached lifetime is unsupported or unverified", async () => {
    const capabilities = backend.capabilities();
    vi.spyOn(backend, "capabilities").mockReturnValue({
      ...capabilities, detachedSandbox: null, sandboxLifetimeIndependentOfClient: null,
    });
    await expect(core.detach({ project: "app" })).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(backend.operations).toEqual([]);
  });
});

describe("Yuzhicai.recover", () => {
  it("interrupts stale jobs and never destroys delivered sandboxes", async () => {
    createJob(db, {
      id: "stale-job", type: "prepare", projectId: "app", backendId: "local", status: "running",
      currentStep: "snapshot", attempt: 1, createdAt: "2020-01-01T00:00:00.000Z",
      startedAt: "2020-01-01T00:00:00.000Z", finishedAt: null, error: null, result: null,
    });
    registerManagedSandbox(db, {
      id: "temporary", backendId: "local", providerSandboxRef: "vm-temp", jobId: "stale-job",
      status: "preparing", createdAt: "2020-01-01T00:00:00.000Z", expiresAt: null, metadata: "{}",
    });
    registerManagedSandbox(db, {
      id: "delivered", backendId: "local", providerSandboxRef: "vm-delivered", jobId: null,
      status: "delivered", createdAt: "2020-01-01T00:00:00.000Z", expiresAt: null, metadata: "{}",
    });

    await core.recover();
    expect(getJob(db, "stale-job")?.status).toBe("interrupted");
    expect(backend.destroyed).toContain("vm-temp");
    expect(backend.destroyed).not.toContain("vm-delivered");
  });
});
