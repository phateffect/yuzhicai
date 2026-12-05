import type {
  Backend,
  BackendCapabilities,
  Command,
  ExecResult,
  SandboxOptions,
  SandboxRef,
  SnapshotInfo,
  SnapshotRef,
} from "../../src/backends/types.js";

export class FakeBackend implements Backend {
  readonly operations: string[] = [];
  readonly commands: Command[] = [];
  readonly destroyed: string[] = [];
  readonly deletedSnapshots: string[] = [];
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
      snapshotTerminatesSource: true,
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

  async exec(_sandbox: SandboxRef, command: Command): Promise<ExecResult> {
    this.commands.push(command);
    const result = await this.execHandler(command);
    if (command.stdout && result.stdout) command.stdout.write(result.stdout);
    if (command.stderr && result.stderr) command.stderr.write(result.stderr);
    return result;
  }

  native(sandbox: SandboxRef): unknown {
    return { id: sandbox.id };
  }

  async snapshot(sandbox: SandboxRef, destination: string): Promise<SnapshotRef> {
    this.operations.push(`snapshot:${sandbox.id}`);
    return { ref: destination };
  }

  async destroy(sandbox: SandboxRef): Promise<void> {
    this.operations.push(`destroy:${sandbox.id}`);
    this.destroyed.push(sandbox.id);
  }

  async deleteSnapshot(snapshot: SnapshotRef): Promise<void> {
    this.deletedSnapshots.push(snapshot.ref);
  }

  async describeSnapshot(snapshot: SnapshotRef): Promise<SnapshotInfo> {
    return {
      ref: snapshot.ref,
      createdAt: "2026-12-04T03:00:00.000Z",
      guestAssetBuildId: "fake-image",
      compatibleVmm: ["krun", "qemu"],
    };
  }
}
