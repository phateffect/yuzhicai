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
}

export function supportsDetachedSandbox(capabilities: BackendCapabilities): boolean {
  return capabilities.detachedSandbox === true
    && capabilities.sandboxLifetimeIndependentOfClient === true
    && capabilities.sandboxReconnection === true
    && capabilities.nativeHttpEgressHeaderReplacement === true;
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
  user?: string;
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
  /** Attach to a running sandbox created by another control plane (team-mode member). */
  connect(sandbox: SandboxRef): Promise<SandboxRef>;
  /** Replace the egress host rules and credentials of a live sandbox with the resolved profile. */
  applyNetwork(sandbox: SandboxRef, network: ResolvedNetworkProfile, signal?: AbortSignal): Promise<void>;
  exec(sandbox: SandboxRef, command: Command): Promise<ExecResult>;
  snapshot(sandbox: SandboxRef, id: string, name?: string): Promise<SavedSnapshot>;
  /** Drop local state after transferring ownership. The remote sandbox stays alive. */
  release?(sandbox: SandboxRef): void;
  destroy(sandbox: SandboxRef): Promise<void>;
  deleteSnapshot(snapshot: SnapshotRef): Promise<void>;
}
