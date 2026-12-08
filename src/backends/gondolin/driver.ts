import { dirname, resolve } from "node:path";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { accessSync, constants } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  VM,
  VmCheckpoint,
  ensureImageSelector,
  findSession,
  type ExecOptions,
  type ExecResult as GondolinExecResult,
  type VMOptions,
  type VmCheckpointData,
} from "@earendil-works/gondolin";
import type { GondolinBackendSpec } from "../../config/schema.js";
import { compileNetworkProfile } from "./network.js";
import { UnsupportedCapabilityError } from "../../core/errors.js";
import type {
  Backend,
  BackendCapabilities,
  BackendDoctorCheck,
  Command,
  ExecResult,
  SandboxOptions,
  SandboxRef,
  SnapshotRef,
} from "../types.js";

export interface SnapshotInfo {
  ref: string;
  createdAt: string;
  guestAssetBuildId: string;
  createdWithVmm?: string;
  compatibleVmm?: string[];
}

export interface ExecProcessLike extends PromiseLike<Pick<GondolinExecResult, "exitCode" | "stdout" | "stderr">> {
  attach?(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream, stderr?: NodeJS.WriteStream): void;
}

export interface VmLike {
  id: string;
  start(): Promise<void>;
  close(): Promise<void>;
  exec(command: string[], options?: ExecOptions): ExecProcessLike;
  checkpoint(path: string): Promise<{ path: string }>;
}

export interface CheckpointLike {
  delete(): void;
  toJSON(): VmCheckpointData;
  resume(options?: VMOptions): Promise<VmLike>;
}

export interface GondolinSdk {
  create(options: VMOptions): Promise<VmLike>;
  load(path: string): CheckpointLike;
  findSession(id: string): Promise<{ alive: boolean } | null>;
}

const defaultSdk: GondolinSdk = {
  create: (options) => VM.create(options),
  load: (path) => VmCheckpoint.load(path),
  findSession: (id) => findSession(id),
};

export class GondolinDriver implements Backend {
  readonly #sandboxes = new Map<string, VmLike>();

