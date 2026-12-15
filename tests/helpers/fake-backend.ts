import type {
  Backend,
  BackendCapabilities,
  Command,
  ExecResult,
  SandboxOptions,
  SandboxRef,
  SavedSnapshot,
  SnapshotRef,
} from "../../src/backends/types.js";
import type { ResolvedNetworkProfile } from "../../src/network/profiles.js";

export class FakeBackend implements Backend {
  readonly operations: string[] = [];
  readonly commands: Command[] = [];
  readonly destroyed: string[] = [];
  readonly deletedSnapshots: string[] = [];
  readonly snapshotNames: Array<string | undefined> = [];
  /** Each network applied to a live sandbox, in order. */
  readonly appliedNetworks: ResolvedNetworkProfile[] = [];
  execHandler: (command: Command) => ExecResult | Promise<ExecResult> = (command) => ({
    exitCode: 0,
    stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : "",
    stderr: "",
  });
  #nextId = 1;

  capabilities(): BackendCapabilities {
    return {
      nativeSnapshot: true,
      snapshotExpiration: false,
      concurrentSnapshotRestoration: true,
      snapshotDeletion: true,
      nativeHttpEgressHeaderReplacement: true,
      hostNetworkPolicy: true,
      pathNetworkPolicy: true,
      sandboxReconnection: true,
      sandboxLifetimeIndependentOfClient: true,
      detachedSandbox: true,
      pty: true,
      snapshotExternalAccess: true,
    };
  }

  async create(_template: string, _options: SandboxOptions): Promise<SandboxRef> {
    this.operations.push("create");
    return { id: `vm-${this.#nextId++}` };
  }

  async restore(snapshot: SnapshotRef, _options: SandboxOptions): Promise<SandboxRef> {
    this.operations.push(`restore:${snapshot.ref}`);
    return { id: `vm-${this.#nextId++}` };
  }

  async connect(sandbox: SandboxRef): Promise<SandboxRef> {
    this.operations.push(`connect:${sandbox.id}`);
    return { id: sandbox.id };
  }

  async applyNetwork(_sandbox: SandboxRef, network: ResolvedNetworkProfile): Promise<void> {
    this.operations.push("apply-network");
    this.appliedNetworks.push(network);
  }

  async exec(_sandbox: SandboxRef, command: Command): Promise<ExecResult> {
    this.commands.push(command);
    const result = await this.execHandler(command);
    if (command.stdout && result.stdout) command.stdout.write(result.stdout);
    if (command.stderr && result.stderr) command.stderr.write(result.stderr);
    return result;
  }

  async snapshot(sandbox: SandboxRef, id: string, name?: string): Promise<SavedSnapshot> {
    this.operations.push(`snapshot:${sandbox.id}`);
    this.snapshotNames.push(name);
    return { ref: `fake-snapshot:${id}` };
  }

  async destroy(sandbox: SandboxRef): Promise<void> {
    this.operations.push(`destroy:${sandbox.id}`);
    this.destroyed.push(sandbox.id);
  }

  async deleteSnapshot(snapshot: SnapshotRef): Promise<void> {
    this.deletedSnapshots.push(snapshot.ref);
  }
}
