import { and, asc, eq, gt, lte } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.js";
import { resourceLeases } from "./schema.js";

export type Lease = typeof resourceLeases.$inferSelect;
export type LeaseInput = Omit<typeof resourceLeases.$inferInsert, "id"> & { id?: string };

function identity(input: LeaseInput) {
  return and(eq(resourceLeases.resourceType, input.resourceType), eq(resourceLeases.resourceRef, input.resourceRef));
}

export function acquireLease(db: AppDatabase, input: LeaseInput): boolean {
  return db.$client.transaction(() => {
    db.delete(resourceLeases).where(and(identity(input), lte(resourceLeases.expiresAt, new Date().toISOString()))).run();
    const existing = db.select().from(resourceLeases).where(identity(input)).get();
    if (existing) {
      if (existing.owner !== input.owner) return false;
      db.update(resourceLeases).set({ expiresAt: input.expiresAt }).where(eq(resourceLeases.id, existing.id)).run();
      return true;
    }
    db.insert(resourceLeases).values({ ...input, id: input.id ?? randomUUID() }).run();
    return true;
  }).immediate() as boolean;
}

export function hasActiveLease(db: AppDatabase, input: LeaseInput): boolean {
  return Boolean(db.select({ id: resourceLeases.id }).from(resourceLeases).where(
    and(identity(input), eq(resourceLeases.owner, input.owner), gt(resourceLeases.expiresAt, new Date().toISOString())),
  ).get());
}

const leaseDurationMs = 30 * 60_000;

export function createLease(resourceType: string, resourceRef: string, owner: string): LeaseInput {
  return {
    resourceType, resourceRef, owner,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + leaseDurationMs).toISOString(),
  };
}

export function renewLease(db: AppDatabase, input: LeaseInput): boolean {
  const now = Date.now();
  const result = db.update(resourceLeases).set({ expiresAt: new Date(now + leaseDurationMs).toISOString() }).where(
    and(identity(input), eq(resourceLeases.owner, input.owner), gt(resourceLeases.expiresAt, new Date(now).toISOString())),
  ).run();
  return result.changes > 0;
}

export function keepLeaseAlive(db: AppDatabase, input: LeaseInput): () => void {
  const timer = setInterval(() => {
    try {
      if (!renewLease(db, input)) clearInterval(timer);
    } catch {
      // Retry transient database failures. State transitions still check ownership.
    }
  }, leaseDurationMs / 3);
  timer.unref();
  return () => clearInterval(timer);
}

export function releaseLease(db: AppDatabase, input: LeaseInput): boolean {
  const result = db.delete(resourceLeases).where(and(identity(input), eq(resourceLeases.owner, input.owner))).run();
  return result.changes > 0;
}

export function listLeases(db: AppDatabase): Lease[] {
  return db.select().from(resourceLeases).orderBy(asc(resourceLeases.createdAt), asc(resourceLeases.id)).all();
}
