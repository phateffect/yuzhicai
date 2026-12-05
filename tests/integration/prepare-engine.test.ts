import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { getSnapshotHead, insertSnapshot, publishSnapshot } from "../../src/db/snapshots.js";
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
    snapshotsDir: join(directory, "snapshots"),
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
      workspace: "/workspace/app", snapshotRef: join(directory, "snapshots", `${descriptor.id}.qcow2`),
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
      db, config, backend: () => backend, snapshotsDir: join(directory, "other-snapshots"),
      jobsDir: join(directory, "other-jobs"), env: { GIT_TOKEN: "real-canary" },
    });
    await expect(other.prepare("app", "local")).rejects.toThrow(/already in progress/i);
    release?.();
    await expect(first).resolves.toMatchObject({ project: "app" });
  });
});
