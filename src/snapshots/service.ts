import { randomUUID } from "node:crypto";
import type { Backend } from "../backends/types.js";
import type { Config } from "../config/schema.js";
import type { SnapshotDescriptor } from "../core/descriptors.js";
import { YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { acquireLease, createLease, keepLeaseAlive, listLeases, releaseLease, type LeaseInput } from "../db/leases.js";
import { listManagedSandboxes } from "../db/sandboxes.js";
import {
  deleteSnapshot,
  getSnapshot,
  listAllSnapshots,
  listSnapshotHeads,
  listSnapshots,
  pinSnapshot,
  unpinSnapshot,
  markSnapshotDeleting,
  type Snapshot,
} from "../db/snapshots.js";
import { safeErrorMessage } from "../network/secrets.js";
import { reusableHead, snapshotMetadata, snapshotSource } from "./source.js";

export interface SnapshotServiceOptions {
  db: AppDatabase;
  config: Config;
  backend: (id: string) => Backend;
  now?: () => Date;
  graceMs?: number;
}

export interface GCOptions {
  dryRun?: boolean;
  retention?: number;
}

export interface GCResult {
  dryRun: boolean;
  candidates: string[];
  deleted: string[];
  skipped: Array<{ id: string; reason: string }>;
  errors: Array<{ id: string; error: string }>;
}

export class SnapshotService {
  readonly #now: () => Date;
  readonly #graceMs: number;

  constructor(private readonly options: SnapshotServiceOptions) {
    this.#now = options.now ?? (() => new Date());
    this.#graceMs = options.graceMs ?? 60 * 60_000;
  }

  resolve(projectId: string, backendId: string): SnapshotDescriptor {
    const { config, db } = this.options;
    const project = config.projects[projectId];
    const backend = config.backends[backendId];
    const snapshot = project && backend && reusableHead(db, projectId, backendId, snapshotSource(project, backend), this.#now().getTime());
    if (!snapshot) {
      throw new YuzhicaiError(
        `No ready snapshot for ${projectId} on ${backendId}`,
        4,
        `Run yzc prepare ${projectId} --backend ${backendId}.`,
      );
    }
    return this.#descriptor(snapshot);
  }

  list(projectId: string, backendId?: string): SnapshotDescriptor[] {
    return listSnapshots(this.options.db, projectId, backendId).map((snapshot) => this.#descriptor(snapshot));
  }

  pin(id: string): void {
    pinSnapshot(this.options.db, id, this.#now().toISOString());
  }

  unpin(id: string): void {
    unpinSnapshot(this.options.db, id);
  }

  async gc(gcOptions: GCOptions = {}): Promise<GCResult> {
    const retention = gcOptions.retention ?? this.options.config.defaults.retention;
    if (!Number.isInteger(retention) || retention < 0) throw new Error("Retention must be a non-negative integer");
    const snapshots = listAllSnapshots(this.options.db);
    const now = this.#now().getTime();
    const protections = this.#protections();
    const retentionCounts = new Map<string, number>();
    const retentionIndexes = new Map<string, number>();
    for (const snapshot of snapshots) {
      if (snapshot.status !== "ready") continue;
      const pair = JSON.stringify([snapshot.projectId, snapshot.backendId]);
      const index = retentionCounts.get(pair) ?? 0;
      retentionCounts.set(pair, index + 1);
      retentionIndexes.set(snapshot.id, index);
    }

    const candidates: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const snapshot of [...snapshots].reverse()) {
      const expired = this.#expired(snapshot);
      const orphan = snapshot.status !== "ready" && Date.parse(snapshot.createdAt) + this.#graceMs <= now;
      const beyondRetention = snapshot.status === "ready" && (retentionIndexes.get(snapshot.id) ?? 0) >= retention;
      if (!expired && !orphan && !beyondRetention && snapshot.status !== "deleting") continue;
      const protection = this.#protection(snapshot, protections);
      if (protection) skipped.push({ id: snapshot.id, reason: protection });
      else candidates.push(snapshot.id);
    }

    const trackedRefs = new Set(snapshots.map((snapshot) => snapshot.providerSnapshotRef));
    const orphanOwners = new Map<string, { ref: string; backend: Backend }>();
    for (const backendId of Object.keys(this.options.config.backends)) {
      const backend = this.options.backend(backendId);
      if (!backend.listOrphanSnapshots) continue;
      for (const ref of await backend.listOrphanSnapshots(trackedRefs, now - this.#graceMs)) {
        orphanOwners.set(`file:${ref}`, { ref, backend });
      }
    }
    candidates.push(...orphanOwners.keys());

    const result: GCResult = { dryRun: Boolean(gcOptions.dryRun), candidates, deleted: [], skipped, errors: [] };
    if (result.dryRun) return result;
    for (const candidate of candidates) {
      try {
        const orphan = orphanOwners.get(candidate);
        if (orphan) {
          if (listAllSnapshots(this.options.db).some((snapshot) => snapshot.providerSnapshotRef === orphan.ref)) {
            result.skipped.push({ id: candidate, reason: "tracked snapshot" });
            continue;
          }
          await orphan.backend.deleteSnapshot({ ref: orphan.ref });
        } else {
          const lease = createLease("delete-snapshot", candidate, randomUUID());
          const claim = this.#claimDeletion(candidate, lease);
          if (!claim.snapshot) {
            result.skipped.push({ id: candidate, reason: claim.reason });
            continue;
          }
          const stopHeartbeat = keepLeaseAlive(this.options.db, lease);
          try {
            await this.options.backend(claim.snapshot.backendId).deleteSnapshot({ ref: claim.snapshot.providerSnapshotRef });
            deleteSnapshot(this.options.db, candidate);
          } finally {
            stopHeartbeat();
            releaseLease(this.options.db, lease);
          }
        }
        result.deleted.push(candidate);
      } catch (error) {
        result.errors.push({ id: candidate, error: safeErrorMessage(error) });
      }
    }
    return result;
  }

  #claimDeletion(id: string, lease: LeaseInput): { snapshot: Snapshot; reason?: never } | { snapshot?: never; reason: string } {
    const { db } = this.options;
    return db.$client.transaction(() => {
      const snapshot = getSnapshot(db, id);
      if (!snapshot) return { reason: "snapshot already removed" };
      const protection = this.#protection(snapshot, this.#protections());
      if (protection) return { reason: protection };
      if (!acquireLease(db, lease)) return { reason: "deletion in progress" };
      markSnapshotDeleting(db, id);
      return { snapshot };
    }).immediate();
  }

  #protections() {
    const { db } = this.options;
    const now = this.#now().getTime();
    const leases = listLeases(db).filter((lease) => !lease.expiresAt || Date.parse(lease.expiresAt) > now);
    return {
      heads: new Set(listSnapshotHeads(db).map((head) => head.snapshotId)),
      restores: new Set(leases.filter(({ resourceType }) => resourceType === "restore" || resourceType === "prepare-restore")
        .map(({ resourceRef }) => resourceRef)),
      prepares: new Set(leases.filter(({ resourceType }) => resourceType === "prepare").map(({ owner }) => owner)),
      delivered: new Set(listManagedSandboxes(db, { status: "delivered" }).flatMap((sandbox) => {
        try {
          const { snapshotId, snapshotRef } = JSON.parse(sandbox.metadata) as { snapshotId?: string; snapshotRef?: string };
          return [snapshotId, snapshotRef].filter((value): value is string => Boolean(value));
        } catch {
          return [];
        }
      })),
    };
  }

  #descriptor(snapshot: Snapshot): SnapshotDescriptor {
    const project = this.options.config.projects[snapshot.projectId];
    const backend = this.options.config.backends[snapshot.backendId];
    if (!project || !backend) throw new Error(`Snapshot references unknown project or backend: ${snapshot.id}`);
    return {
      id: snapshot.id,
      project: snapshot.projectId,
      backend: snapshot.backendId,
      driver: backend.driver,
      snapshotRef: snapshot.providerSnapshotRef,
      commit: snapshot.gitCommit,
      workspace: snapshotMetadata(snapshot).workspace ?? project.workspace!,
      preparedAt: snapshot.createdAt,
      expiresAt: snapshot.expiresAt,
    };
  }

  #expired(snapshot: Snapshot): boolean {
    return Boolean(snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= this.#now().getTime());
  }

  #protection(
    snapshot: Snapshot,
    { heads, restores, prepares, delivered }: { heads: Set<string>; restores: Set<string>; prepares: Set<string>; delivered: Set<string> },
  ): string | undefined {
    if (heads.has(snapshot.id)) return "latest head";
    if (snapshot.pinnedAt) return "pinned";
    if (restores.has(snapshot.id) || restores.has(snapshot.providerSnapshotRef)) return "active lease";
    if (delivered.has(snapshot.id) || delivered.has(snapshot.providerSnapshotRef)) return "delivered sandbox";
    const prepareJob = snapshotMetadata(snapshot).prepareJobId;
    if (snapshot.status !== "ready" && prepareJob && prepares.has(prepareJob)) return "active prepare";
    return undefined;
  }
}
