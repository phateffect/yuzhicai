import { readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Backend } from "../backends/types.js";
import type { Config } from "../config/schema.js";
import type { SnapshotDescriptor } from "../core/descriptors.js";
import { YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { listLeases } from "../db/leases.js";
import { listManagedSandboxes } from "../db/sandboxes.js";
import {
  deleteSnapshot,
  getSnapshot,
  getSnapshotHead,
  listAllSnapshots,
  listSnapshotHeads,
  listSnapshots,
  pinSnapshot,
  unpinSnapshot,
  type Snapshot,
} from "../db/snapshots.js";
import { safeErrorMessage } from "../network/secrets.js";

export interface SnapshotServiceOptions {
  db: AppDatabase;
  config: Config;
  backend: (id: string) => Backend;
  snapshotsDir: string;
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
    const head = getSnapshotHead(this.options.db, projectId, backendId);
    const snapshot = head ? getSnapshot(this.options.db, head.snapshotId) : undefined;
    if (!snapshot || snapshot.status !== "ready" || this.#expired(snapshot)) {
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
    const heads = listSnapshotHeads(this.options.db);
    const headIds = new Set(heads.map((head) => head.snapshotId));
    const now = this.#now().getTime();
    const activeLeases = new Set(listLeases(this.options.db)
      .filter((lease) => lease.resourceType === "restore" && (!lease.expiresAt || Date.parse(lease.expiresAt) > now))
      .flatMap((lease) => [lease.resourceRef]));
    const delivered = new Set(listManagedSandboxes(this.options.db, { status: "delivered" }).flatMap((sandbox) => {
      try {
        const metadata = JSON.parse(sandbox.metadata) as { snapshotId?: string; snapshotRef?: string };
        return [metadata.snapshotId, metadata.snapshotRef].filter((value): value is string => Boolean(value));
      } catch {
        return [];
      }
    }));
    const retentionIndexes = new Map<string, number>();
    const pairs = new Set(snapshots.map((snapshot) => `${snapshot.projectId}\0${snapshot.backendId}`));
    for (const pair of pairs) {
      const [projectId, backendId] = pair.split("\0");
      snapshots
        .filter((snapshot) => snapshot.projectId === projectId && snapshot.backendId === backendId && snapshot.status === "ready")
        .forEach((snapshot, index) => retentionIndexes.set(snapshot.id, index));
    }

    const candidates: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    const byId = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]));
    for (const snapshot of [...snapshots].reverse()) {
      const expired = this.#expired(snapshot);
      const orphan = snapshot.status !== "ready" && Date.parse(snapshot.createdAt) + this.#graceMs <= now;
      const beyondRetention = snapshot.status === "ready" && (retentionIndexes.get(snapshot.id) ?? 0) >= retention;
      if (!expired && !orphan && !beyondRetention) continue;
      const protection = this.#protection(snapshot, headIds, activeLeases, delivered);
      if (protection) skipped.push({ id: snapshot.id, reason: protection });
      else candidates.push(snapshot.id);
    }

    const trackedRefs = new Set(snapshots.map((snapshot) => resolve(snapshot.providerSnapshotRef)));
    try {
      const entries = await readdir(this.options.snapshotsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".qcow2")) continue;
        const file = join(this.options.snapshotsDir, entry.name);
        if (trackedRefs.has(resolve(file))) continue;
        const info = await stat(file);
        if (info.mtimeMs + this.#graceMs <= now) candidates.push(`file:${file}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const result: GCResult = { dryRun: Boolean(gcOptions.dryRun), candidates, deleted: [], skipped, errors: [] };
    if (result.dryRun) return result;
    for (const candidate of candidates) {
      try {
        if (candidate.startsWith("file:")) {
          await rm(candidate.slice(5), { force: true });
        } else {
          const snapshot = byId.get(candidate)!;
          await this.options.backend(snapshot.backendId).deleteSnapshot({ ref: snapshot.providerSnapshotRef });
          deleteSnapshot(this.options.db, candidate);
        }
        result.deleted.push(candidate);
      } catch (error) {
        result.errors.push({ id: candidate, error: safeErrorMessage(error) });
      }
    }
    return result;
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
      workspace: project.workspace!,
      preparedAt: snapshot.createdAt,
      expiresAt: snapshot.expiresAt,
    };
  }

  #expired(snapshot: Snapshot): boolean {
    return Boolean(snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= this.#now().getTime());
  }

  #protection(snapshot: Snapshot, heads: Set<string>, leases: Set<string>, delivered: Set<string>): string | undefined {
    if (heads.has(snapshot.id)) return "latest head";
    if (snapshot.pinnedAt) return "pinned";
    if (leases.has(snapshot.id) || leases.has(snapshot.providerSnapshotRef)) return "active lease";
    if (delivered.has(snapshot.id) || delivered.has(snapshot.providerSnapshotRef)) return "delivered sandbox";
    return undefined;
  }
}
