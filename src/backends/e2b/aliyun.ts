import { Writable } from "node:stream";
import { CommandExitError, NotFoundError, Sandbox, type CommandStartOpts, type SandboxNetworkUpdate, type SandboxOpts } from "e2b";
import type { BuiltTemplate } from "./template.js";
import type { AliyunBackendSpec, AliyunTemplateSpec } from "../../config/schema.js";
import { ProviderError, UnsupportedCapabilityError } from "../../core/errors.js";
import { networkSecretValues } from "../../network/profiles.js";
import { redact, resolveSecret, safeErrorMessage, streamRedactor, type SecretEnvironment } from "../../network/secrets.js";
import type { ResolvedNetworkProfile } from "../../network/profiles.js";
import type { Backend, BackendCapabilities, BackendDoctorCheck, Command, ExecResult, SandboxOptions, SandboxRef, SavedSnapshot, SnapshotRef } from "../types.js";

type NetworkOptions = Pick<SandboxOpts, "allowInternetAccess" | "network">;

interface AttachedSandbox {
  sandbox: Sandbox;
  secretValues: string[];
  /** The sandbox network without credential rules, restored before a snapshot is taken. */
  clearedNetwork?: SandboxNetworkUpdate;
}

/** The provider network state of a sandbox: host selectors plus the credential rules. */
function networkUpdate(
  network: NetworkOptions,
  templateInternetAccess: boolean,
  rules: NonNullable<NetworkOptions["network"]>["rules"] = network.network?.rules ?? {},
): SandboxNetworkUpdate & { rules: NonNullable<SandboxNetworkUpdate["rules"]> } {
  return {
    allowInternetAccess: network.allowInternetAccess ?? templateInternetAccess,
    ...(network.network?.allowOut !== undefined ? { allowOut: network.network.allowOut } : {}),
    ...(network.network?.denyOut !== undefined ? { denyOut: network.network.denyOut } : {}),
    rules,
  };
}

type Connection = { domain: string; apiUrl: string; apiKey: string };

interface AliyunSdk {
  connect(id: string, options: Connection & { timeoutMs: number }): Promise<Sandbox>;
  create(template: string, options: SandboxOpts): Promise<Sandbox>;
  kill(id: string, connection: Connection): Promise<boolean>;
  deleteSnapshot(id: string, connection: Connection): Promise<boolean>;
}

const defaultSdk: AliyunSdk = {
  connect: (id, options) => Sandbox.connect(id, options),
  create: (template, options) => Sandbox.create(template, options),
  kill: (id, options) => Sandbox.kill(id, options),
  deleteSnapshot: (id, options) => Sandbox.deleteSnapshot(id, options),
};

/** Provider snapshots expire after one week; scheduled builds must stay inside this window. */
export const snapshotLifetimeMs = 7 * 24 * 60 * 60_000;

/** Templates that yuzhicai builds and versions itself, instead of consuming an existing Template ID. */
export interface ManagedTemplates {
  template: AliyunTemplateSpec;
  ensure(signal?: AbortSignal, size?: string, options?: { rebuild?: boolean }): Promise<BuiltTemplate>;
}

export class AliyunE2BDriver implements Backend {
  readonly #sandboxes = new Map<string, AttachedSandbox>();

  constructor(
    private readonly config: AliyunBackendSpec,
    private readonly env: SecretEnvironment = process.env,
    private readonly sdk: AliyunSdk = defaultSdk,
    private readonly managed?: ManagedTemplates,
  ) {}

  capabilities(): BackendCapabilities {
    return {
      nativeSnapshot: true,
      snapshotExpiration: true,
      concurrentSnapshotRestoration: null,
      snapshotDeletion: true,
      nativeHttpEgressHeaderReplacement: this.env.E2B_DOMAIN?.trim().endsWith(".sandbox.aliyuncs.com") === true,
      hostNetworkPolicy: this.managed?.template.vpcId !== undefined,
      pathNetworkPolicy: false,
      sandboxReconnection: null,
      sandboxLifetimeIndependentOfClient: null,
      detachedSandbox: false,
      pty: false,
      snapshotExternalAccess: null,
    };
  }

