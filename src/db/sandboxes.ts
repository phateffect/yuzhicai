import { desc, eq } from "drizzle-orm";
import type { AppDatabase } from "./database.js";
import { managedSandboxes } from "./schema.js";

export type ManagedSandbox = typeof managedSandboxes.$inferSelect;
export type ManagedSandboxInput = typeof managedSandboxes.$inferInsert;

export function registerManagedSandbox(db: AppDatabase, input: ManagedSandboxInput): ManagedSandbox {
  return db.insert(managedSandboxes).values(input).returning().get();
}

export function getManagedSandbox(db: AppDatabase, id: string): ManagedSandbox | undefined {
  return db.select().from(managedSandboxes).where(eq(managedSandboxes.id, id)).get();
}

export function updateManagedSandbox(db: AppDatabase, id: string, update: Partial<ManagedSandboxInput>): ManagedSandbox {
  const result = db.update(managedSandboxes).set(update).where(eq(managedSandboxes.id, id)).returning().get();
  if (!result) throw new Error(`Managed sandbox not found: ${id}`);
  return result;
}

export function listManagedSandboxes(db: AppDatabase, filter: { status?: ManagedSandbox["status"] } = {}): ManagedSandbox[] {
  const query = db.select().from(managedSandboxes);
  return (filter.status ? query.where(eq(managedSandboxes.status, filter.status)) : query)
    .orderBy(desc(managedSandboxes.createdAt), desc(managedSandboxes.id)).all();
}
