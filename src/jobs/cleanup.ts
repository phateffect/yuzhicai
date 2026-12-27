import { randomUUID } from "node:crypto";
import type { Backend, SandboxRef } from "../backends/types.js";
import type { AppDatabase } from "../db/database.js";
import { acquireLease, createLease, hasActiveLease, keepLeaseAlive, releaseLease, type LeaseInput } from "../db/leases.js";
import { getManagedSandbox, updateManagedSandbox, type ManagedSandbox } from "../db/sandboxes.js";

export function isTemporary(sandbox: ManagedSandbox | undefined): boolean {
  return sandbox !== undefined && sandbox.status !== "delivered" && sandbox.status !== "destroyed";
}

export async function withDestroyLease(
  db: AppDatabase, sandboxId: string, destroy: (lease: LeaseInput) => Promise<void>,
): Promise<boolean> {
  const lease = createLease("destroy", sandboxId, randomUUID());
  if (!acquireLease(db, lease)) return false;
  const stop = keepLeaseAlive(db, lease);
  try {
    await destroy(lease);
    return true;
  } finally {
    stop();
    releaseLease(db, lease);
  }
}

interface CleanupResult {
  status?: "destroyed" | "orphaned";
  error?: unknown;
}

/** The original job and recovery may both observe a temporary sandbox after lease loss. */
export async function cleanupTemporary(
  db: AppDatabase, managedId: string | undefined, sandbox: SandboxRef, backend: () => Backend | undefined,
): Promise<CleanupResult> {
  const result: CleanupResult = {};
  await withDestroyLease(db, sandbox.id, async lease => {
    if (managedId && !isTemporary(getManagedSandbox(db, managedId))) return;
    let status: "destroyed" | "orphaned" = "orphaned";
    try {
      const driver = backend();
      if (driver) {
        await driver.destroy(sandbox);
        status = "destroyed";
      }
    } catch (error) {
      result.error = error;
    }
    if (!managedId) return;
    db.$client.transaction(() => {
      if (!hasActiveLease(db, lease) || !isTemporary(getManagedSandbox(db, managedId))) return;
      updateManagedSandbox(db, managedId, { status });
      result.status = status;
    }).immediate();
  });
  return result;
}
