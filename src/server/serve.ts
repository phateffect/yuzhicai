import PQueue from "p-queue";
import { BackendRegistry } from "../backends/registry.js";
import type { Backend } from "../backends/types.js";
import type { AppPaths } from "../config/paths.js";
import { serverRole, type Config } from "../config/schema.js";
import { YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { getSnapshot, listSnapshotHeads } from "../db/snapshots.js";
import { resolveSecret, type SecretEnvironment } from "../network/secrets.js";
import { PrepareEngine } from "../prepare/engine.js";
import { deliverSandbox, projectInfo, UnknownProjectError, type DeliveryOptions } from "./delivery.js";
import { startBuilderHttp } from "./http.js";
import { BuildScheduler } from "./scheduler.js";

export interface BuilderServerOptions {
  paths: AppPaths;
  config: Config;
  db: AppDatabase;
  env?: SecretEnvironment;
  signal?: AbortSignal;
  /** Overrides `[server].listen`; port 0 picks a free port (used by tests). */
  listen?: string;
  /** Test seam: the backend factory, defaults to the configured Aliyun adapter. */
  backend?: (id: string) => Backend;
  /** Test seam: scheduler tick period. */
  tickMs?: number;
  /** Called when a scheduled build fails; failures keep the old head. */
  onError?: (name: string, error: unknown) => void;
}

export interface BuilderServerInstance {
  port: number;
  close(): Promise<void>;
}

/**
 * The builder role: scheduled snapshot builds plus the HTTP delivery surface.
 * The configuration must select the builder role with `[server] listen`.
 */
export async function startBuilderServer(options: BuilderServerOptions): Promise<BuilderServerInstance> {
  const { config, db } = options;
  if (serverRole(config) !== "builder") {
    throw new YuzhicaiError(
      "This configuration is not a builder: set [server] listen in config.toml.",
      2,
      "Members use [server] url and the regular yzc commands instead.",
    );
  }
  const token = resolveSecret(config.server!.token, options.env).trim();
  if (!token) {
    throw new YuzhicaiError(
      "The [server] token resolved to an empty value",
      2,
      `Set the environment variable the token references: ${config.server!.token}`,
    );
  }

  if (!config.backend) throw new YuzhicaiError("Builder requires [backend] in config.toml", 2);
  const capacity = new PQueue({ concurrency: Math.min(config.defaults.concurrency, config.backend.concurrency) });
  // Serialize restores of one head without consuming capacity while waiting for that project.
  const projects = new Map(Object.keys(config.projects).map((name) => [name, new PQueue({ concurrency: 1 })]));
  function schedule<T>(name: string, task: () => Promise<T>): Promise<T> {
    const queue = projects.get(name);
    if (!queue) return Promise.reject(new UnknownProjectError(name));
    return queue.add(() => capacity.add(task));
  }

  const registry = new BackendRegistry(config, db, options.env);
  const backend: (id: string) => Backend = options.backend ?? ((id) => registry.get(id));
  const deliveryOptions: DeliveryOptions = {
    db, config, backend, jobsDir: options.paths.jobsDir,
    ...(options.env ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  // Resume the schedule from the stored heads so a server restart does not rebuild immediately.
  const lastRun: Record<string, number> = {};
  for (const head of listSnapshotHeads(db)) {
    const snapshot = getSnapshot(db, head.snapshotId);
    if (snapshot && head.backendId === config.backend?.provider) lastRun[head.projectId] = Date.parse(snapshot.createdAt);
  }

  const scheduler = new BuildScheduler({
    projects: config.projects,
    build: (name) => schedule(name, () => new PrepareEngine({
      db, config, backend, jobsDir: options.paths.jobsDir,
      ...(options.env ? { env: options.env } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      preparedBy: "builder",
    }).prepare(name)),
    ...(options.tickMs ? { tickMs: options.tickMs } : {}),
    lastRun,
    ...(options.onError ? { onError: options.onError } : {}),
  });
  const http = await startBuilderHttp({
    token,
    listen: options.listen ?? config.server!.listen!,
    inspect: (name) => projectInfo(deliveryOptions, name),
    deliver: (name, request, signal) => schedule(name, () => deliverSandbox({
      ...deliveryOptions, signal,
      project: name,
      ...(request.branch !== undefined ? { branch: request.branch } : {}),
      ...(request.newBranch !== undefined ? { newBranch: request.newBranch } : {}),
    })),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  scheduler.start();

  return {
    port: http.port,
    close: async (): Promise<void> => {
      await Promise.all([scheduler.stop(), http.close()]);
    },
  };
}
