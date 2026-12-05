import type { CompiledNetworkProfile } from "./gondolin/network.js";

export interface BackendCapabilities {
  nativeSnapshot: boolean;
  snapshotExpiration: boolean | null;
  concurrentSnapshotRestoration: boolean | null;
  snapshotDeletion: boolean;
  nativeHttpEgressHeaderReplacement: boolean;
  hostNetworkPolicy: boolean;
  pathNetworkPolicy: boolean;
  sandboxReconnection: boolean | null;
  sandboxLifetimeIndependentOfClient: boolean | null;
  detachedSandbox: boolean | null;
  pty: boolean;
  snapshotExternalAccess: boolean | null;
  snapshotTerminatesSource: boolean;
}

export interface SandboxOptions {
  network: CompiledNetworkProfile;
  sessionLabel?: string;
}

export interface SandboxRef {
  id: string;
}

export interface SnapshotRef {
  ref: string;
}

export interface Command {
  argv: string[];
  cwd?: string;
  signal?: AbortSignal;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  pty?: boolean;
}

export interface BackendDoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SnapshotInfo {
  ref: string;
  createdAt: string;
  guestAssetBuildId: string;
  createdWithVmm?: string;
  compatibleVmm?: string[];
}

export interface Backend {
  capabilities(): BackendCapabilities;
  doctor?(): Promise<BackendDoctorCheck[]>;
  create(template: string, options: SandboxOptions): Promise<SandboxRef>;
  restore(snapshot: SnapshotRef, options: SandboxOptions): Promise<SandboxRef>;
  exec(sandbox: SandboxRef, command: Command): Promise<ExecResult>;
  native(sandbox: SandboxRef): unknown;
  snapshot(sandbox: SandboxRef, destination: string): Promise<SnapshotRef>;
  destroy(sandbox: SandboxRef): Promise<void>;
  deleteSnapshot(snapshot: SnapshotRef): Promise<void>;
  describeSnapshot(snapshot: SnapshotRef): Promise<SnapshotInfo>;
}
