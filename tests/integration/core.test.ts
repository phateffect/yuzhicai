import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { parseConfig, type Authorization, type Config, type ProjectSpec } from "../../src/config/schema.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { createJob, getJob, listJobs } from "../../src/db/jobs.js";
import { acquireLease, createLease, listLeases, releaseLease } from "../../src/db/leases.js";
import { insertSnapshot, publishSnapshot } from "../../src/db/snapshots.js";
import { listManagedSandboxes, registerManagedSandbox } from "../../src/db/sandboxes.js";
import { Yuzhicai, type YuzhicaiOptions } from "../../src/core/yuzhicai.js";
import { UnsupportedCapabilityError } from "../../src/core/errors.js";
import { FakeBackend } from "../helpers/fake-backend.js";

const noAuthorizations = { authorizations: [], envs: {} };
const loopback = "localhost,127.0.0.1";

function project(overrides: Partial<ProjectSpec> = {}): ProjectSpec {
  return { repository: "https://example.test/app.git", enabled: true, trusted: false, snapshot: noAuthorizations, runtime: noAuthorizations, ...overrides };
}

function privateProject(overrides: Partial<ProjectSpec> = {}): ProjectSpec {
  return project({
    repository: "https://git.example.test/team/app.git",
    workspace: "/workspace/app",
    trusted: true,
    snapshot: { authorizations: ["gitlab", "nexus"], envs: { SNAPSHOT_ONLY: "prepare" } },
    runtime: { authorizations: ["nexus"], envs: { RUNTIME_ONLY: "run" } },
    ...overrides,
  });
}

const privateAuthorizations = {
  gitlab: {
    host: "git.example.test", type: "gitlab", args: { token: "env:GIT_TOKEN" }, availableInRuntime: false,
    env: { GITLAB_PHASE: "snapshot" },
  },
  nexus: {
    host: "nexus.example.test", type: "basic_auth", args: { userName: "reader", password: "env:NEXUS_PASSWORD" },
    availableInRuntime: true, env: { NEXUS_PHASE: "both" },
  },
} as const satisfies Record<string, Authorization>;

let directory: string;
let db: AppDatabase;
let config: Config;
let store: ConfigStore;
let backend: FakeBackend;
let core: Yuzhicai;

function newCore(env: Record<string, string> = {}, options: Pick<YuzhicaiOptions, "imageBuilder"> = {}) {
  return new Yuzhicai({ db, config, store, backend: () => backend, jobsDir: join(directory, "jobs"), env, ...options });
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-core-"));
  db = createDatabase(":memory:");
  backend = new FakeBackend();
  config = parseConfig({
    defaults: { network: "public", concurrency: 4 },
    backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base", concurrency: 1 },
    "network-profiles": { public: {} },
    projects: {
      app: project(),
      second: project({ repository: "https://example.test/second.git" }),
      disabled: project({ repository: "https://example.test/disabled.git", enabled: false }),
    },
  });
  store = new ConfigStore(join(directory, "config.toml"));
  await store.update((draft) => { Object.assign(draft, config); });
  core = newCore();
});

