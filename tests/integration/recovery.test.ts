import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recoverResources } from "../../src/core/recovery.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { createJob, getJob } from "../../src/db/jobs.js";
import * as leases from "../../src/db/leases.js";
import { getManagedSandbox, registerManagedSandbox, updateManagedSandbox } from "../../src/db/sandboxes.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let db: AppDatabase;
let other: AppDatabase;
let backend: FakeBackend;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-recovery-"));
  const file = join(directory, "state.db");
  db = createDatabase(file);
  other = createDatabase(file);
  other.$client.pragma("busy_timeout = 0");
  backend = new FakeBackend();
});

afterEach(async () => {
  db.$client.close();
  other.$client.close();
  await rm(directory, { recursive: true, force: true });
});

const recover = (connection: AppDatabase) =>
  recoverResources({ db: connection, backendId: "aliyun", backend: () => backend });

function register(id: string, jobId: string | null = null) {
  registerManagedSandbox(other, {
    id, backendId: "aliyun", providerSandboxRef: `vm-${id}`, jobId, status: "preparing",
    createdAt: "2026-01-01T00:00:00Z",
  });
}

it("cannot interrupt a job that starts between reading leases and scanning jobs", async () => {
  const start = other.$client.transaction(() => {
    leases.acquireLease(other, leases.createLease("restore", "head", "live"));
    createJob(other, { id: "live", type: "run", status: "running", createdAt: new Date().toISOString() });
    register("new", "live");
  });
  // Interleave a second SQLite writer exactly after the lease read, retrying once unlocked.
  const read = leases.listLeases;
  let blocked = false;
  vi.spyOn(leases, "listLeases").mockImplementationOnce(connection => {
    const rows = read(connection);
    try {
      start.immediate();
    } catch (error) {
      if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
      blocked = true;
    }
    return rows;
  });
  const result = await recover(db);
  if (blocked) start.immediate();
  expect(result.interruptedJobs).toEqual([]);
  expect(getJob(db, "live")?.status).toBe("running");
  expect(getManagedSandbox(db, "new")?.status).toBe("preparing");
  expect(backend.destroyed).toEqual([]);
});

it("only one of two concurrent recoveries destroys a temporary sandbox", async () => {
  register("stale");
  const results = await Promise.all([recover(db), recover(other)]);
  expect(backend.destroyed).toEqual(["vm-stale"]);
  expect(results.flatMap(result => result.destroyedSandboxes)).toEqual(["stale"]);
  expect(leases.listLeases(db)).toEqual([]);
});

it("allows writers during provider cleanup and skips sandboxes delivered since the scan", async () => {
  register("a");
  register("b");
  const destroy = backend.destroy.bind(backend);
  vi.spyOn(backend, "destroy").mockImplementationOnce(async sandbox => {
    updateManagedSandbox(other, "a", { status: "delivered" });
    await destroy(sandbox);
  });
  const result = await recover(db);
  expect(result.errors).toEqual([]);
  expect(backend.destroyed).toEqual(["vm-b"]);
  expect(getManagedSandbox(db, "a")?.status).toBe("delivered");
});

it("cannot overwrite a newer recovery result after losing its lease", async () => {
  register("stale");
  vi.spyOn(backend, "destroy").mockImplementationOnce(async () => {
    leases.releaseLease(other, leases.listLeases(other)[0]!);
    await recover(other);
    throw new Error("late failure");
  });
  const result = await recover(db);
  expect(result.errors).toEqual(["late failure"]);
  expect(result.orphanedSandboxes).toEqual([]);
  expect(getManagedSandbox(db, "stale")?.status).toBe("destroyed");
});
