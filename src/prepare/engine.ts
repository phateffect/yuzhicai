import { randomUUID } from "node:crypto";
import type { Backend, Command, SandboxRef, SavedSnapshot } from "../backends/types.js";
import { templateFingerprint } from "../backends/e2b/template.js";
import { backendTemplateRef, phaseNetworkProfile, aliyunTemplateSpec, type Config, type ProjectSpec } from "../config/schema.js";
import type { SnapshotDescriptor } from "../core/descriptors.js";
import { ProviderError, YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { createJob, updateJob } from "../db/jobs.js";
import { acquireLease, createLease, keepLeaseAlive, releaseLease, renewLease, type LeaseInput } from "../db/leases.js";
import { registerManagedSandbox, updateManagedSandbox } from "../db/sandboxes.js";
import {
  acquireSnapshotRestore, deleteSnapshot, getSnapshot, getSnapshotHead, insertSnapshot, publishSnapshot,
  updatePendingSnapshot,
} from "../db/snapshots.js";
import { JobLogger } from "../jobs/logger.js";
import { networkSecretValues, resolveNetworkProfile } from "../network/profiles.js";
import { reusableHead, snapshotMetadata } from "../snapshots/source.js";
import { safeErrorMessage, type SecretEnvironment } from "../network/secrets.js";
import { hostsInitialization, workspaceCommands } from "./commands.js";
import { phaseEnvironment, shellInitialization } from "./environment.js";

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
    let jobCreated = false;

    try {
      const now = new Date().toISOString();
      createJob(this.options.db, {
        id: jobId, type: "prepare", projectId, backendId, status: "running", currentStep: "create",
        attempt: 1, createdAt: now, startedAt: now, finishedAt: null, error: null, result: null,
      });
      jobCreated = true;
      const network = resolveNetworkProfile(profile, this.options.env);
      secrets = networkSecretValues(network);
      const env = phaseEnvironment(this.options.config, projectId, "snapshot", network);
      const logger = new JobLogger(this.options.jobsDir, jobId, secrets);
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

      await this.#execute(backend, sandbox, { ...hostsInitialization(this.options.config.defaults.hosts), env }, jobId, lease, logger);
      for (const command of workspaceCommands(project, { build: previous ? "incremental" : "clean" }, secrets.length > 0)) {
        await this.#execute(backend, sandbox, { ...command, env }, jobId, lease, logger);
      }
      await this.#execute(backend, sandbox, shellInitialization(project, env), jobId, lease, logger);
      const workspace = { cwd: project.workspace!, env };
      await this.#execute(backend, sandbox, { ...workspace, argv: ["sync"] }, jobId, lease, logger);
      const commitResult = await this.#execute(backend, sandbox, { ...workspace, argv: ["git", "rev-parse", "HEAD"] }, jobId, lease, logger);
      const commit = commitResult.stdout.trim();

      const snapshotId = randomUUID();
      const createdAt = this.#nextSnapshotTimestamp(projectId, backendId);
      await this.#step("snapshot", jobId, lease, logger);
      nativeSnapshot = await backend.snapshot(sandbox, snapshotId, providerSnapshotName(projectId, snapshotId));
      // The provider owns the snapshot from here; the row stays pending until publication succeeds.
      pendingId = insertSnapshot(this.options.db, {
        id: snapshotId, projectId, backendId,
        templateRef: previous?.templateRef ?? sandbox.templateRef ?? template,
        gitCommit: commit, createdAt, providerSnapshotRef: nativeSnapshot.ref, expiresAt: nativeSnapshot.expiresAt ?? null,
        status: "pending", metadata: JSON.stringify({
          workspace: project.workspace, prepareJobId: jobId, templateIdentity,
          preparedBy: this.options.preparedBy ?? "standalone",
          ...(project.branch ? { branch: project.branch } : {}),
        }),
      }).id;
      if (this.options.signal?.aborted) throw new YuzhicaiError("Prepare cancelled", 130, "Retry when ready.");

      const descriptor: SnapshotDescriptor = {
        id: snapshotId, project: projectId, backend: backendId, driver: "e2b",
        snapshotRef: nativeSnapshot.ref, commit, workspace: project.workspace!, preparedAt: createdAt, expiresAt: nativeSnapshot.expiresAt ?? null,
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
      if (pendingId) updatePendingSnapshot(this.options.db, pendingId, { status: "failed" });
      if (nativeSnapshot) {
        try {
          await backend.deleteSnapshot(nativeSnapshot);
          if (pendingId) deleteSnapshot(this.options.db, pendingId);
        } catch {
          // Keep the failed record for GC to retry.
        }
      }
      if (jobCreated) updateJob(this.options.db, jobId, {
        status: "failed", finishedAt: new Date().toISOString(), error: message,
      });
      if (error instanceof YuzhicaiError) throw new YuzhicaiError(message, error.exitCode, error.fix);
      throw new ProviderError(message);
    } finally {
      try {
        if (sandbox) {
          let status: "destroyed" | "orphaned" = "destroyed";
          try {
            await backend.destroy(sandbox);
          } catch {
            status = "orphaned";
          }
          if (managedId) updateManagedSandbox(this.options.db, managedId, { status });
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

  async #step(step: string, jobId: string, lease: LeaseInput, logger: JobLogger): Promise<void> {
    if (this.options.signal?.aborted) throw new YuzhicaiError("Prepare cancelled", 130, "Retry when ready.");
    updateJob(this.options.db, jobId, { currentStep: step });
    if (!renewLease(this.options.db, lease)) throw new Error("Prepare lease lost");
    await logger.step(step);
  }

  async #execute(backend: Backend, sandbox: SandboxRef, command: Command, jobId: string, lease: LeaseInput, logger: JobLogger) {
    const step = command.label ?? command.argv.join(" ");
    await this.#step(step, jobId, lease, logger);
    const result = await backend.exec(sandbox, {
      ...command,
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    });
    await logger.result(result);
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new ProviderError(`${step} failed with exit code ${result.exitCode}${detail ? `: ${detail}` : ""}`);
    }
    return result;
  }
}
