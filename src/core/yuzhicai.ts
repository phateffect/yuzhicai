import { randomUUID } from "node:crypto";
import PQueue from "p-queue";
import type { BuiltTemplate } from "../backends/e2b/template.js";
import type { Backend, Command, SandboxRef } from "../backends/types.js";
import { BackendRegistry } from "../backends/registry.js";
import {
  aliyunTemplateAlias, aliyunTemplateSpec, backendTemplateRef, phaseNetworkProfile, serverRole,
  type BackendSpec, type Config, type ProjectSpec,
} from "../config/schema.js";
import type { ConfigStore } from "../config/store.js";
import type { AppDatabase } from "../db/database.js";
import { createJob, updateJob } from "../db/jobs.js";
import { acquireLease, createLease, hasActiveLease, keepLeaseAlive, releaseLease, renewLease, type LeaseInput } from "../db/leases.js";
import { acquireSnapshotRestore } from "../db/snapshots.js";
import { getManagedSandbox, listManagedSandboxes, registerManagedSandbox, updateManagedSandbox } from "../db/sandboxes.js";
import { JobLogger } from "../jobs/logger.js";
import { networkSecretValues, resolveNetworkProfile } from "../network/profiles.js";
import { buildImage, imageBuildPlan, type ImageBuildOptions, type ImageBuildPlan, type ImageBuildResult } from "../images/base.js";
import { resolveSecret, safeErrorMessage, type SecretEnvironment } from "../network/secrets.js";
import { PrepareEngine, type PrepareOptions } from "../prepare/engine.js";
import { workspaceCommands } from "../prepare/commands.js";
import { phaseEnvironment, shellInitialization } from "../prepare/environment.js";
import { SnapshotService, type GCOptions, type GCResult } from "../snapshots/service.js";
import { refArgument } from "../server/delivery.js";
import { BuilderClient } from "../server/client.js";
import type { SandboxDescriptor, SnapshotDescriptor } from "./descriptors.js";
import { ProviderError, UnsupportedCapabilityError, YuzhicaiError } from "./errors.js";
import { recoverResources, type RecoveryResult } from "./recovery.js";

export interface YuzhicaiOptions {
  db: AppDatabase;
  config: Config;
  store: ConfigStore;
  backend?: (id: string) => Backend;
  jobsDir: string;
  env?: SecretEnvironment;
  signal?: AbortSignal;
  imageBuilder?: (plan: ImageBuildPlan, options: ImageBuildOptions) => Promise<ImageBuildResult>;
}

export interface LaunchOptions {
  project: string;
  ref?: string;
  /** Create or member mode: check out this branch at its remote state in the delivered sandbox. */
  branch?: string;
  /** Create or member mode: create this sandbox-local branch from `branch` (or the project branch). */
  newBranch?: string;
  network?: string;
  ifMissing?: "prepare" | "fail";
}

type LaunchMode = "run" | "detach" | "create";

export interface BuildOptions {
  /** Build only the image declared in [backend.image]. */
  image?: boolean;
  /** Build only the templates declared in [backend.template]. */
  template?: boolean;
  /** `false` skips the registry push regardless of `image.push`. */
  push?: boolean;
}

export interface BuildResult {
  image?: ImageBuildResult;
  templates?: BuiltTemplate[];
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
  releaseRestore: () => void;
  logger: JobLogger;
  secretValues: string[];
  /** The environment of the delivered sandbox: the runtime phase. */
  env: Record<string, string>;
}

export class Yuzhicai {
  readonly #backendFactory: (id: string) => Backend;
  readonly #queues = new Map<string, PQueue>();

  constructor(private readonly options: YuzhicaiOptions) {
    // One registry keeps provider handles attached across calls, and reads the configuration that updates replace.
    const registry = new BackendRegistry(() => this.options.config, options.db, options.env);
    this.#backendFactory = options.backend ?? ((id) => registry.get(id));
  }

  get config(): Config {
    return this.options.config;
  }

