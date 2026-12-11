import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface AppPaths {
  configFile: string;
  authorizationsFile: string;
  runtimeFile: string;
  stateDir: string;
  databaseFile: string;
  jobsDir: string;
}

export interface PathOptions {
  configFile?: string;
  stateDir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

/** The three configuration files that share one directory. */
export function configurationFiles(configFile: string): Pick<AppPaths, "configFile" | "authorizationsFile" | "runtimeFile"> {
  const directory = dirname(configFile);
  return { configFile, authorizationsFile: join(directory, "authorizations.toml"), runtimeFile: join(directory, "runtime.toml") };
}

export function resolvePaths(options: PathOptions = {}): AppPaths {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  const dataHome = env.XDG_DATA_HOME || join(home, ".local", "share");
  const stateDir = resolve(options.stateDir ?? join(dataHome, "yuzhicai"));
  return {
    ...configurationFiles(resolve(options.configFile ?? join(configHome, "yuzhicai", "config.toml"))),
    stateDir,
    databaseFile: join(stateDir, "yuzhicai.db"),
    jobsDir: join(stateDir, "jobs"),
  };
}
