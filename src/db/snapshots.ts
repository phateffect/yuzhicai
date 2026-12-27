import { and, desc, eq, ne } from "drizzle-orm";
import type { AppDatabase } from "./database.js";
import { acquireLease, hasActiveLease, type LeaseInput } from "./leases.js";
import { snapshotHeads, snapshots } from "./schema.js";

export type Snapshot = typeof snapshots.$inferSelect;
export type SnapshotInput = typeof snapshots.$inferInsert;
export type SnapshotHead = typeof snapshotHeads.$inferSelect;

export function insertSnapshot(db: AppDatabase, input: SnapshotInput): Snapshot {
  return db.insert(snapshots).values(input).returning().get();
}

export function getSnapshot(db: AppDatabase, id: string): Snapshot | undefined {
  return db.select().from(snapshots).where(eq(snapshots.id, id)).get();
}

export function hasProviderSnapshotRef(db: AppDatabase, ref: string): boolean {
  return Boolean(db.select({ id: snapshots.id }).from(snapshots).where(eq(snapshots.providerSnapshotRef, ref)).get());
}

export function listSnapshots(db: AppDatabase, projectId: string, backendId?: string): Snapshot[] {
  const conditions = backendId ? and(eq(snapshots.projectId, projectId), eq(snapshots.backendId, backendId)) : eq(snapshots.projectId, projectId);
  return db.select().from(snapshots).where(conditions).orderBy(desc(snapshots.createdAt), desc(snapshots.id)).all();
}

export function listAllSnapshots(db: AppDatabase): Snapshot[] {
  return db.select().from(snapshots).orderBy(desc(snapshots.createdAt), desc(snapshots.id)).all();
}

export function listSnapshotHeads(db: AppDatabase): SnapshotHead[] {
  return db.select().from(snapshotHeads).all();
}

export function getSnapshotHead(db: AppDatabase, projectId: string, backendId: string): SnapshotHead | undefined {
  return db.select().from(snapshotHeads).where(and(eq(snapshotHeads.projectId, projectId), eq(snapshotHeads.backendId, backendId))).get();
}

export function publishSnapshot(db: AppDatabase, id: string, lease?: LeaseInput): void {
  db.$client.transaction(() => {
    const target = getSnapshot(db, id);
    if (!target) throw new Error(`Snapshot not found: ${id}`);
    const pair = { projectId: target.projectId, backendId: target.backendId };
    if (lease && (lease.resourceType !== "prepare"
      || lease.resourceRef !== `${pair.projectId}:${pair.backendId}`
      || !hasActiveLease(db, lease))) {
      throw new Error("Prepare lease lost before publication");
    }
    const head = getSnapshotHead(db, pair.projectId, pair.backendId);
    if (head?.snapshotId === id) return;
    if (target.status !== "pending") throw new Error(`Snapshot must be pending before publication: ${id}`);
    if (head) {
      const current = getSnapshot(db, head.snapshotId);
      if (current && Date.parse(target.createdAt) <= Date.parse(current.createdAt)) {
        throw new Error(`Refusing to publish older snapshot ${id} over ${current.id}`);
      }
    }
    const updatedAt = new Date().toISOString();
    db.update(snapshots).set({ status: "ready" }).where(eq(snapshots.id, id)).run();
    db.insert(snapshotHeads).values({ ...pair, snapshotId: id, updatedAt }).onConflictDoUpdate({
      target: [snapshotHeads.projectId, snapshotHeads.backendId],
      set: { snapshotId: id, updatedAt },
    }).run();
  }).immediate();
}

export function updatePendingSnapshot(
  db: AppDatabase,
  id: string,
  update: Partial<Pick<SnapshotInput, "providerSnapshotRef" | "expiresAt" | "status">>,
): boolean {
  return db.update(snapshots).set(update).where(and(eq(snapshots.id, id), eq(snapshots.status, "pending"))).run().changes > 0;
}

export function acquireSnapshotRestore(db: AppDatabase, lease: LeaseInput): boolean {
  return db.$client.transaction(() => {
    const snapshot = getSnapshot(db, lease.resourceRef);
    if (!snapshot || snapshot.status !== "ready" || (snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= Date.now())) {
      return false;
    }
    return acquireLease(db, lease);
  }).immediate();
}

export function markSnapshotDeleting(db: AppDatabase, id: string): void {
  db.update(snapshots).set({ status: "deleting" }).where(eq(snapshots.id, id)).run();
}

export function deleteSnapshot(db: AppDatabase, id: string): void {
  db.delete(snapshotHeads).where(eq(snapshotHeads.snapshotId, id)).run();
  db.delete(snapshots).where(eq(snapshots.id, id)).run();
}

export function pinSnapshot(db: AppDatabase, id: string, pinnedAt = new Date().toISOString()): void {
  const result = db.update(snapshots).set({ pinnedAt }).where(and(eq(snapshots.id, id), ne(snapshots.status, "deleting"))).run();
  if (result.changes === 0) {
    if (!getSnapshot(db, id)) throw new Error(`Snapshot not found: ${id}`);
    throw new Error(`Snapshot unavailable for pinning: ${id}`);
  }
}

export function unpinSnapshot(db: AppDatabase, id: string): void {
  db.update(snapshots).set({ pinnedAt: null }).where(eq(snapshots.id, id)).run();
}
