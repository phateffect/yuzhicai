import { randomUUID } from "node:crypto";
import type { Backend, Command, SandboxOptions, SandboxRef } from "../backends/types.js";
import type { BackendSpec } from "../config/schema.js";
import { ProviderError, YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { createJob, failRunningJob, updateJob } from "../db/jobs.js";
import { acquireLease, createLease, hasActiveLease, keepLeaseAlive, releaseLease, type LeaseInput } from "../db/leases.js";
import { getManagedSandbox, registerManagedSandbox, updateManagedSandbox } from "../db/sandboxes.js";
import { acquireSnapshotRestore } from "../db/snapshots.js";
import { safeErrorMessage } from "../network/secrets.js";
import { cleanupTemporary } from "./cleanup.js";
import { JobExecution } from "./execution.js";

export type SandboxSource =
  | {
    snapshotId: string;
    snapshotRef: string;
    workspace: string;
    restore: Pick<SandboxOptions, "network" | "env">;
    refresh: Command[];
  }
  | { request: () => Promise<{ jobId: string; sandboxId: string; snapshotRef: string; workspace: string }> };

interface SandboxJobOptions {
  db: AppDatabase;
  backend: Backend;
  spec: BackendSpec;
  projectId: string;
  jobsDir: string;
  signal?: AbortSignal | undefined;
  secrets: string[];
  source: SandboxSource;
  mode: "foreground" | "detached" | "builder";
}

interface SandboxJob {
  jobId: string;
  markReady(): void;
  execution: JobExecution;
  sandbox: SandboxRef;
  workspace: string;
  snapshotRef: string;
}

function startRun({ db, source, projectId, spec }: SandboxJobOptions): LeaseInput {
  const jobId = randomUUID();
  return db.$client.transaction(() => {
    const member = "request" in source;
    const lease = member ? createLease("member-run", jobId, jobId) : createLease("restore", source.snapshotId, jobId);
    if (member && !acquireLease(db, lease)) throw new YuzhicaiError("Member run lease unavailable", 4);
    if (!member && !acquireSnapshotRestore(db, lease)) {
      throw new YuzhicaiError(`Snapshot is unavailable for restore: ${source.snapshotId}`,
        4, "Retry after any concurrent restore or deletion finishes.");
    }
    const now = new Date().toISOString();
    createJob(db, {
      id: jobId, type: "run", projectId, backendId: spec.provider, status: "running",
      createdAt: now, startedAt: now,
    });
    return lease;
  }).immediate();
}

/** Own the sandbox and lease until foreground cleanup or an atomic handover. */
export async function runSandboxJob<T>(options: SandboxJobOptions, use: (job: SandboxJob) => Promise<T>): Promise<T> {
  const { db, backend, source, mode, secrets, signal, jobsDir, spec } = options;
  const operation = mode === "builder" ? "Delivery" : "Run";
  const lease = startRun(options);
  const jobId = lease.owner;
  const stop = keepLeaseAlive(db, lease);
  let sandbox: SandboxRef | undefined;
  let managedId: string | undefined;

  function whileOwned(update: () => void) {
    db.$client.transaction(() => {
      if (signal?.aborted) throw new YuzhicaiError(`${operation} cancelled`, 130, "Retry when ready.");
      if (!hasActiveLease(db, lease)) throw new Error("Restore lease lost before delivery");
      update();
    }).immediate();
  }

  async function destroyOwned() {
    if (!sandbox) return;
    const owned = sandbox;
    sandbox = undefined;
    const cleanup = await cleanupTemporary(db, managedId, owned, () => backend);
    if (cleanup.status !== "destroyed") backend.release?.(owned);
    if ("error" in cleanup) {
      throw new ProviderError(`Sandbox ${owned.id} cleanup failed: ${safeErrorMessage(cleanup.error, secrets)}`,
        "Inspect the provider resource.");
    }
  }

  try {
    const member = "request" in source;
    const execution = new JobExecution({ db, backend, lease, jobsDir, secrets, signal, operation });
    await execution.step(member ? "request sandbox" : "restore");
    let metadata;
    let workspace: string;
    if (member) {
      const delivery = await source.request();
      sandbox = { id: delivery.sandboxId };
      workspace = delivery.workspace;
      metadata = { snapshotRef: delivery.snapshotRef, serverJobId: delivery.jobId };
    } else {
      sandbox = await backend.restore({ ref: source.snapshotRef }, {
        ...source.restore, sessionLabel: `yzc-${mode === "builder" ? "deliver" : "run"}-${jobId}`,
        ...(signal ? { signal } : {}),
      });
      workspace = source.workspace;
      metadata = { snapshotRef: source.snapshotRef, snapshotId: source.snapshotId };
    }

    // Register before connect so even a failed member attachment can be cleaned up.
    const record = registerManagedSandbox(db, {
      id: randomUUID(), backendId: spec.provider, providerSandboxRef: sandbox.id, jobId, status: "preparing",
      createdAt: new Date().toISOString(), metadata: JSON.stringify(metadata),
    });
    managedId = record.id;
    if (member) {
      await execution.step("connect");
      const connected = await backend.connect(sandbox);
      if (connected.id !== sandbox.id) {
        backend.release?.(connected);
        throw new ProviderError("Connected to an unexpected sandbox");
      }
      sandbox = connected;
    } else {
      for (const command of source.refresh) await execution.checked(sandbox, command);
    }

    const markReady = () => whileOwned(() => updateManagedSandbox(db, record.id, { status: "ready" }));
    const result = await use({ jobId, markReady, execution, sandbox, workspace, snapshotRef: metadata.snapshotRef });
    if (mode === "foreground") await destroyOwned();
    whileOwned(() => {
      if (mode === "foreground") {
        if (getManagedSandbox(db, record.id)?.status !== "destroyed") {
          throw new ProviderError("Foreground sandbox cleanup has not completed", "Inspect the provider resource.");
        }
      } else {
        const detached = mode === "detached" ? { region: spec.region, teamId: spec.teamId, detached: result } : {};
        updateManagedSandbox(db, record.id, { status: "delivered", metadata: JSON.stringify({ ...metadata, ...detached }) });
      }
      updateJob(db, jobId, {
        status: "succeeded", currentStep: mode === "foreground" ? "completed" : "delivered",
        finishedAt: new Date().toISOString(), result: JSON.stringify(result),
      });
    });
    return result;
  } catch (error) {
    let message = safeErrorMessage(error, secrets);
    try {
      await destroyOwned();
    } catch (cleanupError) {
      message += `\n${safeErrorMessage(cleanupError, secrets)}`;
    }
    failRunningJob(db, jobId, message);
    if (error instanceof YuzhicaiError) throw new YuzhicaiError(message, error.exitCode, error.fix);
    throw new ProviderError(message);
  } finally {
    stop();
    releaseLease(db, lease);
    if (sandbox) backend.release?.(sandbox);
  }
}
