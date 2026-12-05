import { and, asc, eq, lte } from "drizzle-orm";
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

export function renewLease(db: AppDatabase, input: LeaseInput): boolean {
  const result = db.update(resourceLeases).set({ expiresAt: input.expiresAt }).where(and(identity(input), eq(resourceLeases.owner, input.owner))).run();
  return result.changes > 0;
}

export function releaseLease(db: AppDatabase, input: LeaseInput): boolean {
  const result = db.delete(resourceLeases).where(and(identity(input), eq(resourceLeases.owner, input.owner))).run();
  return result.changes > 0;
}

export function listLeases(db: AppDatabase): Lease[] {
  return db.select().from(resourceLeases).orderBy(asc(resourceLeases.createdAt), asc(resourceLeases.id)).all();
}
