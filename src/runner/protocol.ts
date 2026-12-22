import { writeFileSync } from "node:fs";
import { z } from "zod";

export const exitCode = z.coerce.number().int().min(1).max(255);

export function buildExit(remote: number, env: NodeJS.ProcessEnv) {
  if (remote === 0) return 0;
  const failure = exitCode.parse(env.BUILD_FAILURE_EXIT_CODE);
  if (env.BUILD_EXIT_CODE_FILE) writeFileSync(env.BUILD_EXIT_CODE_FILE, String(remote), { mode: 0o600 });
  return failure;
}

export function driverConfig(key: string) {
  return {
    builds_dir: "/builds", cache_dir: "/cache/gitlab", builds_dir_is_shared: false,
    driver: { name: "yzc-runner", version: "0.1.0" }, shell: "bash",
    job_env: { YZC_EXECUTION_KEY: key },
  };
}
