#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import type { AppPaths } from "../config/paths.js";
import type { Config } from "../config/schema.js";
import type { ConfigStore } from "../config/store.js";
import type { Yuzhicai } from "../core/yuzhicai.js";
import type { AppDatabase } from "../db/database.js";
import type { SecretEnvironment } from "../network/secrets.js";
import { runCli } from "./program.js";

export interface CliRuntime {
  paths: AppPaths;
  store: ConfigStore;
  config: Config;
  db: AppDatabase;
  core: Yuzhicai;
  /** Defaults to the process environment. */
  env?: SecretEnvironment;
}

export interface RuntimeFactoryOptions {
  configFile?: string;
  stateDir?: string;
  signal?: AbortSignal;
}

export type RuntimeFactory = (options?: RuntimeFactoryOptions) => Promise<CliRuntime>;

export { runCli };

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    controller.abort();
    process.stderr.write("Cancellation requested; cleaning up temporary resources.\n");
  };
  process.once("SIGINT", onSigint);
  const exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });
  process.removeListener("SIGINT", onSigint);
  process.exitCode = interrupted ? 130 : exitCode;
}
