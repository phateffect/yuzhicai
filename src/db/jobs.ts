import { and, desc, eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "./database.js";
import { jobs } from "./schema.js";

export type Job = typeof jobs.$inferSelect;
export type JobInput = typeof jobs.$inferInsert;

export function createJob(db: AppDatabase, input: JobInput): Job {
  return db.insert(jobs).values(input).returning().get();
}

export function getJob(db: AppDatabase, id: string): Job | undefined {
  return db.select().from(jobs).where(eq(jobs.id, id)).get();
}

export function updateJob(db: AppDatabase, id: string, update: Partial<JobInput>): Job {
  const result = db.update(jobs).set(update).where(eq(jobs.id, id)).returning().get();
  if (!result) throw new Error(`Job not found: ${id}`);
  return result;
}

/** Recovery may have interrupted a stale job while its provider call was in flight. */
export function failRunningJob(db: AppDatabase, id: string, error: string): void {
  db.update(jobs).set({ status: "failed", finishedAt: new Date().toISOString(), error })
    .where(and(eq(jobs.id, id), eq(jobs.status, "running"))).run();
}

export function listJobs(db: AppDatabase): Job[] {
  return db.select().from(jobs).orderBy(desc(jobs.createdAt), desc(jobs.id)).all();
}

export function listUnfinishedJobs(db: AppDatabase): Job[] {
  return db.select().from(jobs).where(inArray(jobs.status, ["queued", "running"])).orderBy(jobs.createdAt).all();
}
