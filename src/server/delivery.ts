import type { Backend, Command, SandboxRef } from "../backends/types.js";
import { phaseNetworkProfile, type Config } from "../config/schema.js";
import { YuzhicaiError, ProviderError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { createJob, updateJob } from "../db/jobs.js";
import { createLease, hasActiveLease, keepLeaseAlive, releaseLease, renewLease, type LeaseInput } from "../db/leases.js";
import { registerManagedSandbox, updateManagedSandbox } from "../db/sandboxes.js";
import { acquireSnapshotRestore } from "../db/snapshots.js";
import { JobLogger } from "../jobs/logger.js";
import { networkSecretValues, resolveNetworkProfile } from "../network/profiles.js";
import { safeErrorMessage, type SecretEnvironment } from "../network/secrets.js";
import { workspaceCommands } from "../prepare/commands.js";
import { phaseEnvironment } from "../prepare/environment.js";
import { reusableHead, snapshotMetadata } from "../snapshots/source.js";

import type { DeliveryResult, DeliverySelection, ProjectInfo } from "./protocol.js";
export type { DeliveryResult, ProjectInfo } from "./protocol.js";

/** Conservative Git ref names: no leading dash, no ranges, no whitespace or control characters. */
const refPattern = /^[A-Za-z0-9][A-Za-z0-9._/@+-]*$/;

export class UnknownProjectError extends YuzhicaiError {
  constructor(name: string) {
    super(`Unknown or disabled project: ${name}`, 2, "Check the project key in runtime.toml and that it is enabled.");
  }
}

export class NoHeadError extends YuzhicaiError {
  constructor(project: string, backend: string) {
    super(`No ready snapshot for ${project} on ${backend}`, 4, "Wait for the builder's scheduled build or trigger one.");
  }
}

export class InvalidRequestError extends YuzhicaiError {
  constructor(message: string) {
    super(message, 2, "Send a Git branch name without leading dashes or ranges.");
  }
}

export interface DeliveryOptions {
  db: AppDatabase;
  config: Config;
  backend: (id: string) => Backend;
  jobsDir: string;
  env?: SecretEnvironment;
  signal?: AbortSignal;
  now?: () => Date;
}

export interface DeliveryRequest extends DeliverySelection {
  project: string;
}

export function refArgument(value: string, field: string): string {
  if (!refPattern.test(value) || value.includes("..")) {
    throw new InvalidRequestError(`Invalid ${field}: ${JSON.stringify(value)}`);
  }
  return value;
}

/** The declarative view of a project plus the metadata of its current head snapshot. */
export function projectInfo(options: DeliveryOptions, name: string): ProjectInfo | null {
  const project = options.config.projects[name];
  if (!Object.hasOwn(options.config.projects, name) || !project) return null;
  const backendId = options.config.backend?.provider;
  const nowFn = options.now ?? (() => new Date());
  const head = backendId ? reusableHead(options.db, name, backendId, nowFn().getTime()) : undefined;
  const metadata = head ? snapshotMetadata(head) : undefined;
  return {
    name, enabled: project.enabled, branch: project.branch ?? null, workspace: project.workspace!,
    schedule: project.schedule ?? null,
    head: head ? {
      snapshotId: head.id, snapshotRef: head.providerSnapshotRef, commit: head.gitCommit,
      branch: metadata?.branch ?? null, builtAt: head.createdAt, expiresAt: head.expiresAt,
      preparedBy: metadata?.preparedBy ?? null,
    } : null,
  };
}

/**
 * Deliver a ready-to-hand-over sandbox to a member: restore the project head, check out the
 * requested branch (or create a sandbox-local branch), run `mise install` and the project's
 * `prepare` task with the snapshot phase's access, then clear every credential before the
 * sandbox reference leaves the builder. The member applies their own runtime phase on connect.
 */
export async function deliverSandbox(options: DeliveryOptions & DeliveryRequest): Promise<DeliveryResult> {
  options.signal?.throwIfAborted();
  const { db, config } = options;
  const project = config.projects[options.project];
  if (!project || !project.enabled) throw new UnknownProjectError(options.project);
  const backendSpec = config.backend;
  if (!backendSpec) throw new YuzhicaiError("No [backend] is configured in config.toml", 2);
  const backendId = backendSpec.provider;
  const nowFn = options.now ?? (() => new Date());
  const head = reusableHead(db, options.project, backendId, nowFn().getTime());
  if (!head) throw new NoHeadError(options.project, backendId);
  const backend = options.backend(backendId);
  const headBranch = snapshotMetadata(head).branch ?? project.branch ?? "HEAD";

  const branch = options.branch === undefined ? undefined : refArgument(options.branch, "branch");
  const newBranch = options.newBranch === undefined ? undefined : refArgument(options.newBranch, "newBranch");
  const base = branch ?? project.branch;

  const profile = phaseNetworkProfile(config, options.project, "snapshot");
  if (options.prepared && (branch || newBranch)) throw new InvalidRequestError("Prepared delivery cannot change branches");
  const snapshotNetwork = resolveNetworkProfile(options.prepared ? { ...profile, authorization: [] } : profile, options.env);
  const snapshotEnv = phaseEnvironment(config, options.project, "snapshot", snapshotNetwork);
  const secrets = networkSecretValues(snapshotNetwork);

  const jobId = crypto.randomUUID();
  const lease: LeaseInput = createLease("restore", head.id, jobId);
  if (!acquireSnapshotRestore(db, lease)) {
    throw new YuzhicaiError(`Snapshot is unavailable for restore: ${head.id}`, 4, "Retry after any concurrent restore finishes.");
  }
  const stopHeartbeat = keepLeaseAlive(db, lease);
  let sandbox: SandboxRef | undefined;
  let managedId: string | undefined;
  let jobCreated = false;
  const now = new Date().toISOString();

  try {
    createJob(db, {
      id: jobId, type: "run", projectId: options.project, backendId, status: "running", currentStep: "restore",
      attempt: 1, createdAt: now, startedAt: now, finishedAt: null, error: null, result: null,
    });
    jobCreated = true;
    const logger = new JobLogger(options.jobsDir, jobId, secrets);
    const execute = async (command: Command) => {
      const step = command.label ?? command.argv.join(" ");
      if (options.signal?.aborted) throw new YuzhicaiError("Delivery cancelled", 130, "Retry when ready.");
      updateJob(db, jobId, { currentStep: step });
      if (!renewLease(db, lease)) throw new Error("Restore lease lost");
      await logger.step(step);
      const result = await backend.exec(sandbox!, {
        ...command,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      await logger.result(result);
      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout).trim();
        throw new ProviderError(`${step} failed with exit code ${result.exitCode}${detail ? `: ${detail}` : ""}`);
      }
      return result;
    };

    const restoreOptions = {
      network: snapshotNetwork, sessionLabel: `yzc-deliver-${jobId}`,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    sandbox = await backend.restore({ ref: head.providerSnapshotRef }, restoreOptions);
    managedId = registerManagedSandbox(db, {
      id: crypto.randomUUID(), backendId, providerSandboxRef: sandbox.id, jobId, status: "preparing",
      createdAt: new Date().toISOString(), expiresAt: null, metadata: JSON.stringify({ snapshotId: head.id, snapshotRef: head.providerSnapshotRef }),
    }).id;

    const workspace = project.workspace!;
    const source = { delivery: true as const, branch, newBranch, base };
    if (!options.prepared) {
      for (const command of workspaceCommands(project, source, secrets.length > 0)) {
        await execute({ ...command, env: snapshotEnv });
      }
    }
    const commit = (await execute({
      argv: ["git", "rev-parse", "HEAD"], cwd: workspace, env: snapshotEnv,
    })).stdout.trim();
    if (!commit) throw new ProviderError("Missing Git commit");

    // Remove credentials while retaining the configured host policy.
    if (!renewLease(db, lease)) throw new Error("Restore lease lost");
    updateJob(db, jobId, { currentStep: "clear credentials" });
    await logger.step("clear credentials");
    await backend.applyNetwork(sandbox, { ...snapshotNetwork, headers: {}, secretValues: [] }, options.signal);
    options.signal?.throwIfAborted();

    const result: DeliveryResult = {
      jobId, sandboxId: sandbox.id, project: options.project, workspace,
      branch: newBranch ?? branch ?? headBranch, commit, snapshotRef: head.providerSnapshotRef,
    };
    db.$client.transaction(() => {
      if (!hasActiveLease(db, lease)) throw new Error("Restore lease lost before delivery");
      updateManagedSandbox(db, managedId!, { status: "delivered" });
      updateJob(db, jobId, {
        status: "succeeded", currentStep: "delivered", finishedAt: new Date().toISOString(), result: JSON.stringify(result),
      });
    }).immediate();
    return result;
  } catch (error) {
    const message = safeErrorMessage(error, secrets);
    if (jobCreated) updateJob(db, jobId, { status: "failed", finishedAt: new Date().toISOString(), error: message });
    if (sandbox) {
      let status: "destroyed" | "orphaned" = "destroyed";
      try {
        await backend.destroy(sandbox);
      } catch {
        status = "orphaned";
      }
      if (managedId) updateManagedSandbox(db, managedId, { status });
    }
    if (error instanceof YuzhicaiError) throw new YuzhicaiError(message, error.exitCode, error.fix);
    throw new ProviderError(message);
  } finally {
    stopHeartbeat();
    releaseLease(db, lease);
    if (sandbox) backend.release?.(sandbox);
  }
}
