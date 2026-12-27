import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../../src/backends/types.js";
import { parseConfig, type Config } from "../../src/config/schema.js";
import type { ConfigStore } from "../../src/config/store.js";
import { Yuzhicai } from "../../src/core/yuzhicai.js";
import { UnsupportedCapabilityError } from "../../src/core/errors.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { runCli } from "../../src/cli/program.js";
import type { CliRuntime } from "../../src/cli/main.js";
import { listJobs } from "../../src/db/jobs.js";
import { listManagedSandboxes } from "../../src/db/sandboxes.js";
import { startBuilderHttp, type BuilderHttpInstance } from "../../src/server/http.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let db: AppDatabase;
let backend: FakeBackend;
let config: Config;
let http: BuilderHttpInstance | undefined;

const deliveryResult = {
  jobId: "server-job-1", sandboxId: "vm-delivered", project: "app", workspace: "/workspace/app",
  branch: "main", commit: "cafe123", snapshotRef: "snap-1",
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-member-"));
  db = createDatabase(":memory:");
  backend = new FakeBackend();
  http = await startBuilderHttp({
    token: "t",
    listen: "127.0.0.1:0",
    inspect: (name) => ({
      name, enabled: true, branch: "main", workspace: "/workspace/app", schedule: "1d",
      head: { snapshotId: "s1", snapshotRef: "snap-1", commit: "cafe123", branch: "main", builtAt: "2026-12-12T00:00:00Z", expiresAt: null, preparedBy: "builder" },
    }),
    deliver: async (name) => ({ ...deliveryResult, project: name }),
  });
  config = parseConfig({
    backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
    server: { url: `http://127.0.0.1:${http.port}`, token: "env:YZC_SERVER_TOKEN" },
    authorizations: { nexus: { host: "nexus.example.test", type: "basic_auth", args: { userName: "reader", password: "env:NEXUS_PASSWORD" }, availableInRuntime: true } },
    projects: {
      app: {
        repository: "https://git.example.test/team/app.git", branch: "main", enabled: true,
        snapshot: { authorizations: [], envs: {} },
        runtime: { authorizations: ["nexus"], envs: {} },
      },
    },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await http?.close();
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

const memberCore = (overrides: Partial<Backend> = {}) =>
  new Yuzhicai({
    db, config, store: {} as ConfigStore, backend: () => (Object.keys(overrides).length ? Object.assign(backend, overrides) : backend),
    jobsDir: join(directory, "jobs"), env: { YZC_SERVER_TOKEN: "t", NEXUS_PASSWORD: "real-canary" },
  });

describe("member mode", () => {
  it("requests a prepared head for create and retains it until explicit destruction", async () => {
    const client = memberCore();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await client.create({ project: "app" });
    expect(JSON.parse(String(fetchSpy.mock.calls[0]![1]?.body))).toEqual({ prepared: true });
    expect(client.sandboxes()).toEqual([result]);
    expect(backend.destroyed).toEqual([]);
    await client.destroy(result.sandboxId);
    expect(backend.destroyed).toEqual(["vm-delivered"]);
  });

  it("delivers from the builder, connects, applies the runtime phase and destroys on exit", async () => {
    const result = await memberCore().run({ project: "app", command: ["true"] });
    expect(result).toMatchObject({ exitCode: 0, descriptor: {
      project: "app", sandboxId: "vm-delivered", workspace: "/workspace/app", commit: "a82f9c1", snapshotRef: "snap-1",
    } });

    expect(backend.operations).toEqual([
      "connect:vm-delivered",
      "apply-network",
      "destroy:vm-delivered",
    ]);
    // The member's runtime phase carries the credential rule (control-plane state only).
    const applied = backend.appliedNetworks.at(-1)!;
    expect(applied.headers["nexus.example.test"]).toBeDefined();
    // Job records and the descriptor never persist the secret.
    const runJob = listJobs(db).find(({ type }) => type === "run");
    expect(JSON.stringify(runJob)).not.toContain("real-canary");
    expect(JSON.stringify(result.descriptor)).not.toContain("real-canary");

    const commands = backend.commands.map(({ argv, label }) => label ?? argv.join(" "));
    expect(commands.some((step) => step.includes("shell")) || commands.length > 0).toBe(true);
    expect(backend.commands.find(({ argv }) => argv.includes("rev-parse"))?.cwd).toBe("/workspace/app");

    expect(listJobs(db).find(({ type }) => type === "run")).toMatchObject({ status: "succeeded", projectId: "app" });
    expect(listManagedSandboxes(db).find(({ jobId }) => jobId === runJob?.id)?.status).toBe("destroyed");
  });

  it("resolves the head metadata from the builder", async () => {
    const descriptor = await memberCore().resolve("app");
    expect(descriptor).toMatchObject({ id: "s1", snapshotRef: "snap-1", commit: "cafe123", preparedAt: "2026-12-12T00:00:00Z" });
  });

  it("rejects --ref in member mode", async () => {
    await expect(memberCore().run({ project: "app", command: ["true"], ref: "v1.0" })).rejects.toBeInstanceOf(UnsupportedCapabilityError);
  });

  it("fails closed when the backend cannot reconnect to foreign sandboxes", async () => {
    const cannotReconnect: Partial<Backend> = {
      capabilities: () => ({
        nativeSnapshot: true, snapshotExpiration: true, concurrentSnapshotRestoration: true, snapshotDeletion: true,
        nativeHttpEgressHeaderReplacement: true, hostNetworkPolicy: true, pathNetworkPolicy: true,
        sandboxReconnection: false, sandboxLifetimeIndependentOfClient: true, detachedSandbox: false,
        pty: false, snapshotExternalAccess: null,
      }),
    };
    await expect(memberCore(cannotReconnect).run({ project: "app", command: ["true"] })).rejects.toThrow(/reconnection/);
    expect(backend.operations).toEqual([]);
  });

  it("destroys the sandbox and fails the job when the builder cannot deliver", async () => {
    await http!.close();
    http = undefined;
    await expect(memberCore().run({ project: "app", command: ["true"] })).rejects.toThrow(/unreachable/);
    expect(listJobs(db).at(-1)).toMatchObject({ status: "failed" });
  });

  it("the CLI rejects member configurations on builder commands", async () => {
    const runtime: CliRuntime = {
      db,
      core: memberCore(),
      config,
      store: { configFile: join(directory, "config.toml") } as unknown as ConfigStore,
      env: { YZC_SERVER_TOKEN: "t" },
      paths: {
        configFile: join(directory, "config.toml"), authorizationsFile: join(directory, "authorizations.toml"),
        runtimeFile: join(directory, "runtime.toml"), stateDir: directory,
        databaseFile: join(directory, "state.db"), jobsDir: join(directory, "jobs"),
      },
    };
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["prepare", "app"], {
      stdout: { write: (text: string) => { stdout.push(text); } } as NodeJS.WritableStream,
      stderr: { write: (text: string) => { stderr.push(text); } } as NodeJS.WritableStream,
      createRuntime: async () => runtime,
    });
    expect(exitCode).toBe(2);
    expect(stderr.join("")).toContain("snapshots are built by the builder");
  });
});

it.each(["initialize project shell", "rev-parse"])("stops before foreground execution when %s fails", async (step) => {
  backend.execHandler = ({ label, argv }) => ({
    exitCode: label === step || argv.includes(step) ? 9 : 0, stdout: "", stderr: "initialization failed",
  });
  await expect(memberCore().run({ project: "app", command: ["true"] })).rejects.toThrow(/initialization failed/);
  expect(backend.destroyed).toEqual(["vm-delivered"]);
  expect(backend.commands.some(({ argv }) => argv.includes("true"))).toBe(false);
});

it("keeps the member job leased during connection and running until foreground exit", async () => {
  const core = memberCore({
    connect: async (ref) => {
      expect((await core.recover()).interruptedJobs).toEqual([]);
      return ref;
    },
  });
  backend.execHandler = ({ argv }) => {
    if (argv.includes("true")) expect(listJobs(db)[0]?.status).toBe("running");
    return { exitCode: 0, stdout: "cafe123", stderr: "" };
  };
  await core.run({ project: "app", command: ["true"] });
});

it("cleans up a delivered sandbox even when connection fails", async () => {
  const core = memberCore({ connect: async () => { throw new Error("connection failed"); } });
  await expect(core.run({ project: "app", command: ["true"] })).rejects.toThrow(/connection failed/);
  expect(backend.destroyed).toEqual(["vm-delivered"]);
});

it("refuses a connection to an unexpected sandbox before applying member credentials", async () => {
  const core = memberCore({ connect: async () => ({ id: "unexpected" }) });
  await expect(core.create({ project: "app" })).rejects.toThrow(/unexpected sandbox/i);
  expect(backend.appliedNetworks).toEqual([]);
  expect(backend.destroyed).toEqual(["vm-delivered"]);
  expect(core.sandboxes()).toEqual([]);
});

it("uses the delivered workspace for shell setup", async () => {
  config.projects.app!.workspace = "/other";
  await memberCore().run({ project: "app", command: ["true"] });
  expect(backend.commands[0]?.cwd).toBe(deliveryResult.workspace);
});

it("enforces builder ownership through the public API", async () => {
  const core = memberCore();
  await expect(core.prepare("app")).rejects.toThrow(/builder/);
  await expect(core.build()).rejects.toThrow(/builder/);
  await expect(core.gc()).rejects.toThrow(/builder/);
  expect(() => core.pin("x")).toThrow(/builder/);
  expect(backend.operations).toEqual([]);
});

it("records a failed cleanup without exposing credentials", async () => {
  const core = memberCore({
    connect: async () => { throw new Error("offline"); },
    destroy: async () => { throw new Error("real-canary"); },
  });
  await expect(core.run({ project: "app", command: ["true"] })).rejects.toThrow(/cleanup failed/);
  expect(listManagedSandboxes(db)[0]?.status).toBe("orphaned");
  expect(listJobs(db)[0]?.error).not.toContain("real-canary");
});
