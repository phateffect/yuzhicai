import { randomUUID } from "node:crypto";
import PQueue from "p-queue";
import type { Backend, Command, SandboxRef } from "../backends/types.js";
import { BackendRegistry } from "../backends/registry.js";
import { compileNetworkProfile, type CompiledNetworkProfile } from "../backends/gondolin/network.js";
import type { Config, NetworkProfile, ProjectSpec } from "../config/schema.js";
import type { ConfigStore } from "../config/store.js";
import type { AppDatabase } from "../db/database.js";
import { createJob, updateJob } from "../db/jobs.js";
import { acquireLease, releaseLease, renewLease, type LeaseInput } from "../db/leases.js";
import { registerManagedSandbox, updateManagedSandbox } from "../db/sandboxes.js";
import { JobLogger } from "../jobs/logger.js";
import { safeErrorMessage, type SecretEnvironment } from "../network/secrets.js";
import { PrepareEngine, type PrepareOptions } from "../prepare/engine.js";
import { checkoutCommand, fetchCommand, miseCommands, resetCommand } from "../prepare/commands.js";
import { SnapshotService, type GCOptions, type GCResult } from "../snapshots/service.js";
import type { SandboxDescriptor, SnapshotDescriptor } from "./descriptors.js";
import { ProviderError, UnsupportedCapabilityError, YuzhicaiError } from "./errors.js";
import { recoverResources, type RecoveryResult } from "./recovery.js";

const publicProfile: NetworkProfile = { denied: [], headers: {}, paths: {} };

export interface YuzhicaiOptions {
  db: AppDatabase;
  config: Config;
  store: ConfigStore;
  backend?: (id: string) => Backend;
  snapshotsDir: string;
  jobsDir: string;
  env?: SecretEnvironment;
  signal?: AbortSignal;
}

export interface ProjectOptions {
  backend?: string;
}

export interface LaunchOptions extends ProjectOptions {
  project: string;
  ref?: string;
  network?: string;
  ifMissing?: "prepare" | "fail";
}

export interface EnvironmentHandle<TNative> {
  descriptor: SandboxDescriptor;
  native: TNative;
  dispose(): Promise<void>;
}

export interface RunOptions extends LaunchOptions {
  command: string[];
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  pty?: boolean;
}

export interface RunResult {
  descriptor: SandboxDescriptor;
  exitCode: number;
}

interface PreparedEnvironment {
  backend: Backend;
  sandbox: SandboxRef;
  descriptor: SandboxDescriptor;
  jobId: string;
  managedId: string;
  lease: LeaseInput;
  logger: JobLogger;
  secretValues: string[];
}

export class Yuzhicai {
  readonly #backend: (id: string) => Backend;
  readonly #queues = new Map<string, PQueue>();

  constructor(private readonly options: YuzhicaiOptions) {
    if (options.backend) {
      this.#backend = options.backend;
    } else {
      const registry = new BackendRegistry(options.config);
      this.#backend = (id) => registry.get(id);
    }
  }

  get config(): Config {
    return this.options.config;
  }

  async register(id: string, project: ProjectSpec): Promise<void> {
    this.options.config = await this.options.store.update((config) => {
      if (config.projects[id]) throw new Error(`Project already exists: ${id}`);
      config.projects[id] = { ...project, workspace: project.workspace ?? `/workspace/${id}` };
    });
  }

  async removeProject(id: string): Promise<void> {
    this.options.config = await this.options.store.update((config) => {
      delete config.projects[id];
    });
  }

  async prepare(projectId: string, options: ProjectOptions & PrepareOptions = {}): Promise<SnapshotDescriptor> {
    const project = this.#project(projectId);
    if (!project.enabled) throw new YuzhicaiError(`Project is disabled: ${projectId}`, 2, "Enable the project in config.toml.");
    const backendId = this.#backendId(project, options.backend);
    const queue = this.#queue(backendId);
    const result = await queue.add(() => new PrepareEngine({
      db: this.options.db,
      config: this.options.config,
      backend: this.#backend,
      snapshotsDir: this.options.snapshotsDir,
      jobsDir: this.options.jobsDir,
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    }).prepare(projectId, backendId, options.clean === undefined ? {} : { clean: options.clean }));
    if (!result) throw new Error("Prepare queue completed without a result");
    return result;
  }

