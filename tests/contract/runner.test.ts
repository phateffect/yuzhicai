import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import { expect, test } from "vitest";
import { resolvePaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { policySchema } from "../../src/runner/runner.js";

// Uses two billable sandboxes. Synthetic Manager inputs exercise the provider,
// while the separate GitLab pipeline exercises actual Runner-generated scripts.
test.skipIf(process.env.YZC_RUN_ALIYUN_CONTRACT !== "1" || !process.env.YZC_RUNNER_CONTRACT_PROJECT)(
  "isolates two restores and reconnects for another stage after a build failure", async () => {
    const { configFile } = resolvePaths();
    const config = await new ConfigStore(configFile).load();
    const policy = policySchema.parse(parse(readFileSync(join(dirname(configFile), "runner.toml"), "utf8")));
    const projectId = Number(process.env.YZC_RUNNER_CONTRACT_PROJECT);
    const repository = config.projects[policy.projects[projectId]!]!.repository;
    const dir = mkdtempSync(join(tmpdir(), "yzc-contract-"));
    const script = join(dir, "stage");
    const jobs: NodeJS.ProcessEnv[] = [];
    function invoke(env: NodeJS.ProcessEnv, args: string[], expected = 0) {
      const result = spawnSync(process.execPath, ["dist/runner/main.js", ...args], {
        env, encoding: "utf8", timeout: 120000, killSignal: "SIGKILL",
      });
      expect(result.status, args[0]).toBe(expected);
      return result;
    }
    try {
      for (let i = 0; i < 2; i++) {
        const file = join(dir, String(i));
        writeFileSync(file, JSON.stringify({
          id: randomInt(2 ** 46, 2 ** 47), job_info: { project_id: projectId },
          git_info: { sha: "a".repeat(40), repo_url: repository }, runner_info: { timeout: 600 },
        }));
        const env = { ...process.env, JOB_RESPONSE_FILE: file, BUILD_EXIT_CODE_FILE: file + ".exit",
          SYSTEM_FAILURE_EXIT_CODE: "83", BUILD_FAILURE_EXIT_CODE: "84" };
        Object.assign(env, JSON.parse(invoke(env, ["config"]).stdout).job_env);
        jobs.push(env);
        invoke(env, ["prepare"]);
        writeFileSync(script, `set -eu
test ! -t 0
test ! -e /tmp/yzc-contract-owner
echo ${i} >/tmp/yzc-contract-owner
echo stream-out
echo stream-err >&2
exit 42
`);
        const result = invoke(env, ["run", script, "step_script"], 84);
        expect(result.stdout).toBe("stream-out\n");
        expect(result.stderr.match(/stream-err/g)).toHaveLength(1);
        expect(readFileSync(env.BUILD_EXIT_CODE_FILE, "utf8")).toBe("42");
      }
      for (const [i, env] of jobs.entries()) {
        writeFileSync(script, `test "$(cat /tmp/yzc-contract-owner)" = "${i}"\n`);
        invoke(env, ["run", script, "after_script"]);
      }
    } finally {
      const results = await Promise.allSettled(jobs.map(async env => invoke(env, ["cleanup"])));
      rmSync(dir, { recursive: true, force: true });
      expect(results.every(result => result.status === "fulfilled")).toBe(true);
    }
  }, 600000,
);
