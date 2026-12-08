import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { getSnapshot, getSnapshotHead, insertSnapshot, publishSnapshot } from "../../src/db/snapshots.js";
import { acquireLease, listLeases, releaseLease } from "../../src/db/leases.js";
import { listJobs } from "../../src/db/jobs.js";
import { listManagedSandboxes } from "../../src/db/sandboxes.js";
import { PrepareEngine } from "../../src/prepare/engine.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let db: AppDatabase;
let config: Config;
let backend: FakeBackend;
let engine: PrepareEngine;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-prepare-"));
  db = createDatabase(":memory:");
  backend = new FakeBackend();
  config = parseConfig({
    defaults: { backend: "local", network: "company" },
    backends: { local: { driver: "gondolin", template: "coding-base" } },
    "network-profiles": {
      company: { headers: { "git.example.test": { Authorization: "env:GIT_TOKEN" } } },
    },
    projects: {
      app: {
        repository: "https://git.example.test/team/app.git",
        branch: "main",
        backends: ["local"],
        trusted: true,
      },
    },
  });
  engine = new PrepareEngine({
    db,
    config,
    backend: () => backend,
    jobsDir: join(directory, "jobs"),
    env: { GIT_TOKEN: "real-canary" },
  });
});

afterEach(async () => {
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

describe("PrepareEngine", () => {
  it("publishes only after the complete initial prepare succeeds", async () => {
    const descriptor = await engine.prepare("app", "local");
    expect(descriptor).toMatchObject({
      project: "app", backend: "local", driver: "gondolin", commit: "a82f9c1",
      workspace: "/workspace/app", snapshotRef: `fake-snapshot:${descriptor.id}`,
    });
    expect(getSnapshotHead(db, "app", "local")?.snapshotId).toBe(descriptor.id);
    expect(backend.operations[0]).toBe("create");
    expect(backend.operations.at(-1)).toBe("destroy:vm-1");
    expect(backend.commands.map(({ argv }) => argv)).toEqual(expect.arrayContaining([
      ["mise", "--yes", "trust"],
      ["mise", "install"],
      ["mise", "run", "prepare"],
      ["sync"],
    ]));
    expect(listJobs(db)[0]).toMatchObject({ status: "succeeded", currentStep: "published" });
    expect(listManagedSandboxes(db)[0]?.status).toBe("destroyed");
    expect(JSON.stringify(descriptor)).not.toContain("real-canary");
  });

  it("restores latest for incremental and creates from template for clean", async () => {
    await engine.prepare("app", "local");
    await engine.prepare("app", "local");
    await engine.prepare("app", "local", { clean: true });
    const kinds = backend.operations.map((operation) => operation.split(":")[0]);
    expect(kinds).toEqual([
      "create", "snapshot", "destroy",
      "restore", "snapshot", "destroy",
      "create", "snapshot", "destroy",
    ]);
  });

  it("passes only configured prepare env and merges all effective credential hosts into both proxy bypass variables", async () => {
    config.authorization.registry = { host: "nexus.example.test", type: "header", args: ["X-Key", "env:GIT_TOKEN"] };
    config.projects.app!.authorizations = ["registry"];
    config["network-profiles"].company!.headers["unused.example.test"] = {};
    config.projects.app!.prepareEnv = {
      HTTPS_PROXY: "http://proxy.example.test:1080",
      NO_PROXY: "localhost, GIT.EXAMPLE.TEST",
      no_proxy: "other.example.test,localhost",
      ORG_GRADLE_PROJECT_nexusUsername: "fakeUser",
    };
    const bypass = "localhost,127.0.0.1,git.example.test,other.example.test,nexus.example.test";
    await engine.prepare("app", "local");
    expect(backend.commands.length).toBeGreaterThan(0);
    for (const command of backend.commands) {
      expect(command.env).toEqual({ ...config.projects.app!.prepareEnv, NO_PROXY: bypass, no_proxy: bypass });
      expect(JSON.stringify(command.env)).not.toContain("real-canary");
    }
    expect(config.projects.app!.prepareEnv.NO_PROXY).toBe("localhost, GIT.EXAMPLE.TEST");
  });

  it("persists the actual provider reference for subsequent restores", async () => {
    backend.pendingSnapshotRef = (id) => `reserved:${id}`;
    backend.snapshot = async () => ({ ref: "provider:checkpoint", expiresAt: "2099-01-01T00:00:00.000Z" });
    const snapshot = await engine.prepare("app", "local");
    expect(getSnapshot(db, snapshot.id)).toMatchObject({
      providerSnapshotRef: "provider:checkpoint", expiresAt: "2099-01-01T00:00:00.000Z",
    });

    backend.snapshot = async () => ({ ref: "provider:next-checkpoint" });
    await engine.prepare("app", "local");
    expect(backend.operations).toContain("restore:provider:checkpoint");
  });

  it("blocks publication when the prepare lease is taken over during snapshot creation", async () => {
    const oldHead = await engine.prepare("app", "local");
    backend.snapshot = async () => {
      const lease = listLeases(db).find(({ resourceType }) => resourceType === "prepare")!;
      releaseLease(db, lease);
      expect(acquireLease(db, { ...lease, owner: "replacement" })).toBe(true);
      return { ref: "provider:late-checkpoint" };
    };
    await expect(engine.prepare("app", "local")).rejects.toThrow(/lease/i);
    expect(getSnapshotHead(db, "app", "local")?.snapshotId).toBe(oldHead.id);
    expect(backend.deletedSnapshots).toContain("provider:late-checkpoint");
  });

  it("preserves the old head, cleans up and redacts logs on failure", async () => {
    insertSnapshot(db, {
      id: "previous", projectId: "app", backendId: "local", providerSnapshotRef: "/fake/previous.qcow2",
      templateRef: "coding-base", gitCommit: "old-commit", createdAt: "2020-01-01T00:00:00.000Z",
      expiresAt: null, status: "pending", metadata: "{}",
    });
    publishSnapshot(db, "previous");
    backend.execHandler = (command) => {
      if (command.argv.join(" ") === "mise run prepare") {
        return { exitCode: 1, stdout: "real-canary on stdout", stderr: "prepare failed with real-canary" };
      }
      return { exitCode: 0, stdout: command.argv.includes("rev-parse") ? "new-commit\n" : "", stderr: "" };
    };

    await expect(engine.prepare("app", "local")).rejects.toThrow(/prepare failed/);
    expect(getSnapshotHead(db, "app", "local")?.snapshotId).toBe("previous");
    expect(backend.destroyed).toHaveLength(1);
    const job = listJobs(db)[0]!;
    expect(job.status).toBe("failed");
    expect(job.error).not.toContain("real-canary");
    const log = await readFile(join(directory, "jobs", `${job.id}.log`), "utf8");
    expect(log).not.toContain("real-canary");
    expect(log).toContain("[REDACTED]");
  });

  it("rejects a concurrent prepare for the same project and backend", async () => {
    let release: (() => void) | undefined;
    let blocked = true;
    backend.execHandler = async (command) => {
      if (blocked) {
        blocked = false;
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return { exitCode: 0, stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : "", stderr: "" };
    };
    const first = engine.prepare("app", "local");
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    const other = new PrepareEngine({
      db, config, backend: () => backend,
      jobsDir: join(directory, "other-jobs"), env: { GIT_TOKEN: "real-canary" },
    });
    await expect(other.prepare("app", "local")).rejects.toThrow(/already in progress/i);
    release?.();
    await expect(first).resolves.toMatchObject({ project: "app" });
  });
});
