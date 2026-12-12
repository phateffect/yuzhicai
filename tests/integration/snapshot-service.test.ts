import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { acquireLease } from "../../src/db/leases.js";
import { acquireSnapshotRestore, getSnapshot, insertSnapshot, publishSnapshot, type SnapshotInput } from "../../src/db/snapshots.js";
import { registerManagedSandbox } from "../../src/db/sandboxes.js";
import { SnapshotService } from "../../src/snapshots/service.js";
import { snapshotSource } from "../../src/snapshots/source.js";
import { FakeBackend } from "../helpers/fake-backend.js";
import { BackendRegistry } from "../../src/backends/registry.js";

let directory: string;
let db: AppDatabase;
let backend: FakeBackend;
let service: SnapshotService;
let config: Config;

const noAuthorizations = { authorizations: [], envs: {} };

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-snapshots-"));
  db = createDatabase(":memory:");
  backend = new FakeBackend();
  config = parseConfig({
    defaults: { retention: 3 },
    backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
    projects: { app: { repository: "https://example.test/app.git", enabled: true, trusted: false, snapshot: noAuthorizations, runtime: noAuthorizations } },
  });
  service = new SnapshotService({
    db, config, backend: () => backend,
    now: () => new Date("2026-12-05T00:00:00.000Z"), graceMs: 60_000,
  });
});

afterEach(async () => {
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

function snapshot(id: string, hour: number, overrides: Partial<SnapshotInput> = {}): SnapshotInput {
  return {
    id, projectId: "app", backendId: "aliyun", providerSnapshotRef: join(directory, "native", `${id}.qcow2`),
    templateRef: "coding-base", gitCommit: `commit-${id}`,
    createdAt: new Date(Date.UTC(2026, 11, 4, hour)).toISOString(), expiresAt: null,
    status: "ready", metadata: JSON.stringify({ source: snapshotSource(config.projects.app!, config.backend!) }), ...overrides,
  };
}

describe("SnapshotService.resolve", () => {
  it.each([{ region: "cn-shanghai" }, { teamId: "different-team" }])("rejects a prebuilt template snapshot after scope changes to %j", (change) => {
    insertSnapshot(db, snapshot("current", 3, { status: "pending" }));
    publishSnapshot(db, "current");
    Object.assign(config.backend!, change);
    expect(() => service.resolve("app")).toThrow(/No ready snapshot/);
  });

  it("lists current Aliyun snapshots alongside records from older backends", () => {
    insertSnapshot(db, snapshot("current", 2));
    insertSnapshot(db, snapshot("old-gondolin", 1, { backendId: "gondolin" }));
    insertSnapshot(db, snapshot("old-alias", 0, { backendId: "custom-aliyun" }));
    expect(service.list("app").map(({ id }) => id)).toEqual(["current"]);
  });

  it("resolves only a ready unexpired head without credentials", () => {
    insertSnapshot(db, snapshot("current", 3, { status: "pending" }));
    publishSnapshot(db, "current");
    expect(service.resolve("app")).toMatchObject({
      id: "current", project: "app", backend: "aliyun", driver: "e2b", workspace: "/workspace/app",
    });
  });

  it("keeps legacy snapshots listed and pinnable but requires fresh prepare for reuse", () => {
    insertSnapshot(db, snapshot("legacy", 3, { status: "pending", metadata: "{}" }));
    publishSnapshot(db, "legacy");
    expect(service.list("app").map(({ id }) => id)).toEqual(["legacy"]);
    service.pin("legacy");
    expect(() => service.resolve("app")).toThrow(/No ready snapshot/);
  });

  it("rejects an expired head with an actionable error", () => {
    insertSnapshot(db, snapshot("expired", 3, { status: "pending", expiresAt: "2026-12-04T23:00:00.000Z" }));
    publishSnapshot(db, "expired");
    try {
      service.resolve("app");
      expect.unreachable("expired snapshot must not resolve");
    } catch (error) {
      expect(error).toMatchObject({ fix: expect.stringMatching(/prepare/i) });
    }
  });
});

describe("SnapshotService.gc", () => {
  it("preserves records for removed backends without sending them to Aliyun", async () => {
    const registry = new BackendRegistry(config, db);
    registry.get("aliyun");
    expect(() => registry.get("gondolin")).toThrow(/Unknown backend/);
    insertSnapshot(db, snapshot("old-gondolin", 1, { backendId: "gondolin" }));
    const result = await service.gc({ retention: 0 });
    expect(result.skipped).toContainEqual({ id: "old-gondolin", reason: "unsupported backend" });
    expect(getSnapshot(db, "old-gondolin")?.status).toBe("ready");
    expect(backend.deletedSnapshots).toEqual([]);
  });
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
      id: `managed-${snapshotId}`, backendId: "aliyun", providerSandboxRef: `vm-delivered-${snapshotId}`, jobId: null,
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

  it("rechecks a pin added after candidate selection", async () => {
    insertSnapshot(db, snapshot("first", 0));
    insertSnapshot(db, snapshot("second", 1));
    const original = backend.deleteSnapshot.bind(backend);
    backend.deleteSnapshot = async (ref) => {
      service.pin("second");
      await original(ref);
    };

    const result = await service.gc({ retention: 0 });
    expect(result.deleted).toEqual(["first"]);
    expect(result.skipped).toContainEqual({ id: "second", reason: "pinned" });
    expect(getSnapshot(db, "second")?.pinnedAt).toBeTruthy();
  });

  it("prevents pin and restore during deletion and retries a provider failure", async () => {
    insertSnapshot(db, snapshot("old", 0));
    const original = backend.deleteSnapshot.bind(backend);
    backend.deleteSnapshot = async () => {
      expect(() => service.pin("old")).toThrow(/unavailable/i);
      expect(acquireSnapshotRestore(db, {
        resourceType: "restore", resourceRef: "old", owner: "run",
        createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z",
      })).toBe(false);
      const concurrent = await service.gc({ retention: 0 });
      expect(concurrent.skipped).toContainEqual({ id: "old", reason: "deletion in progress" });
      throw new Error("provider unavailable");
    };

    const first = await service.gc({ retention: 0 });
    expect(first.errors).toContainEqual({ id: "old", error: "provider unavailable" });
    expect(getSnapshot(db, "old")?.status).toBe("deleting");
    backend.deleteSnapshot = original;
    const retry = await service.gc({ retention: 0 });
    expect(retry.deleted).toEqual(["old"]);
    expect(getSnapshot(db, "old")).toBeUndefined();
  });

  it("dry-run reports candidates without provider or database deletion", async () => {
    insertSnapshot(db, snapshot("old", 0));
    const result = await service.gc({ dryRun: true, retention: 0 });
    expect(result.candidates).toContain("old");
    expect(result.deleted).toEqual([]);
    expect(backend.deletedSnapshots).toEqual([]);
    expect(getSnapshot(db, "old")).toBeDefined();
  });

  it("deletes an old pending row through its provider when no job protects it", async () => {
    insertSnapshot(db, snapshot("pending", 0, { status: "pending" }));
    const dryRun = await service.gc({ dryRun: true });
    expect(dryRun.candidates).toContain("pending");
    expect(backend.deletedSnapshots).toEqual([]);
    const result = await service.gc();
    expect(result.deleted).toEqual(["pending"]);
    expect(backend.deletedSnapshots).toEqual([join(directory, "native", "pending.qcow2")]);
    expect(getSnapshot(db, "pending")).toBeUndefined();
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
