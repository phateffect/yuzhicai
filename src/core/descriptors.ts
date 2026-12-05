export interface SnapshotDescriptor {
  id: string;
  project: string;
  backend: string;
  driver: string;
  snapshotRef: string;
  commit: string;
  workspace: string;
  preparedAt: string;
  expiresAt: string | null;
}

export interface SandboxDescriptor {
  project: string;
  backend: string;
  driver: string;
  sandboxId: string;
  snapshotRef: string;
  workspace: string;
  commit: string;
  expiresAt: string | null;
}