  async register(id: string, project: ProjectSpec): Promise<void> {
    this.options.config = await this.options.store.update((config) => {
      if (config.projects[id]) throw new YuzhicaiError(`Project already exists: ${id}`, 2, `Remove it with yzc rm ${id} first.`);
      config.projects[id] = { ...project, workspace: project.workspace ?? `/workspace/${id}` };
    });
  }

  async removeProject(id: string): Promise<void> {
    this.options.config = await this.options.store.update((config) => {
      delete config.projects[id];
    });
  }

  /**
   * Build the declared image and push it to its registry, then build every declared template spec
   * from it. An explicit template build always creates a new provider version.
   */
  async build(options: BuildOptions = {}, stderr: NodeJS.WritableStream = process.stderr): Promise<BuildResult> {
    this.#assertSnapshotOwner();
    const spec = this.#backendSpec();
    const backend = this.#backend();
    const image = spec.image;
    const template = typeof spec.template === "object" ? aliyunTemplateSpec(spec) : undefined;
    if (options.image && !image) throw new YuzhicaiError("Declare [backend.image] before building an image", 2);
    if (options.template && !template) throw new YuzhicaiError("Declare [backend.template] before building templates", 2);
    if (!options.image && !options.template && !image && !template) {
      throw new YuzhicaiError("Nothing to build", 2, "Declare [backend.image] or [backend.template].");
    }
    const push = image !== undefined && image.push && options.push !== false;
    // A template build in the same invocation must see the image it uses in the registry.
    const buildsImage = image !== undefined && !options.template;
    const buildsTemplates = template !== undefined && !options.image;
    if (buildsImage && buildsTemplates && !push) {
      throw new YuzhicaiError(
        "image.push is disabled, so a template build would use an image the provider cannot pull",
        2,
        "Enable push, or build the image alone with --image and the templates separately with --template.",
      );
    }

    const result: BuildResult = {};
    // The provider pulls the image with these credentials. Resolve them before the long image build.
    if (buildsTemplates && spec.imageRegistry?.auth) {
      const reference = spec.imageRegistry.auth.password;
      try {
        resolveSecret(reference, this.options.env);
      } catch {
        throw new YuzhicaiError(
          `Missing registry credential for the template builder: ${reference}`,
          2,
          "Set the environment variable explicitly or load it with node --env-file.",
        );
      }
    }
    if (image && buildsImage) {
      const buildOptions: ImageBuildOptions = {
        stderr,
        push,
        ...(this.options.signal ? { signal: this.options.signal } : {}),
      };
      result.image = this.options.imageBuilder
        ? await this.options.imageBuilder(imageBuildPlan(spec), buildOptions)
        : await buildImage(imageBuildPlan(spec), buildOptions);
    }
    if (template && buildsTemplates) {
      if (!backend.buildTemplate) throw new UnsupportedCapabilityError("This backend does not build templates.");
      const templates: BuiltTemplate[] = [];
      for (const size of template.specs ?? [aliyunTemplateAlias(template)]) {
        templates.push(await backend.buildTemplate(this.options.signal, size));
      }
      result.templates = templates;
    }
    return result;
  }

  async prepare(projectId: string, options: PrepareOptions = {}): Promise<SnapshotDescriptor> {
    this.#assertSnapshotOwner();
    const project = this.#project(projectId);
    if (!project.enabled) throw new YuzhicaiError(`Project is disabled: ${projectId}`, 2, "Enable the project in runtime.toml.");
    const queue = this.#queue(this.#backendSpec());
    const result = await queue.add(() => new PrepareEngine({
      db: this.options.db,
      config: this.options.config,
      backend: this.#backendFactory,
      jobsDir: this.options.jobsDir,
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    }).prepare(projectId, options));
    if (!result) throw new Error("Prepare queue completed without a result");
    return result;
  }