  async doctor(): Promise<BackendDoctorCheck[]> {
    const connection = this.#connection();
    return [{
      name: "aliyun.e2b",
      status: "warn",
      message: `Endpoint configured for ${connection.domain}. Verify that the template has git and mise and that Snapshot is enabled for the Team.`,
    }];
  }

  buildTemplate(signal?: AbortSignal, size?: string): Promise<BuiltTemplate> {
    return this.#managed().ensure(signal, size, { rebuild: true });
  }

  #managed(): ManagedTemplates {
    if (!this.managed) throw new UnsupportedCapabilityError("Declare [backend.template] to build Aliyun templates.");
    return this.managed;
  }

  async create(template: string, options: SandboxOptions): Promise<SandboxRef> {
    const network = this.#networkOptions(options);
    this.#connection();
    const built = this.managed ? await this.managed.ensure(options.signal) : undefined;
    const ref = await this.#start(built?.templateId ?? template, options, network);
    return built ? { ...ref, templateRef: built.templateId } : ref;
  }

  restore(snapshot: SnapshotRef, options: SandboxOptions): Promise<SandboxRef> {
    // Snapshot restores cannot override Aliyun's startup env. Exec supplies the current project env.
    const { env: _env, ...restoreOptions } = options;
    return this.#start(snapshot.ref, restoreOptions, this.#networkOptions(restoreOptions));
  }

  async connect(sandbox: SandboxRef): Promise<SandboxRef> {
    return this.#call(async (connection) => {
      const attached = await this.sdk.connect(sandbox.id, { ...connection, timeoutMs: this.config.timeoutMs });
      this.#sandboxes.set(attached.sandboxId, { sandbox: attached, secretValues: [] });
      return { id: attached.sandboxId };
    });
  }

  async #start(template: string, options: SandboxOptions, network: NetworkOptions): Promise<SandboxRef> {
    const secretValues = networkSecretValues(options.network);
    return this.#call(async (connection) => {
      const sandbox = await this.sdk.create(template, {
        ...connection,
        ...network,
        timeoutMs: this.config.timeoutMs,
        ...(options.env ? { envs: options.env } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.sessionLabel ? { metadata: { yuzhicaiSession: options.sessionLabel } } : {}),
      });
      const clearedNetwork = networkUpdate(network, this.managed?.template.internetAccess ?? true, {});
      this.#sandboxes.set(sandbox.sandboxId, {
        sandbox,
        secretValues,
        ...(network.network?.rules ? { clearedNetwork } : {}),
      });
      return { id: sandbox.sandboxId };
    }, undefined, secretValues);
  }

  #networkOptions(options: Pick<SandboxOptions, "network">): NetworkOptions {
    const profile = options.network;
    if (Object.keys(profile.paths).length) {
      throw new UnsupportedCapabilityError("Aliyun E2B cannot apply path rules in this network profile.");
    }
    const hosts = Object.entries(profile.headers).filter(([, headers]) => Object.keys(headers).length > 0);
    if (hosts.length && !this.capabilities().nativeHttpEgressHeaderReplacement) {
      throw new UnsupportedCapabilityError("Aliyun Header injection requires an Agent Sandbox endpoint.");
    }
    const rulePort = this.config.headerInjection === "host" ? "" : ":443";
    const ingressAndTransforms: NetworkOptions["network"] = {
      allowPublicTraffic: false,
      ...(hosts.length ? { rules: Object.fromEntries(hosts.map(([host, headers]) => [
        host + rulePort, [{ transform: { headers } }],
      ])) } : {}),
    };
    if (this.managed?.template.vpcId !== undefined) {
      const allowed = profile.allowed;
      if (!allowed) {
        // The template governs the platform's public route. SDK-level default-deny also blocks VPC access.
        return {
          network: {
            ...ingressAndTransforms,
            ...(profile.denied.length ? { denyOut: profile.denied } : {}),
          },
        };
      }
      const allowOut = [...new Set(allowed)].filter((host) => !profile.denied.includes(host));
      return { allowInternetAccess: false, network: { ...ingressAndTransforms, allowOut } };
    }
    if (profile.allowed !== undefined || profile.denied.length) {
      throw new UnsupportedCapabilityError("Aliyun E2B without a managed VPC template cannot apply host allow or deny lists on this template.");
    }
    return { allowInternetAccess: this.managed?.template.internetAccess ?? true, network: ingressAndTransforms };
  }

  async exec(ref: SandboxRef, command: Command): Promise<ExecResult> {
    if (command.pty) throw new UnsupportedCapabilityError("PTY is unavailable on the Aliyun E2B backend.");
    if (!command.argv.length || command.argv.some((arg) => arg.includes("\0"))) throw new Error("Invalid command arguments");
    const argv = command.argv.map((arg) => "'" + arg.replaceAll("'", "'\"'\"'") + "'");
    const shell = `exec env -- ${argv.join(" ")}`;
    const { sandbox, secretValues } = this.#sandbox(ref);
    return this.#call(async ({ apiKey }) => {
      const sensitive = [apiKey, ...secretValues];
      const stdout = command.stdout && streamRedactor(sensitive, (text) => { command.stdout!.write(text); });
      const stderr = command.stderr && streamRedactor(sensitive, (text) => { command.stderr!.write(text); });
      const options: CommandStartOpts = {
        timeoutMs: 0,
        ...(command.user ? { user: command.user } : {}),
        ...(command.cwd ? { cwd: command.cwd } : {}),
        ...(command.env ? { envs: command.env } : {}),
        ...(command.signal ? { signal: command.signal } : {}),
        ...(stdout ? { onStdout: stdout.push } : {}),
        ...(stderr ? { onStderr: stderr.push } : {}),
      };
      const output = ({ exitCode, stdout, stderr }: ExecResult): ExecResult => ({
        exitCode, stdout: redact(stdout, sensitive), stderr: redact(stderr, sensitive),
      });
      const commands = sandbox.commands;
      try {
        if (!command.stdin) return output(await commands.run(shell, { ...options, background: false }));
        const handle = await commands.run(shell, { ...options, stdin: true, background: true });
        const input = new Writable({
          write(chunk, _encoding, done) { void handle.sendStdin(chunk as Buffer).then(() => done(), done); },
          final(done) { void handle.closeStdin().then(() => done(), done); },
        });
        let rejectInput: (error: Error) => void;
        const inputFailure = new Promise<never>((_resolve, reject) => { rejectInput = reject; });
        let stopped = false;
        const stop = (error: Error) => {
          if (stopped) return;
          stopped = true;
          void handle.kill().catch(() => false);
          rejectInput(error);
        };
        input.on("error", stop);
        const source = command.stdin;
        const sourceError = (error: Error) => input.destroy(error);
        source.on("error", sourceError);
        const abort = () => stop(command.signal!.reason);
        command.signal?.addEventListener("abort", abort, { once: true });
        if (command.signal?.aborted) abort();
        else source.pipe(input);
        try {
          return output(await Promise.race([handle.wait(), inputFailure]));
        } finally {
          command.signal?.removeEventListener("abort", abort);
          source.unpipe(input);
          source.removeListener("error", sourceError);
          input.destroy();
        }
      } catch (error) {
        if (error instanceof CommandExitError && error.exitCode !== undefined) {
          return output({ exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr });
        }
        throw error;
      } finally {
        stdout?.flush();
        stderr?.flush();
      }
    }, undefined, secretValues);
  }

  /**
   * Replace the egress configuration of a live sandbox. The provider documents an atomic
   * replacement; clearing first keeps that guarantee even if it ever merged rule sets instead.
   */
  async applyNetwork(ref: SandboxRef, network: ResolvedNetworkProfile, signal?: AbortSignal): Promise<void> {
    const attachment = this.#sandbox(ref);
    const update = networkUpdate(this.#networkOptions({ network }), this.managed?.template.internetAccess ?? true);
    const credentials = Object.keys(update.rules).length > 0;
    const secretValues = networkSecretValues(network);
    const options = signal ? { signal } : {};
    await this.#call(async () => {
      await attachment.sandbox.updateNetwork({ ...update, rules: {} }, options);
      if (credentials) await attachment.sandbox.updateNetwork(update, options);
    }, undefined, [...attachment.secretValues, ...secretValues]);
    attachment.secretValues = [...new Set([...attachment.secretValues, ...secretValues])];
    if (credentials) attachment.clearedNetwork = { ...update, rules: {} };
    else delete attachment.clearedNetwork;
  }

  async snapshot(ref: SandboxRef, id: string, name?: string): Promise<SavedSnapshot> {
    const attachment = this.#sandbox(ref);
    return this.#call(async () => {
      if (attachment.clearedNetwork) {
        await attachment.sandbox.updateNetwork(attachment.clearedNetwork);
        delete attachment.clearedNetwork;
      }
      const expiresAt = new Date(Date.now() + snapshotLifetimeMs).toISOString();
      const snapshot = await attachment.sandbox.createSnapshot({ name: name ?? `yzc-${id}`, requestTimeoutMs: 120_000 });
      if (!snapshot.snapshotId) throw new Error("Aliyun E2B did not return a snapshot ID");
      return { ref: snapshot.snapshotId, expiresAt };
    }, undefined, attachment.secretValues);
  }

  release(ref: SandboxRef): void {
    this.#sandboxes.delete(ref.id);
  }

  async destroy(ref: SandboxRef): Promise<void> {
    await this.#call(async (connection) => { await this.sdk.kill(ref.id, connection); }, true, this.#sandboxes.get(ref.id)?.secretValues);
    this.#sandboxes.delete(ref.id);
  }

  async deleteSnapshot(snapshot: SnapshotRef): Promise<void> {
    await this.#call(async (connection) => { await this.sdk.deleteSnapshot(snapshot.ref, connection); }, true);
  }

  #sandbox(ref: SandboxRef): AttachedSandbox {
    const sandbox = this.#sandboxes.get(ref.id);
    if (!sandbox) throw new Error(`Aliyun sandbox is not attached: ${ref.id}`);
    return sandbox;
  }

  #connection() {
    const domain = this.env.E2B_DOMAIN?.trim();
    const apiUrl = this.env.E2B_API_URL?.trim().replace(/\/$/, "");
    if (!domain || !/^[a-z0-9-]+\.(?:sandbox|e2b\.fc)\.aliyuncs\.com$/.test(domain)
      || apiUrl !== `https://api.${domain}`) {
      throw new Error("Configure a matching Aliyun E2B endpoint pair using E2B_API_URL and E2B_DOMAIN.");
    }
    const { region } = this.config;
    if (domain !== `${region}.sandbox.aliyuncs.com` && domain !== `${region}-vpc.sandbox.aliyuncs.com`) {
      throw new Error(`Use the Agent Sandbox E2B endpoint matching region ${region}.`);
    }
    return { domain, apiUrl, apiKey: resolveSecret(this.config.apiKey, this.env) };
  }

  async #call<T>(operation: (connection: Connection) => Promise<T>, ignoreMissing?: undefined, secrets?: readonly string[]): Promise<T>;
  async #call(operation: (connection: Connection) => Promise<void>, ignoreMissing: true, secrets?: readonly string[]): Promise<void>;
  async #call<T>(operation: (connection: Connection) => Promise<T>, ignoreMissing?: true, secrets: readonly string[] = []) {
    const connection = this.#connection();
    try {
      return await operation(connection);
    } catch (error) {
      if (ignoreMissing && error instanceof NotFoundError) return;
      throw new ProviderError(safeErrorMessage(error, [connection.apiKey, ...secrets]));
    }
  }
}
