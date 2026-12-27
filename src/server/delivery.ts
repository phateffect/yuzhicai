import type { Backend } from "../backends/types.js";
import { phaseNetworkProfile, type Config } from "../config/schema.js";
import { YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { runSandboxJob } from "../jobs/sandbox.js";
import type { SecretEnvironment } from "../network/secrets.js";
import { planRestore } from "../prepare/environment.js";
import { reusableHead, snapshotMetadata } from "../snapshots/source.js";
import { deliverySelection, type DeliveryResult, type DeliverySelection, type ProjectInfo } from "./protocol.js";
export { InvalidRequestError, type DeliveryResult, type ProjectInfo } from "./protocol.js";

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

  const selection = deliverySelection(options);
  const profile = phaseNetworkProfile(config, options.project, "snapshot");
  const { network, env, secrets, refresh } = planRestore(config, project, profile,
    selection.prepared ? "prepared" : { delivery: true, ...selection }, options.env);

  return runSandboxJob({
    db, backend, spec: backendSpec, projectId: options.project, jobsDir: options.jobsDir,
    signal: options.signal, secrets, mode: "builder",
    source: {
      snapshotId: head.id, snapshotRef: head.providerSnapshotRef, workspace: project.workspace!,
      restore: { network }, refresh,
    },
  }, async ({ jobId, execution, sandbox, workspace, snapshotRef }) => {
    const commit = await execution.commit(sandbox, workspace, env);
    // Preserve host restrictions when transferring ownership to the member.
    await execution.step("clear credentials");
    await backend.applyNetwork(sandbox, { ...network, headers: {}, secretValues: [] }, options.signal);
    return {
      jobId, sandboxId: sandbox.id, project: options.project, workspace,
      branch: selection.newBranch ?? selection.branch ?? headBranch, commit, snapshotRef,
    };
  });
}
