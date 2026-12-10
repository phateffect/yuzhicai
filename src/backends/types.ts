import type { ResolvedNetworkProfile } from "../network/profiles.js";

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
  /** Header values are resolved on the host and are only for provider egress. */
  network: ResolvedNetworkProfile;
  env?: Record<string, string>;
  sessionLabel?: string;
  signal?: AbortSignal;
}

export interface SandboxRef {
  id: string;
  templateRef?: string;
}

export interface SnapshotRef {
  ref: string;
}

export interface SavedSnapshot extends SnapshotRef {
  expiresAt?: string | null;
}

export interface Command {
  argv: string[];
  label?: string;
  cwd?: string;
  env?: Record<string, string>;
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

export interface Backend {
  capabilities(): BackendCapabilities;
  doctor?(): Promise<BackendDoctorCheck[]>;
  buildTemplate?(signal?: AbortSignal, size?: string): Promise<{ alias: string; templateId: string }>;
  create(template: string, options: SandboxOptions): Promise<SandboxRef>;
  restore(snapshot: SnapshotRef, options: SandboxOptions): Promise<SandboxRef>;
  exec(sandbox: SandboxRef, command: Command): Promise<ExecResult>;
  native?(sandbox: SandboxRef): unknown;
  snapshot(sandbox: SandboxRef, id: string, name?: string): Promise<SavedSnapshot>;
  pendingSnapshotRef?(id: string): string;
  listOrphanSnapshots?(trackedRefs: ReadonlySet<string>, olderThan: number): Promise<string[]>;
  destroy(sandbox: SandboxRef): Promise<void>;
  deleteSnapshot(snapshot: SnapshotRef): Promise<void>;
}
