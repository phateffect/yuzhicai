import { createHash } from "node:crypto";
import { templateFingerprint } from "../backends/e2b/template.js";
import { aliyunTemplateSpec, backendTemplateRef, type BackendSpec, type ProjectSpec } from "../config/schema.js";
import type { AppDatabase } from "../db/database.js";
import { getSnapshot, getSnapshotHead, type Snapshot } from "../db/snapshots.js";

export function snapshotSource(project: ProjectSpec, backend: BackendSpec): string {
  const build = aliyunTemplateSpec(backend);
  return createHash("sha256").update(JSON.stringify([
    project.repository, project.workspace, project.branch, project.trusted,
    "e2b", backendTemplateRef(backend), backend.provider,
    ...(build ? [templateFingerprint(build)] : [backend.region, backend.teamId]),
  ])).digest("hex");
}

export function snapshotMetadata(snapshot: Snapshot): { source?: string; workspace?: string; prepareJobId?: string } {
  try {
    return JSON.parse(snapshot.metadata) ?? {};
  } catch {
    return {};
  }
}

export function reusableHead(
  db: AppDatabase, projectId: string, backendId: string, source: string, now: number,
): Snapshot | undefined {
  const head = getSnapshotHead(db, projectId, backendId);
  const snapshot = head && getSnapshot(db, head.snapshotId);
  if (!snapshot || snapshot.status !== "ready" || snapshotMetadata(snapshot).source !== source) return undefined;
  if (snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= now) return undefined;
  return snapshot;
}