  async prepareAll(options: PrepareOptions & { concurrency?: number } = {}): Promise<SnapshotDescriptor[]> {
    const queue = new PQueue({ concurrency: options.concurrency ?? this.options.config.defaults.concurrency });
    const tasks: Array<Promise<SnapshotDescriptor | undefined>> = [];
    for (const [projectId, project] of Object.entries(this.options.config.projects)) {
      if (!project.enabled) continue;
      const backends = project.backends.length > 0 ? project.backends : [this.#backendId(project)];
      for (const backend of backends) {
        tasks.push(queue.add(() => this.prepare(projectId, {
          backend, ...(options.clean === undefined ? {} : { clean: options.clean }),
        })));
      }
    }
    const results = await Promise.all(tasks);
    return results.filter((result): result is SnapshotDescriptor => Boolean(result));
  }

  resolve(projectId: string, options: ProjectOptions = {}): SnapshotDescriptor {
    const backendId = this.#backendId(this.#project(projectId), options.backend);
    return this.#snapshots().resolve(projectId, backendId);
  }

  listSnapshots(projectId: string, options: ProjectOptions = {}): SnapshotDescriptor[] {
    const backendId = options.backend ?? this.#backendId(this.#project(projectId));
    return this.#snapshots().list(projectId, backendId);
  }

  pin(snapshotId: string): void {
    this.#snapshots().pin(snapshotId);
  }

  unpin(snapshotId: string): void {
    this.#snapshots().unpin(snapshotId);
  }

  gc(options: GCOptions = {}): Promise<GCResult> {
    return this.#snapshots().gc(options);
  }

  async launch<TNative = unknown>(options: LaunchOptions): Promise<EnvironmentHandle<TNative>> {
    const environment = await this.#initialize(options);
    const { backend, sandbox, descriptor, jobId, managedId, lease, secretValues } = environment;
    try {
      const native = backend.native(sandbox) as TNative;
      updateJob(this.options.db, jobId, {
        status: "succeeded", currentStep: "launched", finishedAt: new Date().toISOString(), result: JSON.stringify(descriptor),
      });
      let disposed = false;
      return {
        descriptor,
        native,
        dispose: async () => {
          if (disposed) return;
          try {
            await backend.destroy(sandbox);
            updateManagedSandbox(this.options.db, managedId, { status: "destroyed" });
            disposed = true;
          } catch (error) {
            updateManagedSandbox(this.options.db, managedId, { status: "orphaned" });
            throw new ProviderError(safeErrorMessage(error, secretValues), "The sandbox may still be running; inspect it with the provider-native SDK.");
          }
        },
      };
    } catch (error) {
      throw await this.#failInitialization(environment, error);
    } finally {
      releaseLease(this.options.db, lease);
    }
  }

  async run(options: RunOptions): Promise<RunResult> {
    if (options.command.length === 0) throw new YuzhicaiError("A foreground command is required", 2, "Append -- <command> [args...], or use --detach on a supported backend.");
    const project = this.#project(options.project);
    const backend = this.#backend(this.#backendId(project, options.backend));
    if (options.pty && backend.capabilities().pty !== true) {
      throw new UnsupportedCapabilityError("The selected backend does not support PTY execution", "Run a non-interactive command or choose a backend with PTY support.");
    }
    const environment = await this.#initialize(options);
    const { descriptor, jobId, lease } = environment;
    try {
      const result = await this.#executeCommand(environment.backend, environment.sandbox, {
        argv: options.command,
        cwd: descriptor.workspace,
        ...(options.stdin ? { stdin: options.stdin } : {}),
        ...(options.stdout ? { stdout: options.stdout } : {}),
        ...(options.stderr ? { stderr: options.stderr } : {}),
        ...(options.pty ? { pty: true } : {}),
        ...(this.options.signal ? { signal: this.options.signal } : {}),
      }, jobId, lease, environment.logger);
      updateJob(this.options.db, jobId, {
        status: "succeeded", currentStep: "completed", finishedAt: new Date().toISOString(),
        result: JSON.stringify({ descriptor, exitCode: result.exitCode }),
      });
      return { descriptor, exitCode: result.exitCode };
    } catch (error) {
      const message = safeErrorMessage(error, environment.secretValues);
      updateJob(this.options.db, jobId, { status: "failed", finishedAt: new Date().toISOString(), error: message });
      if (error instanceof YuzhicaiError) throw new YuzhicaiError(message, error.exitCode, error.fix);
      throw new ProviderError(message);
    } finally {
      try {
        await environment.backend.destroy(environment.sandbox);
        updateManagedSandbox(this.options.db, environment.managedId, { status: "destroyed" });
      } catch (error) {
        updateManagedSandbox(this.options.db, environment.managedId, { status: "orphaned" });
        updateJob(this.options.db, jobId, {
          status: "failed", finishedAt: new Date().toISOString(), error: safeErrorMessage(error, environment.secretValues),
        });
        throw new ProviderError(safeErrorMessage(error, environment.secretValues), "The command finished but sandbox cleanup failed; inspect the provider resource.");
      } finally {
        releaseLease(this.options.db, lease);
      }
    }
  }

  async detach(options: LaunchOptions): Promise<SandboxDescriptor> {
    const project = this.#project(options.project);
    const backendId = this.#backendId(project, options.backend);
    const capabilities = this.#backend(backendId).capabilities();
    const supported = capabilities.detachedSandbox === true
      && capabilities.sandboxLifetimeIndependentOfClient === true
      && capabilities.sandboxReconnection === true
      && capabilities.nativeHttpEgressHeaderReplacement === true;
    if (!supported) {
      throw new UnsupportedCapabilityError(
        `Backend ${backendId} does not support detached sandboxes with external access and persistent network authentication`,
        "Use yzc run <project> -- <command> or the in-process launch API; choose a detached-capable backend only if needed.",
      );
    }
    const environment = await this.#initialize(options);
    try {
      updateJob(this.options.db, environment.jobId, {
        status: "succeeded", currentStep: "delivered", finishedAt: new Date().toISOString(),
        result: JSON.stringify(environment.descriptor),
      });
      return environment.descriptor;
    } finally {
      releaseLease(this.options.db, environment.lease);
    }
  }

  recover(): Promise<RecoveryResult> {
    return recoverResources({ db: this.options.db, backend: this.#backend });
  }

  async #initialize(options: LaunchOptions): Promise<PreparedEnvironment> {
    const project = this.#project(options.project);
    const backendId = this.#backendId(project, options.backend);
    const backend = this.#backend(backendId);
    let snapshot: SnapshotDescriptor;
    try {
      snapshot = this.#snapshots().resolve(options.project, backendId);
    } catch (error) {
      if (options.ifMissing === "fail" || !(error instanceof YuzhicaiError)) throw error;
      snapshot = await this.prepare(options.project, { backend: backendId });
    }

    const jobId = randomUUID();
    const lease = this.#lease("restore", snapshot.id, jobId);
    if (!acquireLease(this.options.db, lease)) {
      throw new YuzhicaiError(`Snapshot is actively being restored: ${snapshot.id}`, 4, "Wait for the active restore to finish or pin a different snapshot.");
    }
    const now = new Date().toISOString();
    createJob(this.options.db, {
      id: jobId, type: "run", projectId: options.project, backendId, status: "running", currentStep: "restore",
      attempt: 1, createdAt: now, startedAt: now, finishedAt: null, error: null, result: null,
    });

    let network: CompiledNetworkProfile | undefined;
    let logger: JobLogger | undefined;
    let sandbox: SandboxRef | undefined;
    let managedId: string | undefined;
    let initialized = false;
    try {
      const profileName = options.network ?? project.network ?? this.options.config.defaults.network;
      const profile = profileName ? this.options.config["network-profiles"][profileName]! : publicProfile;
      network = compileNetworkProfile(profile, this.options.env);
      logger = new JobLogger(this.options.jobsDir, jobId, network.secretValues);
      sandbox = await backend.restore({ ref: snapshot.snapshotRef }, { network, sessionLabel: `yzc-run-${jobId}` });
      managedId = randomUUID();
      registerManagedSandbox(this.options.db, {
        id: managedId, backendId, providerSandboxRef: sandbox.id, jobId, status: "preparing",
        createdAt: new Date().toISOString(), expiresAt: null,
        metadata: JSON.stringify({ snapshotId: snapshot.id, snapshotRef: snapshot.snapshotRef }),
      });
      await this.#executeRun(backend, sandbox, { argv: fetchCommand(), cwd: project.workspace! }, jobId, lease, logger);
      await this.#executeRun(backend, sandbox, {
        argv: options.ref ? checkoutCommand(options.ref) : resetCommand(project), cwd: project.workspace!,
      }, jobId, lease, logger);
      for (const argv of miseCommands(project)) {
        await this.#executeRun(backend, sandbox, { argv, cwd: project.workspace! }, jobId, lease, logger);
      }
      const commitResult = await this.#executeRun(backend, sandbox, {
        argv: ["git", "rev-parse", "HEAD"], cwd: project.workspace!,
      }, jobId, lease, logger);
      const descriptor: SandboxDescriptor = {
        project: options.project, backend: backendId, driver: this.options.config.backends[backendId]!.driver,
        sandboxId: sandbox.id, snapshotRef: snapshot.snapshotRef, workspace: project.workspace!,
        commit: commitResult.stdout.trim(), expiresAt: null,
      };
      updateManagedSandbox(this.options.db, managedId, { status: "delivered" });
      initialized = true;
      return {
        backend, sandbox, descriptor, jobId, managedId, lease, logger, secretValues: network.secretValues,
      };
    } catch (error) {
      const message = safeErrorMessage(error, network?.secretValues ?? []);
      if (sandbox) await backend.destroy(sandbox).catch(() => undefined);
      if (managedId) updateManagedSandbox(this.options.db, managedId, { status: "destroyed" });
      updateJob(this.options.db, jobId, { status: "failed", finishedAt: new Date().toISOString(), error: message });
      if (error instanceof YuzhicaiError) throw new YuzhicaiError(message, error.exitCode, error.fix);
      throw new ProviderError(message);
    } finally {
      if (!initialized) releaseLease(this.options.db, lease);
    }
  }

  async #failInitialization(environment: PreparedEnvironment, error: unknown): Promise<YuzhicaiError> {
    const message = safeErrorMessage(error, environment.secretValues);
    await environment.backend.destroy(environment.sandbox).catch(() => undefined);
    updateManagedSandbox(this.options.db, environment.managedId, { status: "destroyed" });
    updateJob(this.options.db, environment.jobId, {
      status: "failed", finishedAt: new Date().toISOString(), error: message,
    });
    if (error instanceof YuzhicaiError) return new YuzhicaiError(message, error.exitCode, error.fix);
    return new ProviderError(message);
  }

  #project(id: string): ProjectSpec {
    const project = this.options.config.projects[id];
    if (!project) throw new YuzhicaiError(`Unknown project: ${id}`, 2, "Add the project with yzc add or define it in config.toml.");
    return project;
  }

  #backendId(project: ProjectSpec, requested?: string): string {
    const backend = requested ?? project.backends[0] ?? this.options.config.defaults.backend;
    if (!backend) throw new YuzhicaiError("No backend selected", 2, "Set defaults.backend or pass --backend.");
    if (requested && project.backends.length > 0 && !project.backends.includes(requested)) {
      throw new YuzhicaiError(`Project is not bound to backend: ${requested}`, 2, "Choose a backend listed in the project configuration.");
    }
    if (!this.options.config.backends[backend]) throw new YuzhicaiError(`Unknown backend: ${backend}`, 2);
    return backend;
  }

  #queue(backendId: string): PQueue {
    const existing = this.#queues.get(backendId);
    if (existing) return existing;
    const queue = new PQueue({ concurrency: this.options.config.backends[backendId]!.concurrency });
    this.#queues.set(backendId, queue);
    return queue;
  }

  #snapshots(): SnapshotService {
    return new SnapshotService({
      db: this.options.db,
      config: this.options.config,
      backend: this.#backend,
      snapshotsDir: this.options.snapshotsDir,
    });
  }

  #lease(resourceType: string, resourceRef: string, owner: string): LeaseInput {
    return {
      resourceType, resourceRef, owner, createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    };
  }

  async #executeRun(backend: Backend, sandbox: SandboxRef, command: Command, jobId: string, lease: LeaseInput, logger: JobLogger) {
    const result = await this.#executeCommand(backend, sandbox, command, jobId, lease, logger);
    if (result.exitCode !== 0) {
      const step = command.argv.join(" ");
      const detail = (result.stderr || result.stdout).trim();
      throw new ProviderError(`${step} failed with exit code ${result.exitCode}${detail ? `: ${detail}` : ""}`);
    }
    return result;
  }

  async #executeCommand(backend: Backend, sandbox: SandboxRef, command: Command, jobId: string, lease: LeaseInput, logger: JobLogger) {
    if (this.options.signal?.aborted) throw new YuzhicaiError("Run cancelled", 130, "Retry when ready.");
    const step = command.argv.join(" ");
    updateJob(this.options.db, jobId, { currentStep: step });
    renewLease(this.options.db, { ...lease, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() });
    await logger.step(step);
    const result = await backend.exec(sandbox, {
      ...command,
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    });
    await logger.result(result);
    return result;
  }
}
