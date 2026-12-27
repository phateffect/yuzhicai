import PQueue from "p-queue";
import type { BuiltTemplate } from "../backends/e2b/template.js";
import { supportsDetachedSandbox, type Backend } from "../backends/types.js";
import { BackendRegistry } from "../backends/registry.js";
import {
  aliyunTemplateAlias, aliyunTemplateSpec, phaseNetworkProfile, serverRole,
  type BackendSpec, type Config, type ProjectSpec,
} from "../config/schema.js";
import type { ConfigStore } from "../config/store.js";
import type { AppDatabase } from "../db/database.js";
import { listManagedSandboxes, updateManagedSandbox } from "../db/sandboxes.js";
import { withDestroyLease } from "../jobs/cleanup.js";
import { runSandboxJob, type SandboxSource } from "../jobs/sandbox.js";
import { buildImage, imageBuildPlan, type ImageBuildOptions, type ImageBuildPlan, type ImageBuildResult } from "../images/base.js";
import { resolveSecret, type SecretEnvironment } from "../network/secrets.js";
import { PrepareEngine, type PrepareOptions } from "../prepare/engine.js";
import { planRestore, resolvePhase, shellInitialization } from "../prepare/environment.js";
import { SnapshotService, type GCOptions, type GCResult } from "../snapshots/service.js";
import { deliverySelection } from "../server/protocol.js";
import { BuilderClient } from "../server/client.js";
import type { SandboxDescriptor, SnapshotDescriptor } from "./descriptors.js";
import { UnsupportedCapabilityError, YuzhicaiError } from "./errors.js";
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

