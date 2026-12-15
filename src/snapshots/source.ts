import type { AppDatabase } from "../db/database.js";
import { getSnapshot, getSnapshotHead, type Snapshot } from "../db/snapshots.js";

export function snapshotMetadata(snapshot: Snapshot): {
  workspace?: string; prepareJobId?: string; templateIdentity?: string;
  preparedBy?: "builder" | "standalone"; branch?: string;
} {
  try {
    return JSON.parse(snapshot.metadata) ?? {};
  } catch {
    return {};
  }
}

/** The latest ready, unexpired snapshot head for a project and backend (ADR-0016: no source verification). */
export function reusableHead(db: AppDatabase, projectId: string, backendId: string, now: number): Snapshot | undefined {
  const head = getSnapshotHead(db, projectId, backendId);
  const snapshot = head && getSnapshot(db, head.snapshotId);
  if (!snapshot || snapshot.status !== "ready") return undefined;
  if (snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= now) return undefined;
  return snapshot;
}
