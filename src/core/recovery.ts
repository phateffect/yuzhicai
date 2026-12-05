import type { Backend } from "../backends/types.js";
import type { AppDatabase } from "../db/database.js";
import { listUnfinishedJobs, updateJob } from "../db/jobs.js";
import { listLeases } from "../db/leases.js";
import { listManagedSandboxes, updateManagedSandbox } from "../db/sandboxes.js";
import { safeErrorMessage } from "../network/secrets.js";

export interface RecoveryOptions {
  db: AppDatabase;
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
  const now = (options.now ?? (() => new Date()))();
  const activeOwners = new Set(listLeases(options.db)
    .filter((lease) => !lease.expiresAt || Date.parse(lease.expiresAt) > now.getTime())
    .map((lease) => lease.owner));
  const result: RecoveryResult = { interruptedJobs: [], destroyedSandboxes: [], orphanedSandboxes: [], errors: [] };

  for (const job of listUnfinishedJobs(options.db)) {
    if (activeOwners.has(job.id)) continue;
    updateJob(options.db, job.id, {
      status: "interrupted", finishedAt: now.toISOString(), error: "Process or lease expired before completion",
    });
    result.interruptedJobs.push(job.id);
  }

  for (const sandbox of listManagedSandboxes(options.db)) {
    if (sandbox.status === "delivered" || sandbox.status === "destroyed") continue;
    if (sandbox.jobId && activeOwners.has(sandbox.jobId)) continue;
    const backend = options.backend(sandbox.backendId);
    if (backend.capabilities().sandboxReconnection !== true) {
      updateManagedSandbox(options.db, sandbox.id, { status: "orphaned" });
      result.orphanedSandboxes.push(sandbox.id);
      continue;
    }
    try {
      await backend.destroy({ id: sandbox.providerSandboxRef });
      updateManagedSandbox(options.db, sandbox.id, { status: "destroyed" });
      result.destroyedSandboxes.push(sandbox.id);
    } catch (error) {
      updateManagedSandbox(options.db, sandbox.id, { status: "orphaned" });
      result.orphanedSandboxes.push(sandbox.id);
      result.errors.push(safeErrorMessage(error));
    }
  }
  return result;
}