export class Yuzhicai {
  readonly #backendFactory: (id: string) => Backend;
  #prepareQueue?: PQueue;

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
      const builder = this.options.imageBuilder ?? buildImage;
      result.image = await builder(imageBuildPlan(spec), buildOptions);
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
    const queue = this.#prepareQueue ??= new PQueue({ concurrency: this.#backendSpec().concurrency });
    return queue.add(() => new PrepareEngine({
      db: this.options.db,
      config: this.options.config,
      backend: this.#backendFactory,
      jobsDir: this.options.jobsDir,
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    }).prepare(projectId, options));
  }

  async prepareAll(options: PrepareOptions & { concurrency?: number } = {}): Promise<SnapshotDescriptor[]> {
    this.#assertSnapshotOwner();
    const { concurrency = this.config.defaults.concurrency, ...prepareOptions } = options;
    const queue = new PQueue({ concurrency });
    const tasks = Object.entries(this.config.projects)
      .filter(([, project]) => project.enabled)
      .map(([id]) => () => this.prepare(id, prepareOptions));
    // addAll rejects on the first failure. The CLI closes the database when we return.
    return queue.addAll(tasks).finally(() => queue.onIdle());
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

  run(options: RunOptions): Promise<RunResult> {
    return this.#launch("run", options);
  }

  create(options: Omit<LaunchOptions, "ref">): Promise<SandboxDescriptor> {
    return this.#launch("create", options);
  }

  detach(options: LaunchOptions): Promise<SandboxDescriptor> {
    return this.#launch("detach", options);
  }

  #launch(mode: "run", options: RunOptions): Promise<RunResult>;
  #launch(mode: "create" | "detach", options: LaunchOptions): Promise<SandboxDescriptor>;
  async #launch(...[mode, options]: ["run", RunOptions] | ["create" | "detach", LaunchOptions]) {
    const { config, db, env, jobsDir, signal } = this.options;
    const { project: projectId, branch, newBranch } = options;
    const project = this.#project(projectId);
    if (!project.enabled) throw new YuzhicaiError(`Project is disabled: ${projectId}`, 2, "Enable the project in runtime.toml.");
    const spec = this.#backendSpec();
    const backend = this.#backendFactory(spec.provider);
    const capabilities = backend.capabilities();
    const member = serverRole(config) === "member";
    const hasBranch = branch !== undefined || newBranch !== undefined;
    if (!member && mode !== "create" && hasBranch) {
      throw new YuzhicaiError("--branch and --new-branch require member mode", 2, "Use --ref for standalone runs.");
    }
    const selection = deliverySelection({ branch, newBranch, prepared: mode === "create" && !hasBranch ? true : undefined });
    if (mode === "run") {
      if (!options.command.length) throw new YuzhicaiError("A foreground command is required", 2, "Append -- <command> [args...], or use --detach on a supported backend.");
      if (options.pty && !capabilities.pty) {
        throw new UnsupportedCapabilityError("The selected backend does not support PTY execution", "Pass --no-pty to run without a pseudo-terminal.");
      }
    } else if (!supportsDetachedSandbox(capabilities)) {
      throw new UnsupportedCapabilityError(
        `Backend ${spec.provider} does not support detached sandboxes with external access and persistent network authentication`,
        "Use yzc run <project> --no-pty -- <command> for foreground execution.",
      );
    }
    if (member && options.ref) {
      throw new UnsupportedCapabilityError("Member mode delivers branch heads; --ref is unavailable",
        "Use --branch for a branch the builder fetches, or a standalone configuration for arbitrary refs.");
    }
    if (member && !capabilities.sandboxReconnection) {
      throw new UnsupportedCapabilityError("Member mode needs verified sandbox reconnection (connect to a builder-delivered sandbox)",
        "Run the team-mode prerequisite contracts; the capability fails closed until then.");
    }

    // Validate both local policies before resolving secrets or preparing a missing snapshot.
    const snapshotPolicy = member ? undefined : phaseNetworkProfile(config, projectId, "snapshot");
    const runtimePolicy = phaseNetworkProfile(config, projectId, "runtime", options.network);
    const runtime = resolvePhase(config, project, "runtime", runtimePolicy, env);
    const secrets = [...runtime.secrets];
    let source: SandboxSource;
    if (snapshotPolicy) {
      const plan = planRestore(config, project, snapshotPolicy,
        selection.prepared ? "prepared" : mode === "create"
          ? { delivery: true, ...selection }
          : { refresh: true, ...(options.ref ? { ref: options.ref } : {}) }, env);
      secrets.push(...plan.secrets);
      const snapshot = await this.#localSnapshot(options);
      source = {
        snapshotId: snapshot.id, snapshotRef: snapshot.snapshotRef, workspace: project.workspace!,
        restore: { network: plan.network, env: selection.prepared ? runtime.env : plan.env },
        refresh: plan.refresh,
      };
    } else {
      const client = this.#memberClient(spec);
      source = { request: () => client.deliver(projectId, selection) };
    }

    return runSandboxJob({
      db, backend, spec, projectId, jobsDir, signal, secrets, source,
      mode: mode === "run" ? "foreground" : "detached",
    }, async ({ execution, sandbox, markReady, workspace, snapshotRef }) => {
      await execution.step("apply runtime authorizations");
      await backend.applyNetwork(sandbox, runtime.network, signal);
      await execution.checked(sandbox, shellInitialization({ ...project, workspace }, runtime.env));
      const commit = await execution.commit(sandbox, workspace, runtime.env);
      const descriptor: SandboxDescriptor = {
        project: projectId, backend: spec.provider, driver: "e2b",
        sandboxId: sandbox.id, snapshotRef, workspace, commit, expiresAt: null,
      };
      if (mode !== "run") return descriptor;

      // A foreground sandbox never transfers ownership and stays eligible for crash recovery.
      markReady();
      const { exitCode } = await execution.exec(sandbox, {
        label: "run user command", argv: ["mise", "exec", "--", ...options.command],
        cwd: workspace, env: runtime.env,
        ...(options.stdin ? { stdin: options.stdin } : {}),
        ...(options.stdout ? { stdout: options.stdout } : {}),
        ...(options.stderr ? { stderr: options.stderr } : {}),
        ...(options.pty ? { pty: true } : {}),
      });
      return { descriptor, exitCode };
    });
  }

  async #localSnapshot(options: LaunchOptions): Promise<SnapshotDescriptor> {
    try {
      return this.#snapshots().resolve(options.project);
    } catch (error) {
      if (options.ifMissing === "fail" || !(error instanceof YuzhicaiError)) throw error;
      return this.prepare(options.project);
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
    const acquired = await withDestroyLease(db, sandboxId, async () => {
      const entry = this.#ownedSandboxes().find(item => item.descriptor.sandboxId === sandboxId);
      if (!entry) throw new YuzhicaiError("Unknown detached sandbox", 2, "Choose an ID from yzc sandboxes.");
      await this.#backend().destroy({ id: sandboxId });
      updateManagedSandbox(db, entry.id, { status: "destroyed" });
    });
    if (!acquired) throw new YuzhicaiError("Sandbox destruction already in progress", 4);
  }

  recover(): Promise<RecoveryResult> {
    return recoverResources({
      db: this.options.db, backendId: this.options.config.backend?.provider, backend: this.#backendFactory,
    });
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
}