  async prepareAll(options: PrepareOptions & { concurrency?: number } = {}): Promise<SnapshotDescriptor[]> {
    this.#assertSnapshotOwner();
    const queue = new PQueue({ concurrency: options.concurrency ?? this.options.config.defaults.concurrency });
    const tasks: Array<Promise<SnapshotDescriptor | undefined>> = [];
    for (const [projectId, project] of Object.entries(this.options.config.projects)) {
      if (!project.enabled) continue;
      tasks.push(queue.add(() => this.prepare(projectId, { ...(options.clean === undefined ? {} : { clean: options.clean }) })));
    }
    const results = await Promise.all(tasks);
    return results.filter((result): result is SnapshotDescriptor => Boolean(result));
  }

  /** Standalone: the local head. Member: the builder's head metadata over HTTP. */
  async resolve(projectId: string): Promise<SnapshotDescriptor> {
    this.#project(projectId);
    const spec = this.#backendSpec();
    if (serverRole(this.options.config) === "member") {
      const client = this.#memberClient(spec);
      const info = await client.info(projectId);
      if (!info?.head) {
        throw new YuzhicaiError(`No ready snapshot for ${projectId}`, 4, "Wait for the builder's scheduled build.");
      }
      const { head } = info;
      return {
        id: head.snapshotId, project: projectId, backend: spec.provider, driver: "e2b",
        snapshotRef: head.snapshotRef, commit: head.commit, workspace: info.workspace,
        preparedAt: head.builtAt, expiresAt: head.expiresAt,
      };
    }
    return this.#snapshots().resolve(projectId);
  }

