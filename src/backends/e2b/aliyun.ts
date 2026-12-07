import { Writable } from "node:stream";
import { CommandExitError, NotFoundError, Sandbox, type CommandStartOpts, type SandboxOpts } from "e2b";
import type { AliyunBackendSpec } from "../../config/schema.js";
import { ProviderError, UnsupportedCapabilityError } from "../../core/errors.js";
import { redact, resolveSecret, safeErrorMessage, type SecretEnvironment } from "../../network/secrets.js";
import type { Backend, BackendCapabilities, BackendDoctorCheck, Command, ExecResult, SandboxOptions, SandboxRef, SavedSnapshot, SnapshotRef } from "../types.js";

type Connection = { domain: string; apiUrl: string; apiKey: string };

interface AliyunSdk {
  create(template: string, options: SandboxOpts): Promise<Sandbox>;
  kill(id: string, connection: Connection): Promise<boolean>;
  deleteSnapshot(id: string, connection: Connection): Promise<boolean>;
}

const defaultSdk: AliyunSdk = {
  create: (template, options) => Sandbox.create(template, options),
  kill: (id, options) => Sandbox.kill(id, options),
  deleteSnapshot: (id, options) => Sandbox.deleteSnapshot(id, options),
};

const snapshotLifetimeMs = 7 * 24 * 60 * 60_000;

export class AliyunE2BDriver implements Backend {
  readonly #sandboxes = new Map<string, Sandbox>();

  constructor(
    private readonly config: AliyunBackendSpec,
    private readonly env: SecretEnvironment = process.env,
    private readonly sdk: AliyunSdk = defaultSdk,
  ) {}

  capabilities(): BackendCapabilities {
    return {
      nativeSnapshot: true,
      snapshotExpiration: true,
      concurrentSnapshotRestoration: null,
      snapshotDeletion: true,
      nativeHttpEgressHeaderReplacement: false,
      hostNetworkPolicy: false,
      pathNetworkPolicy: false,
      sandboxReconnection: null,
      sandboxLifetimeIndependentOfClient: null,
      detachedSandbox: false,
      pty: false,
      snapshotExternalAccess: null,
      snapshotTerminatesSource: false,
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

  async create(template: string, options: SandboxOptions): Promise<SandboxRef> {
    const profile = options.network;
    if (profile.allowed !== undefined || profile.denied.length || profile.allowedInternal?.length
      || Object.keys(profile.headers).length || Object.keys(profile.paths).length) {
      throw new UnsupportedCapabilityError("Aliyun E2B currently requires a public network profile without rules.");
    }

    return this.#call(async (connection) => {
      const sandbox = await this.sdk.create(template, {
        ...connection,
        timeoutMs: this.config.timeoutMs,
        allowInternetAccess: true,
        network: { allowPublicTraffic: false },
        ...(options.sessionLabel ? { metadata: { yuzhicaiSession: options.sessionLabel } } : {}),
      });
      this.#sandboxes.set(sandbox.sandboxId, sandbox);
      return { id: sandbox.sandboxId };
    });
  }

  restore(snapshot: SnapshotRef, options: SandboxOptions): Promise<SandboxRef> {
    return this.create(snapshot.ref, options);
  }

  async exec(ref: SandboxRef, command: Command): Promise<ExecResult> {
    if (command.pty) throw new UnsupportedCapabilityError("PTY is unavailable on the Aliyun E2B backend.");
    if (!command.argv.length || command.argv.some((arg) => arg.includes("\0"))) throw new Error("Invalid command arguments");
    const argv = command.argv.map((arg) => "'" + arg.replaceAll("'", "'\"'\"'") + "'");
    const shell = `exec env -- ${argv.join(" ")}`;
    return this.#call(async ({ apiKey }) => {
      const options: CommandStartOpts = {
        timeoutMs: 0,
        ...(command.cwd ? { cwd: command.cwd } : {}),
        ...(command.signal ? { signal: command.signal } : {}),
        ...(command.stdout ? { onStdout: (chunk) => { command.stdout!.write(redact(chunk, [apiKey])); } } : {}),
        ...(command.stderr ? { onStderr: (chunk) => { command.stderr!.write(redact(chunk, [apiKey])); } } : {}),
      };
      const output = ({ exitCode, stdout, stderr }: ExecResult): ExecResult => ({
        exitCode, stdout: redact(stdout, [apiKey]), stderr: redact(stderr, [apiKey]),
      });
      const commands = this.#sandbox(ref).commands;
      try {
        if (!command.stdin) return output(await commands.run(shell, { ...options, background: false }));
        const handle = await commands.run(shell, { ...options, stdin: true, background: true });
        const input = new Writable({
          write(chunk, _encoding, done) { void handle.sendStdin(chunk as Buffer).then(() => done(), done); },
          final(done) { void handle.closeStdin().then(() => done(), done); },
        });
        let rejectInput: (error: Error) => void;
        const inputFailure = new Promise<never>((_resolve, reject) => { rejectInput = reject; });
        input.on("error", (error) => { rejectInput(error); });
        const source = command.stdin;
        const sourceError = (error: Error) => input.destroy(error);
        source.on("error", sourceError);
        source.pipe(input);
        try {
          return output(await Promise.race([handle.wait(), inputFailure]));
        } finally {
          source.unpipe(input);
          source.removeListener("error", sourceError);
          input.destroy();
        }
      } catch (error) {
        if (error instanceof CommandExitError && error.exitCode !== undefined) {
          return output({ exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr });
        }
        throw error;
      }
    });
  }

  async snapshot(ref: SandboxRef, id: string): Promise<SavedSnapshot> {
    const expiresAt = new Date(Date.now() + snapshotLifetimeMs).toISOString();
    return this.#call(async () => {
      const snapshot = await this.#sandbox(ref).createSnapshot({ name: `yzc-${id}`, requestTimeoutMs: 120_000 });
      if (!snapshot.snapshotId) throw new Error("Aliyun E2B did not return a snapshot ID");
      return { ref: snapshot.snapshotId, expiresAt };
    });
  }

  async destroy(ref: SandboxRef): Promise<void> {
    await this.#call(async (connection) => { await this.sdk.kill(ref.id, connection); }, true);
    this.#sandboxes.delete(ref.id);
  }

  async deleteSnapshot(snapshot: SnapshotRef): Promise<void> {
    await this.#call(async (connection) => { await this.sdk.deleteSnapshot(snapshot.ref, connection); }, true);
  }

  #sandbox(ref: SandboxRef): Sandbox {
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
    return { domain, apiUrl, apiKey: resolveSecret(this.config.apiKey, this.env) };
  }

  async #call<T>(operation: (connection: Connection) => Promise<T>): Promise<T>;
  async #call(operation: (connection: Connection) => Promise<void>, ignoreMissing: true): Promise<void>;
  async #call<T>(operation: (connection: Connection) => Promise<T>, ignoreMissing?: true) {
    const connection = this.#connection();
    try {
      return await operation(connection);
    } catch (error) {
      if (ignoreMissing && error instanceof NotFoundError) return;
      throw new ProviderError(safeErrorMessage(error, [connection.apiKey]));
    }
  }
}
