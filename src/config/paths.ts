import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface AppPaths {
  configFile: string;
  stateDir: string;
  databaseFile: string;
  snapshotsDir: string;
  jobsDir: string;
}

export interface PathOptions {
  configFile?: string;
  stateDir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolvePaths(options: PathOptions = {}): AppPaths {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  const dataHome = env.XDG_DATA_HOME || join(home, ".local", "share");
  const configFile = resolve(options.configFile ?? join(configHome, "yuzhicai", "config.toml"));
  const stateDir = resolve(options.stateDir ?? join(dataHome, "yuzhicai"));
  return {
    configFile,
    stateDir,
    databaseFile: join(stateDir, "yuzhicai.db"),
    snapshotsDir: join(stateDir, "snapshots"),
    jobsDir: join(stateDir, "jobs"),
  };
}
