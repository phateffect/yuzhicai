import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Backend, Command, SandboxRef, SnapshotRef } from "../backends/types.js";
import { compileNetworkProfile, type CompiledNetworkProfile } from "../backends/gondolin/network.js";
import type { Config, NetworkProfile, ProjectSpec } from "../config/schema.js";
import { validateProjectTrust } from "../config/schema.js";
import type { SnapshotDescriptor } from "../core/descriptors.js";
import { ProviderError, YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { createJob, updateJob } from "../db/jobs.js";
import { acquireLease, releaseLease, renewLease, type LeaseInput } from "../db/leases.js";
import { registerManagedSandbox, updateManagedSandbox } from "../db/sandboxes.js";
import { getSnapshot, getSnapshotHead, insertSnapshot, publishSnapshot, updateSnapshotStatus, deleteSnapshot } from "../db/snapshots.js";
import { JobLogger } from "../jobs/logger.js";
import { safeErrorMessage, type SecretEnvironment } from "../network/secrets.js";
import { cloneCommand, fetchCommand, miseCommands, resetCommand } from "./commands.js";

const publicProfile: NetworkProfile = { denied: [], headers: {}, paths: {} };

export interface PrepareEngineOptions {
  db: AppDatabase;
  config: Config;
  backend: (id: string) => Backend;
  snapshotsDir: string;
  jobsDir: string;
  env?: SecretEnvironment;
  signal?: AbortSignal;
}

export interface PrepareOptions {
  clean?: boolean;
}

export class PrepareEngine {
  constructor(private readonly options: PrepareEngineOptions) {}

  async prepare(projectId: string, backendId: string, prepareOptions: PrepareOptions = {}): Promise<SnapshotDescriptor> {
    const project = this.options.config.projects[projectId];
    if (!project) throw new Error(`Unknown project: ${projectId}`);
    validateProjectTrust(this.options.config, projectId);
    const backendSpec = this.options.config.backends[backendId];
    if (!backendSpec) throw new Error(`Unknown backend: ${backendId}`);
    const jobId = randomUUID();
    const lease = this.#lease(projectId, backendId, jobId);
    if (!acquireLease(this.options.db, lease)) {
      throw new YuzhicaiError(`Prepare already in progress for ${projectId} on ${backendId}`, 4, "Wait for the active prepare job to finish.");
    }

    const now = new Date().toISOString();
    createJob(this.options.db, {
      id: jobId, type: "prepare", projectId, backendId, status: "running", currentStep: "create",
      attempt: 1, createdAt: now, startedAt: now, finishedAt: null, error: null, result: null,
    });

    let network: CompiledNetworkProfile | undefined;
    let logger: JobLogger | undefined;
    let sandbox: SandboxRef | undefined;
    let managedId: string | undefined;
    let snapshotId: string | undefined;
    let nativeSnapshot: SnapshotRef | undefined;
    let published = false;

    try {
      const profileName = project.network ?? this.options.config.defaults.network;
      const profile = profileName ? this.options.config["network-profiles"][profileName]! : publicProfile;
      network = compileNetworkProfile(profile, this.options.env);
      logger = new JobLogger(this.options.jobsDir, jobId, network.secretValues);
      const backend = this.options.backend(backendId);
      const previous = prepareOptions.clean ? undefined : this.#usableHead(projectId, backendId);
      sandbox = previous
        ? await backend.restore({ ref: previous.providerSnapshotRef }, { network, sessionLabel: `yzc-prepare-${jobId}` })
        : await backend.create(backendSpec.template, { network, sessionLabel: `yzc-prepare-${jobId}` });
      managedId = randomUUID();
      registerManagedSandbox(this.options.db, {
        id: managedId, backendId, providerSandboxRef: sandbox.id, jobId, status: "preparing",
        createdAt: new Date().toISOString(), expiresAt: null, metadata: "{}",
      });

      if (previous) {
        await this.#execute(sandbox, { argv: fetchCommand(), cwd: project.workspace! }, jobId, lease, logger);
        await this.#execute(sandbox, { argv: resetCommand(project), cwd: project.workspace! }, jobId, lease, logger);
      } else {
        await this.#execute(sandbox, { argv: ["mkdir", "-p", dirname(project.workspace!)] }, jobId, lease, logger);
        await this.#execute(sandbox, { argv: cloneCommand(project) }, jobId, lease, logger);
      }
      for (const argv of miseCommands(project)) {
        await this.#execute(sandbox, { argv, cwd: project.workspace! }, jobId, lease, logger);
      }
      await this.#execute(sandbox, { argv: ["sync"], cwd: project.workspace! }, jobId, lease, logger);
      const commitResult = await this.#execute(sandbox, { argv: ["git", "rev-parse", "HEAD"], cwd: project.workspace! }, jobId, lease, logger);
      const commit = commitResult.stdout.trim();

      snapshotId = randomUUID();
      const createdAt = this.#nextSnapshotTimestamp(projectId, backendId);
      const destination = join(this.options.snapshotsDir, `${snapshotId}.qcow2`);
      await mkdir(this.options.snapshotsDir, { recursive: true, mode: 0o700 });
      insertSnapshot(this.options.db, {
        id: snapshotId, projectId, backendId, providerSnapshotRef: destination, templateRef: backendSpec.template,
        gitCommit: commit, createdAt, expiresAt: null, status: "pending", metadata: "{}",
      });
      await this.#step("snapshot", jobId, lease, logger);
      nativeSnapshot = await backend.snapshot(sandbox, destination);
      publishSnapshot(this.options.db, snapshotId);
      published = true;
      updateManagedSandbox(this.options.db, managedId, { status: "destroyed" });

      const descriptor: SnapshotDescriptor = {
        id: snapshotId, project: projectId, backend: backendId, driver: backendSpec.driver,
        snapshotRef: nativeSnapshot.ref, commit, workspace: project.workspace!, preparedAt: createdAt, expiresAt: null,
      };
      updateJob(this.options.db, jobId, {
        status: "succeeded", currentStep: "published", finishedAt: new Date().toISOString(), result: JSON.stringify(descriptor),
      });
      return descriptor;
    } catch (error) {
      const secrets = network?.secretValues ?? [];
      const message = safeErrorMessage(error, secrets);
      if (managedId) updateManagedSandbox(this.options.db, managedId, { status: "orphaned" });
      if (snapshotId) updateSnapshotStatus(this.options.db, snapshotId, "failed");
      if (nativeSnapshot && !published) {
        await this.options.backend(backendId).deleteSnapshot(nativeSnapshot).catch(() => undefined);
        deleteSnapshot(this.options.db, snapshotId!);
      }
      updateJob(this.options.db, jobId, {
        status: "failed", finishedAt: new Date().toISOString(), error: message,
      });
      if (error instanceof YuzhicaiError) throw new YuzhicaiError(message, error.exitCode, error.fix);
      throw new ProviderError(message);
    } finally {
      if (sandbox) await this.options.backend(backendId).destroy(sandbox).catch(() => undefined);
      releaseLease(this.options.db, lease);
    }
  }

  #usableHead(projectId: string, backendId: string) {
    const head = getSnapshotHead(this.options.db, projectId, backendId);
    if (!head) return undefined;
    const snapshot = getSnapshot(this.options.db, head.snapshotId);
    if (!snapshot || snapshot.status !== "ready") return undefined;
    if (snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= Date.now()) return undefined;
    return snapshot;
  }

  #nextSnapshotTimestamp(projectId: string, backendId: string): string {
    const now = Date.now();
    const head = getSnapshotHead(this.options.db, projectId, backendId);
    const current = head ? getSnapshot(this.options.db, head.snapshotId) : undefined;
    const previous = current ? Date.parse(current.createdAt) : 0;
    return new Date(Math.max(now, previous + 1)).toISOString();
  }

  #lease(projectId: string, backendId: string, jobId: string): LeaseInput {
    const createdAt = new Date().toISOString();
    return {
      resourceType: "prepare", resourceRef: `${projectId}:${backendId}`, owner: jobId,
      createdAt, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    };
  }

  async #step(step: string, jobId: string, lease: LeaseInput, logger: JobLogger): Promise<void> {
    updateJob(this.options.db, jobId, { currentStep: step });
    renewLease(this.options.db, { ...lease, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() });
    await logger.step(step);
  }

  async #execute(sandbox: SandboxRef, command: Command, jobId: string, lease: LeaseInput, logger: JobLogger) {
    if (this.options.signal?.aborted) throw new YuzhicaiError("Prepare cancelled", 130, "Retry when ready.");
    const step = command.argv.join(" ");
    await this.#step(step, jobId, lease, logger);
    const backendId = lease.resourceRef.slice(lease.resourceRef.indexOf(":") + 1);
    const result = await this.options.backend(backendId).exec(sandbox, {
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
