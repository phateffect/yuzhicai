import type { Backend } from "../backends/types.js";
import type { AppDatabase } from "../db/database.js";
import { listUnfinishedJobs, updateJob } from "../db/jobs.js";
import { listLeases } from "../db/leases.js";
import { listManagedSandboxes } from "../db/sandboxes.js";
import { cleanupTemporary, isTemporary } from "../jobs/cleanup.js";
import { safeErrorMessage } from "../network/secrets.js";

export interface RecoveryOptions {
  db: AppDatabase;
  backendId: string | undefined;
  backend: (id: string) => Backend;
  now?: () => Date;
}

export interface RecoveryResult {
  interruptedJobs: string[];
  destroyedSandboxes: string[];
  orphanedSandboxes: string[];
  errors: string[];
}

export async function recoverResources(options: RecoveryOptions): Promise<RecoveryResult> {
  const { db } = options;
  const result: RecoveryResult = { interruptedJobs: [], destroyedSandboxes: [], orphanedSandboxes: [], errors: [] };

  // A new job must not become visible between the owner check and the recovery scan.
  const candidates = db.$client.transaction(() => {
    const now = options.now?.() ?? new Date();
    const activeOwners = new Set(listLeases(db)
      .filter((lease) => !lease.expiresAt || Date.parse(lease.expiresAt) > now.getTime())
      .map((lease) => lease.owner));
    for (const job of listUnfinishedJobs(db)) {
      if (activeOwners.has(job.id)) continue;
      updateJob(db, job.id, {
        status: "interrupted", finishedAt: now.toISOString(), error: "Process or lease expired before completion",
      });
      result.interruptedJobs.push(job.id);
    }
    return listManagedSandboxes(db).filter(sandbox =>
      isTemporary(sandbox) && (!sandbox.jobId || !activeOwners.has(sandbox.jobId)));
  }).immediate();

  for (const sandbox of candidates) {
    const cleanup = await cleanupTemporary(db, sandbox.id, { id: sandbox.providerSandboxRef }, () => {
      const backend = sandbox.backendId === options.backendId ? options.backend(sandbox.backendId) : undefined;
      return backend?.capabilities().sandboxReconnection === true ? backend : undefined;
    });
    if ("error" in cleanup) result.errors.push(safeErrorMessage(cleanup.error));
    if (cleanup.status === "destroyed") result.destroyedSandboxes.push(sandbox.id);
    if (cleanup.status === "orphaned") result.orphanedSandboxes.push(sandbox.id);
  }
  return result;
}