  constructor(
    private readonly config: GondolinBackendSpec,
    private readonly snapshotsDir: string,
    private readonly sdk: GondolinSdk = defaultSdk,
  ) {}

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
      sandboxLifetimeIndependentOfClient: false,
      detachedSandbox: false,
      pty: true,
      snapshotExternalAccess: true,
      snapshotTerminatesSource: true,
    };
  }

  async doctor(): Promise<BackendDoctorCheck[]> {
    const checks: BackendDoctorCheck[] = [];
    if (this.config.vmm === "krun") {
      try {
        accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
        checks.push({ name: "gondolin.krun", status: "pass", message: "/dev/kvm is read/write accessible" });
      } catch {
        checks.push({ name: "gondolin.krun", status: "fail", message: "krun requires read/write /dev/kvm" });
      }
    } else {
      const binary = process.arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
      const available = spawnSync(binary, ["--version"], { stdio: "ignore" }).status === 0;
      checks.push({
        name: "gondolin.qemu",
        status: available ? "pass" : "fail",
        message: available ? `${binary} is available` : `${binary} is not installed or not executable`,
      });
    }
    try {
      await ensureImageSelector(this.config.template);
      checks.push({ name: "gondolin.template", status: "pass", message: `Template is available: ${this.config.template}` });
    } catch (error) {
      checks.push({ name: "gondolin.template", status: "fail", message: error instanceof Error ? error.message : String(error) });
    }
    return checks;
  }

  async create(template: string, options: SandboxOptions): Promise<SandboxRef> {
    const vm = await this.sdk.create(this.#vmOptions(options, template));
    return this.#start(vm);
  }

  async restore(snapshot: SnapshotRef, options: SandboxOptions): Promise<SandboxRef> {
    const checkpoint = this.sdk.load(snapshot.ref);
    const vm = await checkpoint.resume(this.#vmOptions(options));
    return this.#start(vm);
  }

  async exec(sandbox: SandboxRef, command: Command): Promise<ExecResult> {
    const vm = this.#sandboxes.get(sandbox.id);
    if (!vm) {
      throw new UnsupportedCapabilityError(`Sandbox ${sandbox.id} is not attached to this process`);
    }
    const execOptions: ExecOptions = {
      ...(command.cwd ? { cwd: command.cwd } : {}),
      ...(command.env ? { env: command.env } : {}),
      ...(command.signal ? { signal: command.signal } : {}),
      ...(command.stdin ? { stdin: command.pty ? true : command.stdin as import("node:stream").Readable } : {}),
      ...(command.stdout ? { stdout: command.stdout } : {}),
      ...(command.stderr ? { stderr: command.stderr } : {}),
      ...(command.pty ? { pty: true } : {}),
    };
    const execution = vm.exec(["/usr/bin/env", ...command.argv], execOptions);
    if (command.pty) {
      if (!command.stdin || !command.stdout || !execution.attach) {
        throw new UnsupportedCapabilityError("This Gondolin execution cannot attach an interactive terminal");
      }
      execution.attach(
        command.stdin as NodeJS.ReadStream,
        command.stdout as NodeJS.WriteStream,
        (command.stderr ?? command.stdout) as NodeJS.WriteStream,
      );
    }
    const result = await execution;
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }

  native(sandbox: SandboxRef): VmLike {
    const vm = this.#sandboxes.get(sandbox.id);
    if (!vm) throw new UnsupportedCapabilityError(`Sandbox ${sandbox.id} is not attached to this process`);
    return vm;
  }

  pendingSnapshotRef(id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid snapshot ID");
    return resolve(this.snapshotsDir, `${id}.qcow2`);
  }

  async snapshot(sandbox: SandboxRef, id: string): Promise<SnapshotRef> {
    const destination = this.pendingSnapshotRef(id);
    const vm = this.#sandboxes.get(sandbox.id);
    if (!vm) throw new UnsupportedCapabilityError(`Sandbox ${sandbox.id} is not attached to this process`);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const checkpoint = await vm.checkpoint(destination);
    this.#sandboxes.delete(sandbox.id);
    return { ref: checkpoint.path };
  }

  async destroy(sandbox: SandboxRef): Promise<void> {
    const vm = this.#sandboxes.get(sandbox.id);
    if (vm) {
      this.#sandboxes.delete(sandbox.id);
      await vm.close();
      return;
    }
    const session = await this.sdk.findSession(sandbox.id);
    if (session?.alive) {
      throw new UnsupportedCapabilityError(`Sandbox ${sandbox.id} is alive but not attached to this process`);
    }
  }

  async deleteSnapshot(snapshot: SnapshotRef): Promise<void> {
    const ref = resolve(snapshot.ref);
    if (dirname(ref) === resolve(this.snapshotsDir) && ref.endsWith(".qcow2")) {
      // Interrupted checkpoints may lack the trailer required by the SDK loader.
      await rm(ref, { force: true });
      return;
    }
    try {
      this.sdk.load(snapshot.ref).delete();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async listOrphanSnapshots(trackedRefs: ReadonlySet<string>, olderThan: number): Promise<string[]> {
    const tracked = new Set([...trackedRefs].map((ref) => resolve(ref)));
    const entries = await readdir(this.snapshotsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const orphans: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".qcow2")) continue;
      const ref = resolve(this.snapshotsDir, entry.name);
      if (tracked.has(ref)) continue;
      const info = await stat(ref).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (info && info.mtimeMs <= olderThan) orphans.push(ref);
    }
    return orphans;
  }

  async describeSnapshot(snapshot: SnapshotRef): Promise<SnapshotInfo> {
    const data = this.sdk.load(snapshot.ref).toJSON();
    return {
      ref: snapshot.ref,
      createdAt: data.createdAt,
      guestAssetBuildId: data.guestAssetBuildId,
      ...(data.createdWithVmm ? { createdWithVmm: data.createdWithVmm } : {}),
      ...(data.compatibleVmm ? { compatibleVmm: data.compatibleVmm } : {}),
    };
  }

  async #start(vm: VmLike): Promise<SandboxRef> {
    try {
      await vm.start();
      this.#sandboxes.set(vm.id, vm);
      return { id: vm.id };
    } catch (error) {
      await vm.close().catch(() => undefined);
      throw error;
    }
  }

  #vmOptions(options: SandboxOptions, template?: string): VMOptions {
    const network = compileNetworkProfile(options.network);
    const result: VMOptions = {
      memory: this.config.memory,
      cpus: this.config.cpus,
      tmpfs: {},
      env: { ...options.env, ...network.env },
      httpHooks: network.httpHooks,
      sessionLabel: options.sessionLabel ?? "yuzhicai",
      debugLog: null,
      sandbox: {
        vmm: this.config.vmm,
        ...(template ? { imagePath: template } : {}),
      },
    };
    if (this.config.rootfsSize) result.rootfs = { size: this.config.rootfsSize };
    if (this.config.startTimeoutMs) result.startTimeoutMs = this.config.startTimeoutMs;
    return result;
  }
}
