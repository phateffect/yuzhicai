import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { getSnapshot, getSnapshotHead, insertSnapshot, listSnapshots, pinSnapshot, publishSnapshot, unpinSnapshot, type SnapshotInput } from "../../src/db/snapshots.js";
import { createJob, getJob, listJobs, listUnfinishedJobs, updateJob } from "../../src/db/jobs.js";
import { acquireLease, createLease, hasActiveLease, keepLeaseAlive, listLeases, releaseLease, renewLease } from "../../src/db/leases.js";
import { getManagedSandbox, listManagedSandboxes, registerManagedSandbox, updateManagedSandbox } from "../../src/db/sandboxes.js";

const cleanups: Array<() => void | Promise<void>> = [];
const databases: AppDatabase[] = [];

function track(database: AppDatabase): AppDatabase {
  databases.push(database);
  return database;
}

async function databaseFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "yzc-db-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "state.db");
}

afterEach(() => {
  for (const database of databases.splice(0)) if (database.$client.open) database.$client.close();
  return Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function snapshot(id: string, createdAt: string, status: "pending" | "ready" = "pending"): SnapshotInput {
  return {
    id,
    projectId: "app",
    backendId: "local",
    providerSnapshotRef: `/state/${id}.qcow2`,
    templateRef: "alpine-base:latest",
    gitCommit: "a82f9c1",
    createdAt,
    expiresAt: null,
    status,
    metadata: "{}",
  };
}

describe("migrations", () => {
  it("creates every runtime table and is idempotent", async () => {
    const file = await databaseFile();
    const first = track(createDatabase(file));
    first.$client.close();
    const second = track(createDatabase(file));
    const tables = second.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    expect(tables.map(({ name }) => name)).toEqual(expect.arrayContaining([
      "snapshots", "snapshot_heads", "jobs", "resource_leases", "managed_sandboxes", "__drizzle_migrations",
    ]));
  });
});

describe("snapshot repository", () => {
  it("atomically publishes newer heads and rejects an older result", () => {
    const db = track(createDatabase(":memory:"));
    insertSnapshot(db, snapshot("old", "2026-12-04T03:00:00.000Z"));
    publishSnapshot(db, "old");
    insertSnapshot(db, snapshot("new", "2026-12-04T04:00:00.000Z"));
    publishSnapshot(db, "new");
    insertSnapshot(db, snapshot("stale", "2026-12-04T02:00:00.000Z"));

    expect(() => publishSnapshot(db, "stale")).toThrow(/older/i);
    expect(getSnapshotHead(db, "app", "local")?.snapshotId).toBe("new");
    expect(getSnapshot(db, "stale")?.status).toBe("pending");
    expect(getSnapshot(db, "new")?.status).toBe("ready");
  });

  it("lists snapshots newest first and pins independently of the head", () => {
    const db = track(createDatabase(":memory:"));
    insertSnapshot(db, snapshot("old", "2026-12-04T03:00:00.000Z", "ready"));
    insertSnapshot(db, snapshot("new", "2026-12-04T04:00:00.000Z", "ready"));
    pinSnapshot(db, "old", "2026-12-04T05:00:00.000Z");
    expect(getSnapshot(db, "old")?.pinnedAt).toBe("2026-12-04T05:00:00.000Z");
    expect(listSnapshots(db, "app").map(({ id }) => id)).toEqual(["new", "old"]);
    unpinSnapshot(db, "old");
    expect(getSnapshot(db, "old")?.pinnedAt).toBeNull();
  });
});

describe("leases", () => {
  it("enforces mutual exclusion across two database connections", async () => {
    const file = await databaseFile();
    const first = track(createDatabase(file));
    const second = track(createDatabase(file));
    const lease = {
      resourceType: "prepare",
      resourceRef: "app:local",
      owner: "job-1",
      createdAt: "2026-12-04T03:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    expect(acquireLease(first, lease)).toBe(true);
    expect(acquireLease(second, { ...lease, owner: "job-2" })).toBe(false);
    expect(renewLease(first, lease)).toBe(true);
    expect(listLeases(second)).toHaveLength(1);
    expect(releaseLease(first, lease)).toBe(true);
    expect(acquireLease(second, { ...lease, owner: "job-2" })).toBe(true);
  });

  it("keeps a running operation leased and refuses to revive an expired lease", () => {
    const db = track(createDatabase(":memory:"));
    vi.useFakeTimers();
    try {
      const lease = createLease("prepare", "app:local", "job-1");
      expect(acquireLease(db, lease)).toBe(true);
      const stopHeartbeat = keepLeaseAlive(db, lease);
      try {
        vi.advanceTimersByTime(31 * 60_000);
        expect(hasActiveLease(db, lease)).toBe(true);
        expect(acquireLease(db, createLease("prepare", "app:local", "job-2"))).toBe(false);
      } finally {
        stopHeartbeat();
      }
      vi.advanceTimersByTime(31 * 60_000);
      expect(renewLease(db, lease)).toBe(false);
      expect(acquireLease(db, createLease("prepare", "app:local", "job-2"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reclaims an expired lease", () => {
    const db = track(createDatabase(":memory:"));
    const lease = {
      resourceType: "restore",
      resourceRef: "snapshot-1",
      owner: "job-1",
      createdAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-01T00:01:00.000Z",
    };
    expect(acquireLease(db, lease)).toBe(true);
    expect(acquireLease(db, { ...lease, owner: "job-2", expiresAt: "2099-01-01T00:00:00.000Z" })).toBe(true);
    expect(listLeases(db)[0]?.owner).toBe("job-2");
  });
});

describe("jobs and managed sandboxes", () => {
  it("persists job transitions and discovers unfinished work after reopening", async () => {
    const file = await databaseFile();
    const db = track(createDatabase(file));
    createJob(db, {
      id: "job-1", type: "prepare", projectId: "app", backendId: "local", status: "running",
      currentStep: "mise run prepare", attempt: 1, createdAt: "2026-12-04T03:00:00.000Z",
      startedAt: "2026-12-04T03:00:01.000Z", finishedAt: null, error: null, result: null,
    });
    updateJob(db, "job-1", { currentStep: "snapshot" });
    expect(getJob(db, "job-1")?.currentStep).toBe("snapshot");
    expect(listUnfinishedJobs(db).map(({ id }) => id)).toEqual(["job-1"]);
    expect(listJobs(db)).toHaveLength(1);
  });

  it("tracks temporary and delivered sandboxes distinctly", () => {
    const db = track(createDatabase(":memory:"));
    registerManagedSandbox(db, {
      id: "managed-1", backendId: "local", providerSandboxRef: "vm-1", jobId: null,
      status: "preparing", createdAt: "2026-12-04T03:00:00.000Z", expiresAt: null, metadata: "{}",
    });
    updateManagedSandbox(db, "managed-1", { status: "delivered" });
    expect(getManagedSandbox(db, "managed-1")?.status).toBe("delivered");
    expect(listManagedSandboxes(db, { status: "delivered" })).toHaveLength(1);
  });
});