  #memberClient(spec: BackendSpec): BuilderClient {
    const server = this.options.config.server!;
    return new BuilderClient({
      url: server.url!,
      tokenReference: server.token,
      ...(this.options.env ? { env: this.options.env } : {}),
      timeoutMs: spec.timeoutMs,
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    });
  }

  listSnapshots(projectId: string): SnapshotDescriptor[] {
    this.#project(projectId);
    this.#backendSpec();
    return this.#snapshots().list(projectId);
  }

  pin(snapshotId: string): void {
    this.#snapshots().pin(snapshotId);
  }

  unpin(snapshotId: string): void {
    this.#snapshots().unpin(snapshotId);
  }

  async gc(options: GCOptions = {}): Promise<GCResult> {
    return this.#snapshots().gc(options);
  }

  async run(options: RunOptions): Promise<RunResult> {
    if (options.command.length === 0) throw new YuzhicaiError("A foreground command is required", 2, "Append -- <command> [args...], or use --detach on a supported backend.");
    this.#project(options.project);
    const backend = this.#backend();
    if (options.pty && backend.capabilities().pty !== true) {
      throw new UnsupportedCapabilityError("The selected backend does not support PTY execution", "Pass --no-pty to run without a pseudo-terminal.");
    }
    const environment = await this.#initialize(options);
    const { descriptor, jobId, lease } = environment;
    try {
      const result = await this.#executeCommand(environment.backend, environment.sandbox, {
        argv: ["mise", "exec", "--", ...options.command],
        cwd: descriptor.workspace,
        env: environment.env,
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
        environment.releaseRestore();
      }
    }
  }

  create(options: Omit<LaunchOptions, "ref">): Promise<SandboxDescriptor> {
    if (options.branch !== undefined) refArgument(options.branch, "branch");
    if (options.newBranch !== undefined) refArgument(options.newBranch, "newBranch");
    return this.#deliver(options, "create");
  }

  detach(options: LaunchOptions): Promise<SandboxDescriptor> {
    return this.#deliver(options, "detach");
  }

  async #deliver(options: LaunchOptions, mode: "create" | "detach"): Promise<SandboxDescriptor> {
    this.#project(options.project);
    const provider = this.#backendSpec().provider;
    const capabilities = this.#backend().capabilities();
    const supported = capabilities.detachedSandbox === true
      && capabilities.sandboxLifetimeIndependentOfClient === true
      && capabilities.sandboxReconnection === true
      && capabilities.nativeHttpEgressHeaderReplacement === true;
    if (!supported) {
      throw new UnsupportedCapabilityError(
        `Backend ${provider} does not support detached sandboxes with external access and persistent network authentication`,
        "Use yzc run <project> --no-pty -- <command> for foreground execution.",
      );
    }
    const environment = await this.#initialize(options, mode);
    try {
      environment.backend.release?.(environment.sandbox);
      return environment.descriptor;
    } finally {
      environment.releaseRestore();
    }
  }

  #ownedSandboxes() {
    const spec = this.#backendSpec();
    return listManagedSandboxes(this.options.db, { status: "delivered" }).flatMap(row => {
      if (row.backendId !== spec.provider) return [];
      let metadata;
      try {
        metadata = JSON.parse(row.metadata);
      } catch {
        return [];
      }
      const descriptor: SandboxDescriptor | undefined = metadata?.detached;
      if (!descriptor || descriptor.sandboxId !== row.providerSandboxRef ||
          metadata.region !== spec.region || metadata.teamId !== spec.teamId) return [];
      return [{ id: row.id, descriptor }];
    });
  }

  sandboxes(): SandboxDescriptor[] {
    return this.#ownedSandboxes().map(entry => entry.descriptor);
  }

  async destroy(sandboxId: string): Promise<void> {
    const db = this.options.db;
    const lease = createLease("destroy", sandboxId, randomUUID());
    if (!acquireLease(db, lease)) throw new YuzhicaiError("Sandbox destruction already in progress", 4);
    const stop = keepLeaseAlive(db, lease);
    try {
      const entry = this.#ownedSandboxes().find(item => item.descriptor.sandboxId === sandboxId);
      if (!entry) throw new YuzhicaiError("Unknown detached sandbox", 2, "Choose an ID from yzc sandboxes.");
      await this.#backend().destroy({ id: sandboxId });
      updateManagedSandbox(db, entry.id, { status: "destroyed" });
    } finally {
      stop();
      releaseLease(db, lease);
    }
  }

  recover(): Promise<RecoveryResult> {
    return recoverResources({
      db: this.options.db, backendId: this.options.config.backend?.provider, backend: this.#backendFactory,
    });
  }

  /** Plain create keeps the warm commit. Runs and branch requests refresh the workspace. */
  async #initialize(options: LaunchOptions, mode: LaunchMode = "run"): Promise<PreparedEnvironment> {
    if (serverRole(this.options.config) === "member") return this.#initializeMember(options, mode);
    if (mode !== "create" && (options.branch !== undefined || options.newBranch !== undefined)) {
      throw new YuzhicaiError("--branch and --new-branch require member mode", 2, "Use --ref for standalone runs.");
    }
    return this.#initializeStandalone(options, mode);
  }

  /**
   * Member mode: the builder delivers a prepared, credential-free sandbox over HTTP; this host
   * connects to it with the member's own team key and applies only the member's runtime phase.
   * No snapshot-phase credentials are needed and the local database stores no snapshots.
   */
  async #initializeMember(options: LaunchOptions, mode: LaunchMode): Promise<PreparedEnvironment> {
    const project = this.#project(options.project);
    const spec = this.#backendSpec();
    const backend = this.#backend();
    if (!project.enabled) throw new YuzhicaiError(`Project is disabled: ${options.project}`, 2, "Enable the project in runtime.toml.");
    if (options.ref) {
      throw new UnsupportedCapabilityError(
        "Member mode delivers branch heads; --ref is unavailable",
        "Use --branch for a branch the builder fetches, or a standalone configuration for arbitrary refs.",
      );
    }
    if (backend.capabilities().sandboxReconnection !== true) {
      throw new UnsupportedCapabilityError(
        "Member mode needs verified sandbox reconnection (connect to a builder-delivered sandbox)",
        "Run the team-mode prerequisite contracts; the capability fails closed until then.",
      );
    }
    const client = this.#memberClient(spec);

    const runtimeProfile = phaseNetworkProfile(this.options.config, options.project, "runtime", options.network);
    const runtimeNetwork = resolveNetworkProfile(runtimeProfile, this.options.env);
    const runtimeEnv = phaseEnvironment(this.options.config, options.project, "runtime", runtimeNetwork);
    const secretValues = networkSecretValues(runtimeNetwork);

    const jobId = randomUUID();
    const lease = createLease("member-run", jobId, jobId);
    if (!acquireLease(this.options.db, lease)) throw new Error("Member run lease unavailable");
    const stopHeartbeat = keepLeaseAlive(this.options.db, lease);
    const releaseRestore = () => {
      stopHeartbeat();
      releaseLease(this.options.db, lease);
    };
    let sandbox: SandboxRef | undefined;
    let managedId: string | undefined;
    let jobCreated = false;
    let initialized = false;
    try {
      createJob(this.options.db, {
        id: jobId, type: "run", projectId: options.project, backendId: spec.provider, status: "running", currentStep: "request sandbox",
        attempt: 1, createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), finishedAt: null, error: null, result: null,
      });
      jobCreated = true;
      const logger = new JobLogger(this.options.jobsDir, jobId, secretValues);
      await logger.step("request sandbox");
      const delivery = await client.deliver(options.project, {
        ...(mode === "create" && !options.branch && !options.newBranch ? { prepared: true } : {}),
        ...(options.branch !== undefined ? { branch: options.branch } : {}),
        ...(options.newBranch !== undefined ? { newBranch: options.newBranch } : {}),
      });

      sandbox = { id: delivery.sandboxId };
      managedId = registerManagedSandbox(this.options.db, {
        id: randomUUID(), backendId: spec.provider, providerSandboxRef: sandbox.id, jobId, status: "preparing",
        createdAt: new Date().toISOString(), expiresAt: null,
        metadata: JSON.stringify({ snapshotRef: delivery.snapshotRef, serverJobId: delivery.jobId }),
      }).id;

      await this.#recordStep("connect", jobId, lease, logger);
      sandbox = await backend.connect(sandbox);
      const environment = await this.#finishRun({
        mode,
        backend, sandbox, jobId, managedId, lease, releaseRestore, logger, secretValues, env: runtimeEnv,
        projectId: options.project, backendId: spec.provider, project: { ...project, workspace: delivery.workspace },
        snapshotRef: delivery.snapshotRef, runtimeNetwork,
      });
      initialized = true;
      return environment;
    } catch (error) {
      return await this.#failRun(error, { backend, sandbox, managedId, jobId, jobCreated, secretValues });
    } finally {
      if (!initialized) releaseRestore();
    }
  }

  async #initializeStandalone(options: LaunchOptions, mode: LaunchMode): Promise<PreparedEnvironment> {
    const project = this.#project(options.project);
    const spec = this.#backendSpec();
    const backend = this.#backend();
    if (!project.enabled) throw new YuzhicaiError(`Project is disabled: ${options.project}`, 2, "Enable the project in runtime.toml.");
    // Both phases are validated before any provider call or secret resolution.
    const snapshotPolicy = phaseNetworkProfile(this.options.config, options.project, "snapshot");
    const runtimePolicy = phaseNetworkProfile(this.options.config, options.project, "runtime", options.network);
    const prepared = mode === "create" && !options.branch && !options.newBranch;
    const snapshotNetwork = resolveNetworkProfile(prepared ? { ...snapshotPolicy, authorization: [] } : snapshotPolicy, this.options.env);
    const snapshotEnv = phaseEnvironment(this.options.config, options.project, "snapshot", snapshotNetwork);
    const runtimeNetwork = resolveNetworkProfile(runtimePolicy, this.options.env);
    const runtimeEnv = phaseEnvironment(this.options.config, options.project, "runtime", runtimeNetwork);
    const secretValues = [...networkSecretValues(snapshotNetwork), ...networkSecretValues(runtimeNetwork)];
    let snapshot: SnapshotDescriptor;
    try {
      snapshot = this.#snapshots().resolve(options.project);
    } catch (error) {
      if (options.ifMissing === "fail" || !(error instanceof YuzhicaiError)) throw error;
      snapshot = await this.prepare(options.project);
    }

    const jobId = randomUUID();
    const lease = createLease("restore", snapshot.id, jobId);
    if (!acquireSnapshotRestore(this.options.db, lease)) {
      throw new YuzhicaiError(`Snapshot is unavailable for restore: ${snapshot.id}`, 4, "Retry after any concurrent restore or deletion finishes.");
    }
    const stopHeartbeat = keepLeaseAlive(this.options.db, lease);
    const releaseRestore = () => {
      stopHeartbeat();
      releaseLease(this.options.db, lease);
    };

    let sandbox: SandboxRef | undefined;
    let managedId: string | undefined;
    let initialized = false;
    let jobCreated = false;
    try {
      const now = new Date().toISOString();
      createJob(this.options.db, {
        id: jobId, type: "run", projectId: options.project, backendId: spec.provider, status: "running", currentStep: "restore",
        attempt: 1, createdAt: now, startedAt: now, finishedAt: null, error: null, result: null,
      });
      jobCreated = true;
      const logger = new JobLogger(this.options.jobsDir, jobId, secretValues);
      sandbox = await backend.restore({ ref: snapshot.snapshotRef }, {
        network: snapshotNetwork, env: prepared ? runtimeEnv : snapshotEnv, sessionLabel: `yzc-run-${jobId}`,
        ...(this.options.signal ? { signal: this.options.signal } : {}),
      });
      managedId = registerManagedSandbox(this.options.db, {
        id: randomUUID(), backendId: spec.provider, providerSandboxRef: sandbox.id, jobId, status: "preparing",
        createdAt: new Date().toISOString(), expiresAt: null,
        metadata: JSON.stringify({ snapshotId: snapshot.id, snapshotRef: snapshot.snapshotRef }),
      }).id;
      if (!prepared) {
        const source = mode === "create"
          ? { delivery: true as const, branch: options.branch, newBranch: options.newBranch, base: options.branch ?? project.branch }
          : { refresh: true as const, ...(options.ref ? { ref: options.ref } : {}) };
        for (const command of workspaceCommands(project, source, networkSecretValues(snapshotNetwork).length > 0)) {
          await this.#executeRun(backend, sandbox, { ...command, env: snapshotEnv }, jobId, lease, logger);
        }
      }
      const environment = await this.#finishRun({
        mode,
        backend, sandbox, jobId, managedId, lease, releaseRestore, logger, secretValues, env: runtimeEnv,
        projectId: options.project, backendId: spec.provider, project,
        snapshotRef: snapshot.snapshotRef, runtimeNetwork,
      });
      initialized = true;
      return environment;
    } catch (error) {
      return await this.#failRun(error, { backend, sandbox, managedId, jobId, jobCreated, secretValues });
    } finally {
      if (!initialized) releaseRestore();
    }
  }

  async #finishRun(input: Omit<PreparedEnvironment, "descriptor"> & {
    mode: LaunchMode;
    projectId: string;
    backendId: BackendSpec["provider"];
    project: ProjectSpec;
    snapshotRef: string;
    runtimeNetwork: ReturnType<typeof resolveNetworkProfile>;
  }): Promise<PreparedEnvironment> {
    const { mode, projectId, backendId, project, snapshotRef, runtimeNetwork, ...environment } = input;
    const { backend, sandbox, jobId, managedId, lease, logger, env: runtimeEnv } = environment;
    await this.#recordStep("apply runtime authorizations", jobId, lease, logger);
    await backend.applyNetwork(sandbox, runtimeNetwork, this.options.signal);
    await this.#executeRun(backend, sandbox, shellInitialization(project, runtimeEnv), jobId, lease, logger);
    const commitResult = await this.#executeRun(backend, sandbox, {
      argv: ["git", "rev-parse", "HEAD"], cwd: project.workspace!, env: runtimeEnv,
    }, jobId, lease, logger);
    if (mode !== "run" && !commitResult.stdout.trim()) throw new ProviderError("Missing Git commit");
    const descriptor: SandboxDescriptor = {
      project: projectId, backend: backendId, driver: "e2b",
      sandboxId: sandbox.id, snapshotRef, workspace: project.workspace!,
      commit: commitResult.stdout.trim(), expiresAt: null,
    };
    this.options.db.$client.transaction((id: string) => {
      if (!hasActiveLease(this.options.db, lease)) throw new Error("Restore lease lost before delivery");
      const db = this.options.db;
      if (mode === "run") {
        updateManagedSandbox(db, id, { status: "delivered" });
        return;
      }
      const { region, teamId } = this.#backendSpec();
      const metadata = JSON.parse(getManagedSandbox(db, id)!.metadata);
      updateManagedSandbox(db, id, {
        status: "delivered", metadata: JSON.stringify({ ...metadata, region, teamId, detached: descriptor }),
      });
      updateJob(db, jobId, {
        status: "succeeded", currentStep: "delivered", finishedAt: new Date().toISOString(),
        result: JSON.stringify(descriptor),
      });
    }).immediate(managedId);
    return { ...environment, descriptor };
  }

  async #failRun(error: unknown, context: {
    backend: Backend;
    sandbox: SandboxRef | undefined;
    managedId: string | undefined;
    jobId: string;
    jobCreated: boolean;
    secretValues: string[];
  }): Promise<never> {
    const { backend, sandbox, managedId, jobId, jobCreated, secretValues } = context;
    let message = safeErrorMessage(error, secretValues);
    let status: "destroyed" | "orphaned" = "destroyed";
    if (sandbox) {
      try {
        await backend.destroy(sandbox);
      } catch (cleanupError) {
        status = "orphaned";
        message += `\nSandbox ${sandbox.id} cleanup failed: ${safeErrorMessage(cleanupError, secretValues)}`;
      }
    }
    if (managedId) updateManagedSandbox(this.options.db, managedId, { status });
    if (jobCreated) updateJob(this.options.db, jobId, { status: "failed", finishedAt: new Date().toISOString(), error: message });
    if (error instanceof YuzhicaiError) throw new YuzhicaiError(message, error.exitCode, error.fix);
    throw new ProviderError(message);
  }

  #project(id: string): ProjectSpec {
    const project = this.options.config.projects[id];
    if (!project) throw new YuzhicaiError(`Unknown project: ${id}`, 2, "Add the project with yzc add or define it in runtime.toml.");
    return project;
  }

  #backendSpec(): BackendSpec {
    const spec = this.options.config.backend;
    if (!spec) throw new YuzhicaiError("No [backend] is configured", 2, "Declare [backend] in config.toml.");
    return spec;
  }

  #backend(): Backend {
    const spec = this.#backendSpec();
    return this.#backendFactory(spec.provider);
  }

  #queue(spec: BackendSpec): PQueue {
    const existing = this.#queues.get(spec.provider);
    if (existing) return existing;
    const queue = new PQueue({ concurrency: spec.concurrency });
    this.#queues.set(spec.provider, queue);
    return queue;
  }

  #assertSnapshotOwner(): void {
    if (serverRole(this.options.config) === "member") {
      throw new YuzhicaiError(
        "This configuration is a member: snapshots are built by the builder server",
        2,
        "Use yzc run to deliver sandboxes, or a standalone configuration to build locally.",
      );
    }
  }

  #snapshots(): SnapshotService {
    this.#assertSnapshotOwner();
    return new SnapshotService({
      db: this.options.db,
      config: this.options.config,
      backend: this.#backendFactory,
    });
  }

  async #recordStep(step: string, jobId: string, lease: LeaseInput, logger: JobLogger): Promise<void> {
    if (this.options.signal?.aborted) throw new YuzhicaiError("Run cancelled", 130, "Retry when ready.");
    updateJob(this.options.db, jobId, { currentStep: step });
    if (!renewLease(this.options.db, lease)) throw new Error("Restore lease lost");
    await logger.step(step);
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
    await this.#recordStep(command.label ?? command.argv.join(" "), jobId, lease, logger);
    const result = await backend.exec(sandbox, {
      ...command,
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    });
    await logger.result(result);
    return result;
  }
}