afterEach(async () => {
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

function seedSnapshot(id = "snapshot-1"): void {
  insertSnapshot(db, {
    id, projectId: "app", backendId: "aliyun", providerSnapshotRef: `opaque:${id}`,
    templateRef: "coding-base", gitCommit: "base-commit", createdAt: "2026-12-04T00:00:00.000Z",
    expiresAt: null, status: "pending", metadata: "{}",
  });
  publishSnapshot(db, id);
}

describe("Yuzhicai project API", () => {
  it("registers and removes projects through the TOML Config Store", async () => {
    await core.register("added", project({ repository: "https://example.test/added.git" }));
    expect((await store.load()).projects.added?.repository).toBe("https://example.test/added.git");
    await core.removeProject("added");
    expect((await store.load()).projects.added).toBeUndefined();
  });

  it("rejects disabled and unknown projects before touching the backend", async () => {
    await expect(core.prepare("disabled")).rejects.toThrow(/disabled/i);
    await expect(core.prepare("missing")).rejects.toThrow(/Unknown project: missing/);
    await expect(core.resolve("missing")).rejects.toThrow(/Unknown project/);
    expect(backend.operations).toEqual([]);
  });

  it("requires a configured backend", async () => {
    config.backend = undefined;
    await expect(core.prepare("app")).rejects.toThrow(/No \[backend\] is configured/);
    await expect(core.build()).rejects.toThrow(/No \[backend\] is configured/);
    expect(backend.operations).toEqual([]);
  });
});

describe("Yuzhicai.build", () => {
  const managed = (image: boolean) => parseConfig({
    backend: {
      provider: "aliyun", region: "cn-beijing", teamId: "team", template: { specs: ["1c1g", "1c2g"] },
      ...(image ? {
        image: { tag: "registry.example.test/team/yuzhicai:1", extraMiseTools: ["pi@latest"] },
        imageRegistry: { auth: { username: "reader", password: "env:REGISTRY_PASSWORD" } },
      } : {}),
    },
  }).backend!;

  it("builds and pushes the declared image before every declared template spec", async () => {
    config.backend = managed(true);
    const events: string[] = [];
    const buildTemplate = vi.fn(async (_signal: AbortSignal | undefined, size?: string) => {
      events.push(`template:${size}`);
      return { alias: size!, templateId: `tmpl-${size}` };
    });
    Object.assign(backend, { buildTemplate });
    core = newCore({ REGISTRY_PASSWORD: "registry-secret" }, {
      imageBuilder: async (plan, options) => {
        events.push(`image:${plan.tag}`);
        // The local engine uses the user's own login; the registry password only goes to the template builder.
        expect(plan.miseTools).toEqual(["fd@latest", "rg@latest", "pi@latest"]);
        expect(options).toMatchObject({ push: true });
        expect(JSON.stringify(options)).not.toContain("registry-secret");
        return { image: plan.tag, engine: "docker", platform: "linux/amd64", pushed: true };
      },
    });
    await expect(core.build()).resolves.toEqual({
      image: { image: "registry.example.test/team/yuzhicai:1", engine: "docker", platform: "linux/amd64", pushed: true },
      templates: [{ alias: "1c1g", templateId: "tmpl-1c1g" }, { alias: "1c2g", templateId: "tmpl-1c2g" }],
    });
    expect(events).toEqual(["image:registry.example.test/team/yuzhicai:1", "template:1c1g", "template:1c2g"]);
  });

  it("selects one target and resolves the builder's registry credential before any work", async () => {
    config.backend = managed(true);
    const buildTemplate = vi.fn(async (_signal: AbortSignal | undefined, size?: string) => ({ alias: size!, templateId: `tmpl-${size}` }));
    Object.assign(backend, { buildTemplate });
    const imageBuilder = vi.fn(async (plan: { tag: string }, options: { push: boolean }) => ({
      image: plan.tag, engine: "podman" as const, platform: "linux/amd64" as const, pushed: options.push,
    }));

    core = newCore({}, { imageBuilder });
    await expect(core.build({ template: true })).rejects.toThrow(/REGISTRY_PASSWORD/);
    await expect(core.build()).rejects.toThrow(/REGISTRY_PASSWORD/);
    expect(imageBuilder).not.toHaveBeenCalled();
    expect(buildTemplate).not.toHaveBeenCalled();

    core = newCore({ REGISTRY_PASSWORD: "secret" }, { imageBuilder });
    await expect(core.build({ template: true })).resolves.toEqual({
      templates: [{ alias: "1c1g", templateId: "tmpl-1c1g" }, { alias: "1c2g", templateId: "tmpl-1c2g" }],
    });
    expect(imageBuilder).not.toHaveBeenCalled();
    await expect(core.build({ image: true })).resolves.toMatchObject({ image: { pushed: true } });
    expect(imageBuilder.mock.calls[0]?.[1].push).toBe(true);
    await expect(core.build({ image: true, push: false })).resolves.toMatchObject({ image: { pushed: false } });
    expect(imageBuilder.mock.calls[1]?.[1].push).toBe(false);
  });

  it("refuses to build templates from an image the provider cannot pull", async () => {
    config.backend = parseConfig({
      backend: { provider: "aliyun", region: "cn-beijing", teamId: "team", template: { specs: ["1c1g"] }, image: { tag: "registry.example.test/team/yuzhicai:1", push: false } },
    }).backend;
    const imageBuilder = vi.fn(async (plan: { tag: string }, options: { push: boolean }) => ({ image: plan.tag, engine: "docker" as const, platform: "linux/amd64" as const, pushed: options.push }));
    core = newCore({}, { imageBuilder });
    await expect(core.build()).rejects.toThrow(/image\.push is disabled/);
    await expect(core.build({ push: false })).rejects.toThrow(/image\.push is disabled/);
    expect(imageBuilder).not.toHaveBeenCalled();
    await expect(core.build({ image: true })).resolves.toMatchObject({ image: { pushed: false } });
  });

  it("rejects a build with nothing declared", async () => {
    await expect(core.build()).rejects.toThrow(/Nothing to build/);
    await expect(core.build({ image: true })).rejects.toThrow(/Declare \[backend\.image\]/);
    await expect(core.build({ template: true })).rejects.toThrow(/Declare \[backend\.template\]/);
  });
});

describe("Yuzhicai concurrency", () => {
  it("allows only one prepare per project across competing callers", async () => {
    let release: (() => void) | undefined;
    let blocked = true;
    backend.execHandler = async (command) => {
      if (blocked) {
        blocked = false;
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return { exitCode: 0, stdout: command.argv.includes("rev-parse") ? "commit\n" : "", stderr: "" };
    };
    const other = newCore();
    const first = core.prepare("app");
    const second = other.prepare("app");
    const settled = Promise.allSettled([first, second]);
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    release?.();
    const results = await settled;
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
    expect(backend.operations.filter((operation) => operation === "create")).toHaveLength(1);
    expect((await core.resolve("app")).backend).toBe("aliyun");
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

  it("waits for the remaining projects before reporting a batch failure", async () => {
    vi.spyOn(backend, "create").mockRejectedValueOnce(new Error("first project failed"));
    await expect(core.prepareAll({ concurrency: 1 })).rejects.toThrow("first project failed");
    const jobsAtReturn = listJobs(db);
    // Let any outstanding work finish before closing the test database.
    await vi.waitFor(() => expect(backend.destroyed).toHaveLength(1));
    expect(jobsAtReturn.find(job => job.projectId === "second")?.status).toBe("succeeded");
    expect(listLeases(db)).toEqual([]);
  });
});

describe("Yuzhicai environment consumption", () => {
  it("reuses the head after repository or workspace changes (ADR-0016: no source verification)", async () => {
    const first = await core.prepare("app");
    for (const [field, value] of [
      ["repository", "https://example.test/replacement.git"],
      ["workspace", "/workspace/replacement"],
    ] as const) {
      (config.projects.app! as unknown as Record<string, unknown>)[field] = value;
      const result = await core.run({ project: "app", command: ["true"], ifMissing: "fail" });
      expect(result.descriptor.snapshotRef).toBe(first.snapshotRef);
      (config.projects.app! as unknown as Record<string, unknown>)[field] = field === "repository"
        ? "https://example.test/app.git" : "/workspace/app";
    }
    expect(backend.operations.filter((operation) => operation === "create")).toHaveLength(1);
    expect(backend.operations.some((operation) => operation.startsWith("restore:"))).toBe(true);
  });

  it("rejects snapshot reuse after the managed image changes", async () => {
    const managed = (image: string) => parseConfig({ backend: {
      provider: "aliyun", region: "cn-beijing", teamId: "team", template: { specs: ["1c1g"], image },
    } }).backend!;
    config.backend = managed("registry.example.test/team/yuzhicai:1");

    const first = await core.prepare("app");
    config.backend = managed("registry.example.test/team/yuzhicai:2");
    const replacement = await core.prepare("app");

    expect(replacement.id).not.toBe(first.id);
    expect(backend.operations.map((operation) => operation.split(":")[0])).toEqual([
      "create", "snapshot", "destroy", "create", "snapshot", "destroy",
    ]);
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
    expect(result.descriptor).toMatchObject({ sandboxId: "vm-1", backend: "aliyun", commit: "a82f9c1" });
    expect(backend.commands.at(-1)).toMatchObject({ argv: ["mise", "exec", "--", "exit", "23"], cwd: "/workspace/app" });
    expect(backend.destroyed).toEqual(["vm-1"]);
  });

  it("keeps foreground sandboxes recoverable and protects them with the active lease", async () => {
    seedSnapshot();
    backend.execHandler = async ({ argv }) => {
      if (argv.includes("true")) {
        expect(listManagedSandboxes(db)[0]?.status).toBe("ready");
        expect((await core.recover()).destroyedSandboxes).toEqual([]);
      }
      return { exitCode: 0, stdout: argv.includes("rev-parse") ? "commit" : "", stderr: "" };
    };
    await core.run({ project: "app", command: ["true"] });
    expect(backend.destroyed).toEqual(["vm-1"]);
    expect(listLeases(db)).toEqual([]);
  });

  it("never stores foreground arguments in step names or job logs", async () => {
    seedSnapshot();
    const argument = "argument-canary";
    backend.execHandler = ({ argv }) => {
      if (argv.includes(argument)) throw new Error("failed to start");
      return { exitCode: 0, stdout: "commit", stderr: "" };
    };
    await expect(core.run({ project: "app", command: ["tool", argument] })).rejects.toThrow("failed to start");
    const [job] = listJobs(db);
    expect(job?.currentStep).not.toContain(argument);
    expect(await readFile(join(directory, "jobs", `${job!.id}.log`), "utf8")).not.toContain(argument);
  });

  it("does not run the command without a Git commit", async () => {
    seedSnapshot();
    backend.execHandler = () => ({ exitCode: 0, stdout: "  ", stderr: "" });
    await expect(core.run({ project: "app", command: ["true"] })).rejects.toThrow(/commit/);
    expect(backend.commands.some(({ argv }) => argv.includes("true"))).toBe(false);
    expect(backend.destroyed).toEqual(["vm-1"]);
  });

  it("does not transfer ownership if cancelled while reading the final commit", async () => {
    seedSnapshot();
    const controller = new AbortController();
    core = new Yuzhicai({ db, config, store, backend: () => backend, jobsDir: directory, signal: controller.signal });
    backend.execHandler = ({ argv }) => {
      if (argv.includes("rev-parse")) controller.abort();
      return { exitCode: 0, stdout: "commit", stderr: "" };
    };
    await expect(core.create({ project: "app" })).rejects.toMatchObject({ exitCode: 130 });
    expect(core.sandboxes()).toEqual([]);
    expect(listJobs(db)[0]?.status).toBe("failed");
    expect(backend.destroyed).toEqual(["vm-1"]);
    expect(listLeases(db)).toEqual([]);
  });

  it("rejects a lost lease before handing over a detached sandbox", async () => {
    seedSnapshot();
    backend.execHandler = ({ argv }) => {
      if (argv.includes("rev-parse")) releaseLease(db, listLeases(db)[0]!);
      return { exitCode: 0, stdout: "commit", stderr: "" };
    };
    await expect(core.detach({ project: "app" })).rejects.toThrow(/lease lost/);
    expect(core.sandboxes()).toEqual([]);
    expect(backend.destroyed).toEqual(["vm-1"]);
  });

  it("does not repeat cleanup after recovery took over during initialization", async () => {
    seedSnapshot();
    backend.execHandler = async ({ argv }) => {
      if (argv.includes("rev-parse")) {
        releaseLease(db, listLeases(db)[0]!);
        await core.recover();
      }
      return { exitCode: 0, stdout: "commit", stderr: "" };
    };
    await expect(core.run({ project: "app", command: ["true"] })).rejects.toThrow(/lease lost/);
    expect(backend.destroyed).toEqual(["vm-1"]);
    expect(listManagedSandboxes(db)[0]?.status).toBe("destroyed");
    expect(listJobs(db)[0]?.status).toBe("interrupted");
  });

  it("records cleanup failure once even when the foreground command succeeded", async () => {
    seedSnapshot();
    const destroy = vi.spyOn(backend, "destroy").mockRejectedValue(new Error("busy"));
    await expect(core.run({ project: "app", command: ["true"] })).rejects.toThrow(/cleanup failed/);
    expect(destroy).toHaveBeenCalledOnce();
    expect(listManagedSandboxes(db)[0]?.status).toBe("orphaned");
    expect(listJobs(db)[0]).toMatchObject({ status: "failed", result: null });
    expect(listLeases(db)).toEqual([]);
  });

  it("does not report success while another process owns foreground cleanup", async () => {
    seedSnapshot();
    const other = createLease("destroy", "vm-1", "other");
    backend.execHandler = ({ argv }) => {
      if (argv.includes("true")) expect(acquireLease(db, other)).toBe(true);
      return { exitCode: 0, stdout: "commit", stderr: "" };
    };
    await expect(core.run({ project: "app", command: ["true"] })).rejects.toThrow(/cleanup/);
    expect(listJobs(db)[0]?.status).toBe("failed");
    expect(backend.destroyed).toEqual([]);
    releaseLease(db, other);
    await core.recover();
    expect(backend.destroyed).toEqual(["vm-1"]);
  });

  it("prepares a missing snapshot by default for foreground run", async () => {
    const result = await core.run({ project: "app", command: ["true"] });
    expect(result.descriptor.snapshotRef).toMatch(/^fake-snapshot:/);
    expect(backend.operations.map((operation) => operation.split(":")[0])).toEqual([
      "create", "snapshot", "destroy", "restore", "apply-network", "destroy",
    ]);
  });

  it("refreshes Git and mise with the snapshot phase, then delivers with the runtime phase", async () => {
    config.authorizations = structuredClone(privateAuthorizations);
    config.projects.app = privateProject();
    core = newCore({ GIT_TOKEN: "git-canary", NEXUS_PASSWORD: "nexus-canary" });
    seedSnapshot();
    const restored = vi.spyOn(backend, "restore");
    const applied = vi.spyOn(backend, "applyNetwork");
    const exec = vi.spyOn(backend, "exec");

    const result = await core.run({ project: "app", command: ["mise", "--version"] });

    // 1–2. The snapshot was restored with the access it was prepared with.
    const [snapshot, restoreOptions] = restored.mock.calls[0]!;
    expect(snapshot).toEqual({ ref: "opaque:snapshot-1" });
    expect(Object.keys(restoreOptions.network.headers)).toEqual(["git.example.test", "nexus.example.test"]);
    expect(restoreOptions.env).toEqual({
      GITLAB_PHASE: "snapshot", NEXUS_PHASE: "both", SNAPSHOT_ONLY: "prepare",
      NO_PROXY: `${loopback},git.example.test,nexus.example.test`, no_proxy: `${loopback},git.example.test,nexus.example.test`,
    });
    const argv = backend.commands.map(({ argv }) => argv);
    expect(argv).toEqual(expect.arrayContaining([
      ["git", "fetch", "--prune", "origin"],
      ["git", "reset", "--hard", "origin/HEAD"],
      ["mise", "install"],
      ["mise", "run", "prepare"],
    ]));
    expect(argv.filter(args => args.join(" ") === "mise run prepare")).toHaveLength(1);
    // 3. Every earlier credential is replaced by what the runtime phase selects ...
    expect(applied).toHaveBeenCalledTimes(1);
    expect(applied.mock.calls[0]?.[1].headers).toEqual({ "nexus.example.test": { Authorization: expect.stringMatching(/^Basic /) } });
    // ... so commands before the switch see the snapshot environment and the rest see the runtime one.
    const runtimeEnv = {
      NEXUS_PHASE: "both", RUNTIME_ONLY: "run",
      NO_PROXY: `${loopback},nexus.example.test`, no_proxy: `${loopback},nexus.example.test`,
    };
    const switchOrder = applied.mock.invocationCallOrder[0]!;
    for (const [index, call] of exec.mock.calls.entries()) {
      const beforeSwitch = exec.mock.invocationCallOrder[index]! < switchOrder;
      expect(call[1].env).toEqual(beforeSwitch ? restoreOptions.env : runtimeEnv);
    }
    const resetIndex = argv.findIndex((entry) => entry[1] === "reset");
    expect(resetIndex).toBeGreaterThan(argv.findIndex((entry) => entry[1] === "fetch"));
    expect(resetIndex).toBeLessThan(argv.findIndex((entry) => entry[1] === "install"));
    expect(argv.at(-1)).toEqual(["mise", "exec", "--", "mise", "--version"]);
    // 4. The delivered sandbox is initialized for the runtime phase.
    expect(backend.commands.findLast(({ label }) => label === "initialize project shell")?.env).toEqual(runtimeEnv);
    expect(result.descriptor).toMatchObject({ backend: "aliyun", driver: "e2b", commit: "a82f9c1" });
    expect(listJobs(db)[0]).toMatchObject({ type: "run", status: "succeeded", currentStep: "completed", backendId: "aliyun" });
    const log = await readFile(join(directory, "jobs", `${listJobs(db)[0]!.id}.log`), "utf8");
    expect(log).toContain("apply runtime authorizations");
    expect(log).not.toContain("git-canary");
    expect(log).not.toContain("nexus-canary");
  });

  it("checks out a requested ref with the snapshot phase's Git access", async () => {
    config.authorizations = structuredClone(privateAuthorizations);
    config.projects.app = privateProject({ branch: "main" });
    core = newCore({ GIT_TOKEN: "git-canary", NEXUS_PASSWORD: "nexus-canary" });
    seedSnapshot();
    await core.run({ project: "app", ref: "feature/demo", command: ["true"] });
    const argv = backend.commands.map(({ argv }) => argv);
    expect(argv).toContainEqual(["git", "checkout", "--detach", "feature/demo"]);
    expect(argv.some(([, operation]) => operation === "reset")).toBe(false);
    expect(backend.appliedNetworks.at(-1)?.headers).not.toHaveProperty("git.example.test");
  });

  it("applies the runtime authorizations only after the refresh and before delivery", async () => {
    config.authorizations = structuredClone(privateAuthorizations);
    config.projects.app = privateProject();
    core = newCore({ GIT_TOKEN: "git-canary", NEXUS_PASSWORD: "nexus-canary" });
    seedSnapshot();
    const descriptor = await core.detach({ project: "app" });
    expect(descriptor.sandboxId).toBe("vm-1");
    expect(backend.destroyed).toEqual([]);
    expect(backend.operations.slice(0, 1)).toEqual([expect.stringMatching(/^restore:opaque:snapshot-1$/)]);
    expect(backend.operations.at(-1)).toBe("apply-network");
    expect(backend.commands.at(-1)?.argv).toEqual(["git", "rev-parse", "HEAD"]);
    expect(getJob(db, listJobs(db)[0]!.id)).toMatchObject({ status: "succeeded", currentStep: "delivered" });
  });

  it("cleans up and redacts when the runtime authorizations cannot be applied", async () => {
    config.authorizations = structuredClone(privateAuthorizations);
    config.projects.app = privateProject();
    core = newCore({ GIT_TOKEN: "git-canary", NEXUS_PASSWORD: "nexus-canary" });
    seedSnapshot();
    backend.applyNetwork = async () => { throw new Error("provider rejected git-canary and nexus-canary"); };
    await expect(core.run({ project: "app", command: ["true"] })).rejects.toThrow(/provider rejected \[REDACTED\] and \[REDACTED\]/);
    expect(backend.destroyed).toEqual(["vm-1"]);
    const job = listJobs(db)[0]!;
    expect(job).toMatchObject({ status: "failed", currentStep: "apply runtime authorizations" });
    expect(job.error).not.toContain("canary");
    expect(backend.commands.map(({ argv }) => argv)).toContainEqual(["mise", "run", "prepare"]);
    expect(backend.commands.map(({ argv }) => argv.at(-1))).not.toContain("true");
  });

  it("keeps a failed initialization visible when the sandbox cannot be destroyed", async () => {
    config.authorizations = structuredClone(privateAuthorizations);
    config.projects.app = privateProject();
    core = newCore({ GIT_TOKEN: "git-canary", NEXUS_PASSWORD: "nexus-canary" });
    seedSnapshot();
    backend.applyNetwork = async () => { throw new Error("network update failed"); };
    backend.destroy = async () => { throw new Error("delete failed for git-canary"); };
    await expect(core.run({ project: "app", command: ["true"] })).rejects.toThrow(/network update failed.*delete failed for \[REDACTED\]/s);
    expect(listManagedSandboxes(db)[0]?.status).toBe("orphaned");
    expect(listJobs(db)[0]?.error).not.toContain("git-canary");
  });

  it("merges common and runtime authorization env for the delivered sandbox", async () => {
    config.defaults.env = { HTTPS_PROXY: "http://proxy.example.test:1080", COMMON_ONLY: "common", SHARED: "common" };
    config.authorizations.selected = {
      host: "nexus.example.test", type: "header", args: { header: "X-Key", value: "env:AUTH_TOKEN" },
      availableInRuntime: true, env: { AUTH_ONLY: "selected", SHARED: "authorization" },
    };
    config.authorizations.unused = {
      host: "unused.example.test", type: "header", args: { header: "X-Key", value: "env:AUTH_TOKEN" },
      availableInRuntime: true, env: { UNSELECTED: "unused" },
    };
    config.projects.app!.trusted = true;
    config.projects.app!.runtime.authorizations = ["selected"];
    config.projects.app!.runtime.envs = { PROJECT_ONLY: "project", SHARED: "project" };
    core = newCore({ AUTH_TOKEN: "real-canary" });
    seedSnapshot();
    const restored = vi.spyOn(backend, "restore");
    const runtimeEnv = {
      HTTPS_PROXY: "http://proxy.example.test:1080", COMMON_ONLY: "common", AUTH_ONLY: "selected",
      PROJECT_ONLY: "project", SHARED: "project", NO_PROXY: `${loopback},nexus.example.test`, no_proxy: `${loopback},nexus.example.test`,
    };
    await core.run({ project: "app", command: ["java", "-version"] });
    await core.detach({ project: "app" });

    expect(restored).toHaveBeenCalledTimes(2);
    for (const [, options] of restored.mock.calls) {
      expect(options.env).toMatchObject({ COMMON_ONLY: "common", SHARED: "common", NO_PROXY: loopback, no_proxy: loopback });
      expect(options.env).not.toHaveProperty("AUTH_ONLY");
    }
    // The delivered sandbox runs its shell initialization and every later command with the runtime environment.
    for (const command of backend.commands.slice(-2)) {
      expect(command.env).toEqual(runtimeEnv);
      expect(command.env).not.toHaveProperty("UNSELECTED");
      expect(JSON.stringify(command.env)).not.toContain("real-canary");
    }
    expect(backend.commands).toContainEqual(expect.objectContaining({ argv: ["mise", "exec", "--", "java", "-version"], env: runtimeEnv }));
  });

  it("cleans up the sandbox when a foreground command is cancelled", async () => {
    seedSnapshot();
    const controller = new AbortController();
    const cancellable = new Yuzhicai({
      db, config, store, backend: () => backend, jobsDir: join(directory, "jobs"), env: {}, signal: controller.signal,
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

  it("does not resolve build secrets on warm create and applies only runtime access", async () => {
    config.authorizations = structuredClone(privateAuthorizations);
    config.projects.app = privateProject();
    core = newCore({ NEXUS_PASSWORD: "runtime-canary" });
    seedSnapshot();
    const restore = vi.spyOn(backend, "restore");
    await core.create({ project: "app" });
    expect(restore.mock.calls[0]![1].network.headers).toEqual({});
    expect(Object.keys(backend.appliedNetworks[0]!.headers)).toEqual(["nexus.example.test"]);
    expect(JSON.stringify(core.sandboxes())).not.toContain("runtime-canary");
  });

  it("builds a missing head once with two prepare passes unless disabled", async () => {
    await expect(core.create({ project: "app", ifMissing: "fail" })).rejects.toThrow();
    expect(backend.operations).toEqual([]);
    await core.create({ project: "app" });
    expect(backend.commands.filter(c => c.argv.join(" ") === "mise run prepare")).toHaveLength(2);
    expect(backend.snapshotNames).toHaveLength(1);
    expect(backend.destroyed).toEqual(["vm-1"]);
    expect(core.sandboxes()).toMatchObject([{ sandboxId: "vm-2" }]);
  });

  it("excludes foreground deliveries and serializes concurrent destroys", async () => {
    seedSnapshot();
    registerManagedSandbox(db, {
      id: "other", backendId: "aliyun", providerSandboxRef: "foreign", jobId: null, status: "delivered",
      createdAt: new Date().toISOString(), expiresAt: null, metadata: "{}",
    });
    await expect(core.destroy("foreign")).rejects.toThrow();
    const descriptor = await core.detach({ project: "app" });
    expect(core.sandboxes()).toEqual([descriptor]);
    const first = core.destroy(descriptor.sandboxId);
    await expect(newCore().destroy(descriptor.sandboxId)).rejects.toThrow(/in progress/);
    await first;
    expect(backend.destroyed).toEqual([descriptor.sandboxId]);
  });

  it("rejects empty commit evidence before handing over a detached sandbox", async () => {
    seedSnapshot();
    backend.execHandler = () => ({ exitCode: 0, stdout: "", stderr: "" });
    await expect(core.create({ project: "app" })).rejects.toThrow(/commit/);
    expect(core.sandboxes()).toEqual([]);
    expect(backend.destroyed).toEqual(["vm-1"]);
  });

  it("keeps independent detached records across clients and retries failed destruction", async () => {
    seedSnapshot();
    const first = await core.create({ project: "app" });
    const second = await core.create({ project: "app" });
    expect(first.sandboxId).not.toBe(second.sandboxId);
    const client = newCore({});
    await client.recover();
    expect(client.sandboxes()).toHaveLength(2);
    vi.spyOn(backend, "destroy").mockRejectedValueOnce(new Error("busy"));
    await expect(client.destroy(first.sandboxId)).rejects.toThrow("busy");
    expect(client.sandboxes()).toHaveLength(2);
    await client.destroy(first.sandboxId);
    expect(client.sandboxes()).toEqual([second]);
    config.backend!.teamId = "another-team";
    expect(client.sandboxes()).toEqual([]);
    await expect(client.destroy(second.sandboxId)).rejects.toThrow();
    expect(backend.destroyed).toEqual([first.sandboxId]);
  });

  it("rejects create before cold prepare when lifetime is unverified", async () => {
    const capabilities = backend.capabilities();
    backend.capabilities = () => ({ ...capabilities, sandboxLifetimeIndependentOfClient: null });
    await expect(core.create({ project: "app" })).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(backend.operations).toEqual([]);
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
  it("records unsupported legacy sandboxes and continues recovery", async () => {
    for (const backendId of ["gondolin", "aliyun"]) registerManagedSandbox(db, {
      id: backendId, backendId, providerSandboxRef: `vm-${backendId}`, jobId: null,
      status: "preparing", createdAt: "2020-01-01T00:00:00.000Z", expiresAt: null, metadata: "{}",
    });
    const lookup = vi.fn(() => backend);
    core = new Yuzhicai({ config, store, db, jobsDir: directory, backend: lookup });
    const result = await core.recover();
    expect(result.orphanedSandboxes).toEqual(["gondolin"]);
    expect(result.destroyedSandboxes).toEqual(["aliyun"]);
    expect(lookup.mock.calls).toEqual([["aliyun"]]);
  });

  it("interrupts stale jobs and never destroys delivered sandboxes", async () => {
    createJob(db, {
      id: "stale-job", type: "prepare", projectId: "app", backendId: "aliyun", status: "running",
      currentStep: "snapshot", attempt: 1, createdAt: "2020-01-01T00:00:00.000Z",
      startedAt: "2020-01-01T00:00:00.000Z", finishedAt: null, error: null, result: null,
    });
    registerManagedSandbox(db, {
      id: "temporary", backendId: "aliyun", providerSandboxRef: "vm-temp", jobId: "stale-job",
      status: "preparing", createdAt: "2020-01-01T00:00:00.000Z", expiresAt: null, metadata: "{}",
    });
    registerManagedSandbox(db, {
      id: "delivered", backendId: "aliyun", providerSandboxRef: "vm-delivered", jobId: null,
      status: "delivered", createdAt: "2020-01-01T00:00:00.000Z", expiresAt: null, metadata: "{}",
    });

    await core.recover();
    expect(getJob(db, "stale-job")?.status).toBe("interrupted");
    expect(backend.destroyed).toContain("vm-temp");
    expect(backend.destroyed).not.toContain("vm-delivered");
  });
});

it("rejects member-only branch options before standalone provisioning", async () => {
  await expect(core.run({ project: "app", branch: "topic", command: ["true"] })).rejects.toThrow(/member/);
  expect(backend.operations).toEqual([]);
});

it("refreshes the configured repository even when reusing a previous head", async () => {
  seedSnapshot();
  config.projects.app!.repository = "https://example.test/new.git";
  await core.run({ project: "app", command: ["true"] });
  const git = backend.commands.filter(({ argv }) => argv[0] === "git");
  expect(git[0]?.argv).toEqual(["git", "remote", "set-url", "origin", config.projects.app!.repository]);
  expect(git[1]?.argv).toContain("fetch");
});
