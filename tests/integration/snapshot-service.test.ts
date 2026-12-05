import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/schema.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { acquireLease } from "../../src/db/leases.js";
import { getSnapshot, insertSnapshot, publishSnapshot, type SnapshotInput } from "../../src/db/snapshots.js";
import { registerManagedSandbox } from "../../src/db/sandboxes.js";
import { SnapshotService } from "../../src/snapshots/service.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let db: AppDatabase;
let backend: FakeBackend;
let service: SnapshotService;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-snapshots-"));
  await mkdir(join(directory, "native"), { recursive: true });
  db = createDatabase(":memory:");
  backend = new FakeBackend();
  const config = parseConfig({
    defaults: { backend: "local", retention: 3 },
    backends: { local: { driver: "gondolin", template: "coding-base" } },
    projects: { app: { repository: "https://example.test/app.git", backends: ["local"] } },
  });
  service = new SnapshotService({
    db, config, backend: () => backend, snapshotsDir: join(directory, "native"),
    now: () => new Date("2026-12-05T00:00:00.000Z"), graceMs: 60_000,
  });
});

afterEach(async () => {
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

function snapshot(id: string, hour: number, overrides: Partial<SnapshotInput> = {}): SnapshotInput {
  return {
    id, projectId: "app", backendId: "local", providerSnapshotRef: join(directory, "native", `${id}.qcow2`),
    templateRef: "coding-base", gitCommit: `commit-${id}`,
    createdAt: new Date(Date.UTC(2026, 11, 4, hour)).toISOString(), expiresAt: null,
    status: "ready", metadata: "{}", ...overrides,
  };
}

describe("SnapshotService.resolve", () => {
  it("resolves only a ready unexpired head without credentials", () => {
    insertSnapshot(db, snapshot("current", 3, { status: "pending" }));
    publishSnapshot(db, "current");
    expect(service.resolve("app", "local")).toMatchObject({
      id: "current", project: "app", backend: "local", driver: "gondolin", workspace: "/workspace/app",
    });
  });

  it("rejects an expired head with an actionable error", () => {
    insertSnapshot(db, snapshot("expired", 3, { status: "pending", expiresAt: "2026-12-04T23:00:00.000Z" }));
    publishSnapshot(db, "expired");
    try {
      service.resolve("app", "local");
      expect.unreachable("expired snapshot must not resolve");
    } catch (error) {
      expect(error).toMatchObject({ fix: expect.stringMatching(/prepare/i) });
    }
  });
});

describe("SnapshotService.gc", () => {
  it("retains N and protects heads, pins, leases and delivered sandboxes", async () => {
    for (const [index, id] of ["s0", "s1", "s2", "s3", "s4", "s5"].entries()) {
      insertSnapshot(db, snapshot(id, index, id === "s5" ? { status: "pending" } : {}));
    }
    publishSnapshot(db, "s5");
    service.pin("s1");
    acquireLease(db, {
      resourceType: "restore", resourceRef: "s2", owner: "run-1",
      createdAt: "2026-12-04T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z",
    });
    for (const snapshotId of ["s3", "s4"]) registerManagedSandbox(db, {
      id: `managed-${snapshotId}`, backendId: "local", providerSandboxRef: `vm-delivered-${snapshotId}`, jobId: null,
      status: "delivered", createdAt: "2026-12-04T00:00:00.000Z", expiresAt: null,
      metadata: JSON.stringify({ snapshotId }),
    });
    insertSnapshot(db, snapshot("expired", 1, { expiresAt: "2026-12-04T23:00:00.000Z" }));

    const result = await service.gc({ retention: 1 });
    expect(result.candidates).toEqual(expect.arrayContaining(["s0", "expired"]));
    expect(result.candidates).not.toEqual(expect.arrayContaining(["s1", "s2", "s3", "s4", "s5"]));
    expect(result.deleted).toEqual(expect.arrayContaining(["s0", "expired"]));
    expect(result.skipped).toEqual(expect.arrayContaining([
      { id: "s1", reason: "pinned" }, { id: "s2", reason: "active lease" },
      { id: "s3", reason: "delivered sandbox" }, { id: "s4", reason: "delivered sandbox" },
    ]));
    expect(backend.deletedSnapshots).toHaveLength(2);
    expect(getSnapshot(db, "s0")).toBeUndefined();
  });

  it("dry-run reports candidates without provider or database deletion", async () => {
    insertSnapshot(db, snapshot("old", 0));
    const result = await service.gc({ dryRun: true, retention: 0 });
    expect(result.candidates).toContain("old");
    expect(result.deleted).toEqual([]);
    expect(backend.deletedSnapshots).toEqual([]);
    expect(getSnapshot(db, "old")).toBeDefined();
  });

  it("cleans old pending rows and untracked native files conservatively", async () => {
    insertSnapshot(db, snapshot("pending", 0, { status: "pending" }));
    const orphan = join(directory, "native", "orphan.qcow2");
    await writeFile(orphan, "orphan");
    await utimes(orphan, new Date("2026-12-04T00:00:00.000Z"), new Date("2026-12-04T00:00:00.000Z"));
    const recent = join(directory, "native", "recent.qcow2");
    await writeFile(recent, "recent");
    await utimes(recent, new Date("2026-12-05T00:00:00.000Z"), new Date("2026-12-05T00:00:00.000Z"));

    const result = await service.gc({ dryRun: true });
    expect(result.candidates).toEqual(expect.arrayContaining(["pending", `file:${orphan}`]));
    expect(result.candidates).not.toContain(`file:${recent}`);
  });

  it("pin and unpin are idempotent lifecycle operations", () => {
    insertSnapshot(db, snapshot("current", 3));
    service.pin("current");
    service.pin("current");
    expect(getSnapshot(db, "current")?.pinnedAt).not.toBeNull();
    service.unpin("current");
    expect(getSnapshot(db, "current")?.pinnedAt).toBeNull();
  });
});
