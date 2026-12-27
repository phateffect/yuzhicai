import { randomUUID } from "node:crypto";
import type { Backend, SandboxRef, SavedSnapshot } from "../backends/types.js";
import { templateFingerprint } from "../backends/e2b/template.js";
import { backendTemplateRef, phaseNetworkProfile, aliyunTemplateSpec, type Config } from "../config/schema.js";
import type { SnapshotDescriptor } from "../core/descriptors.js";
import { ProviderError, YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { createJob, failRunningJob, updateJob } from "../db/jobs.js";
import { acquireLease, createLease, keepLeaseAlive, releaseLease, renewLease } from "../db/leases.js";
import { registerManagedSandbox } from "../db/sandboxes.js";
import {
  acquireSnapshotRestore, deleteSnapshot, getSnapshot, getSnapshotHead, hasProviderSnapshotRef,
  insertSnapshot, publishSnapshot, updatePendingSnapshot,
} from "../db/snapshots.js";
import { cleanupTemporary } from "../jobs/cleanup.js";
import { JobExecution } from "../jobs/execution.js";
import { reusableHead, snapshotMetadata } from "../snapshots/source.js";
import { safeErrorMessage, type SecretEnvironment } from "../network/secrets.js";
import { hostsInitialization, workspaceCommands } from "./commands.js";
import { resolvePhase, shellInitialization } from "./environment.js";

export interface PrepareEngineOptions {
  db: AppDatabase;
  config: Config;
  backend: (id: string) => Backend;
  jobsDir: string;
  env?: SecretEnvironment;
  signal?: AbortSignal;
  /** Recorded in snapshot metadata: who owns the build. Defaults to standalone. */
  preparedBy?: "builder" | "standalone";
}

export interface PrepareOptions {
  clean?: boolean;
}

function providerSnapshotName(projectId: string, snapshotId: string): string {
  const suffix = `-${snapshotId}`;
  const prefix = projectId.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  return prefix.slice(0, 63 - suffix.length).replace(/-+$/g, "") + suffix;
}

export class PrepareEngine {
  constructor(private readonly options: PrepareEngineOptions) {}

  async prepare(projectId: string, prepareOptions: PrepareOptions = {}): Promise<SnapshotDescriptor> {
    const config = this.options.config;
    const project = config.projects[projectId];
    if (!project) throw new Error(`Unknown project: ${projectId}`);
    const backendSpec = config.backend;
    if (!backendSpec) throw new Error("No [backend] is configured in config.toml");
    const backendId = backendSpec.provider;
    const profile = phaseNetworkProfile(config, projectId, "snapshot");
    const backend = this.options.backend(backendId);
    const template = backendTemplateRef(backendSpec);
    // The builder's own template/image identity: a managed build fingerprint, or the Template ID.
    const build = aliyunTemplateSpec(backendSpec);
    const templateIdentity = build ? templateFingerprint(build) : template;
    const jobId = randomUUID();
    const lease = createLease("prepare", `${projectId}:${backendId}`, jobId);
    if (!acquireLease(this.options.db, lease)) {
      throw new YuzhicaiError(`Prepare already in progress for ${projectId} on ${backendId}`, 4, "Wait for the active prepare job to finish.");
    }

    const stopHeartbeat = keepLeaseAlive(this.options.db, lease);
    let secrets: string[] = [];
    let sandbox: SandboxRef | undefined;
    let releaseRestore: (() => void) | undefined;
    let managedId: string | undefined;
    let pendingId: string | undefined;
    let nativeSnapshot: SavedSnapshot | undefined;

    try {
      const now = new Date().toISOString();
      createJob(this.options.db, {
        id: jobId, type: "prepare", projectId, backendId, status: "running", currentStep: "create",
        attempt: 1, createdAt: now, startedAt: now, finishedAt: null, error: null, result: null,
      });
      const phase = resolvePhase(config, project, "snapshot", profile, this.options.env);
      const { network, env } = phase;
      secrets = phase.secrets;
      const execution = new JobExecution({
        db: this.options.db, backend, lease, jobsDir: this.options.jobsDir, secrets,
        signal: this.options.signal, operation: "Prepare",
      });
      const candidate = prepareOptions.clean ? undefined : reusableHead(this.options.db, projectId, backendId, Date.now());
      // A template or image change forces a clean prepare even without fingerprints (ADR-0016).
      const previous = candidate && snapshotMetadata(candidate).templateIdentity === templateIdentity ? candidate : undefined;
      const sandboxOptions = {
        network, env, sessionLabel: `yzc-prepare-${jobId}`,
        ...(this.options.signal ? { signal: this.options.signal } : {}),
      };
      if (previous) {
        const restoreLease = createLease("prepare-restore", previous.id, jobId);
        if (!acquireSnapshotRestore(this.options.db, restoreLease)) {
          throw new YuzhicaiError("Previous snapshot is unavailable for restore", 4, "Retry prepare or use --clean.");
        }
        const stopRestoreHeartbeat = keepLeaseAlive(this.options.db, restoreLease);
        releaseRestore = () => {
          stopRestoreHeartbeat();
          releaseLease(this.options.db, restoreLease);
        };
        sandbox = await backend.restore({ ref: previous.providerSnapshotRef }, sandboxOptions);
        if (!renewLease(this.options.db, restoreLease)) throw new Error("Restore lease lost");
      } else {
        sandbox = await backend.create(template, sandboxOptions);
      }
      managedId = registerManagedSandbox(this.options.db, {
        id: randomUUID(), backendId, providerSandboxRef: sandbox.id, jobId, status: "preparing",
        createdAt: new Date().toISOString(), expiresAt: null, metadata: "{}",
      }).id;

      await execution.checked(sandbox, { ...hostsInitialization(config.defaults.hosts), env });
      for (const command of workspaceCommands(project, { build: previous ? "incremental" : "clean" }, secrets.length > 0)) {
        await execution.checked(sandbox, { ...command, env });
      }
      await execution.checked(sandbox, shellInitialization(project, env));
      const cwd = project.workspace!;
      await execution.checked(sandbox, { argv: ["sync"], cwd, env });
      const commit = await execution.commit(sandbox, cwd, env);

      const snapshotId = randomUUID();
      const createdAt = this.#nextSnapshotTimestamp(projectId, backendId);
      await execution.step("snapshot");
      nativeSnapshot = await backend.snapshot(sandbox, snapshotId, providerSnapshotName(projectId, snapshotId));
      // The provider owns the snapshot from here; the row stays pending until publication succeeds.
      pendingId = insertSnapshot(this.options.db, {
        id: snapshotId, projectId, backendId,
        templateRef: previous?.templateRef ?? sandbox.templateRef ?? template,
        gitCommit: commit, createdAt, providerSnapshotRef: nativeSnapshot.ref, expiresAt: nativeSnapshot.expiresAt ?? null,
        status: "pending", metadata: JSON.stringify({
          workspace: cwd, prepareJobId: jobId, templateIdentity,
          preparedBy: this.options.preparedBy ?? "standalone",
          ...(project.branch ? { branch: project.branch } : {}),
        }),
      }).id;
      if (this.options.signal?.aborted) throw new YuzhicaiError("Prepare cancelled", 130, "Retry when ready.");

      const descriptor: SnapshotDescriptor = {
        id: snapshotId, project: projectId, backend: backendId, driver: "e2b",
        snapshotRef: nativeSnapshot.ref, commit, workspace: cwd, preparedAt: createdAt, expiresAt: nativeSnapshot.expiresAt ?? null,
      };
      this.options.db.$client.transaction(() => {
        publishSnapshot(this.options.db, snapshotId, lease);
        updateJob(this.options.db, jobId, {
          status: "succeeded", currentStep: "published", finishedAt: new Date().toISOString(), result: JSON.stringify(descriptor),
        });
      }).immediate();
      return descriptor;
    } catch (error) {
      const message = safeErrorMessage(error, secrets);
      if (nativeSnapshot) {
        try {
          // An insert can fail because the provider returned a reference already in use.
          const canDelete = pendingId
            ? updatePendingSnapshot(this.options.db, pendingId, { status: "failed" })
            : !hasProviderSnapshotRef(this.options.db, nativeSnapshot.ref);
          if (canDelete) {
            await backend.deleteSnapshot(nativeSnapshot);
            if (pendingId) deleteSnapshot(this.options.db, pendingId);
          }
        } catch {
          // Keep the failed record for GC to retry.
        }
      }
      failRunningJob(this.options.db, jobId, message);
      if (error instanceof YuzhicaiError) throw new YuzhicaiError(message, error.exitCode, error.fix);
      throw new ProviderError(message);
    } finally {
      try {
        if (sandbox) {
          const cleanup = await cleanupTemporary(this.options.db, managedId, sandbox, () => backend);
          if (cleanup.status !== "destroyed") backend.release?.(sandbox);
        }
      } finally {
        stopHeartbeat();
        try {
          releaseRestore?.();
        } finally {
          releaseLease(this.options.db, lease);
        }
      }
    }
  }

  #nextSnapshotTimestamp(projectId: string, backendId: string): string {
    const now = Date.now();
    const head = getSnapshotHead(this.options.db, projectId, backendId);
    const current = head ? getSnapshot(this.options.db, head.snapshotId) : undefined;
    const previous = current ? Date.parse(current.createdAt) : 0;
    return new Date(Math.max(now, previous + 1)).toISOString();
  }
}
