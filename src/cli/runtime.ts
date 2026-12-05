import { BackendRegistry } from "../backends/registry.js";
import { resolvePaths } from "../config/paths.js";
import { ConfigStore } from "../config/store.js";
import { Yuzhicai } from "../core/yuzhicai.js";
import { createDatabase } from "../db/database.js";
import type { CliRuntime, RuntimeFactoryOptions } from "./main.js";

export async function createRuntime(options: RuntimeFactoryOptions = {}): Promise<CliRuntime> {
  const paths = resolvePaths({
    ...(options.configFile ? { configFile: options.configFile } : {}),
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
  });
  const store = new ConfigStore(paths.configFile);
  const config = await store.load();
  const db = createDatabase(paths.databaseFile);
  const registry = new BackendRegistry(config);
  const core = new Yuzhicai({
    db,
    config,
    store,
    backend: (id) => registry.get(id),
    snapshotsDir: paths.snapshotsDir,
    jobsDir: paths.jobsDir,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return { paths, store, config, db, core };
}
