#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { parse } from "smol-toml";
import { z } from "zod";
import { BackendRegistry } from "../backends/registry.js";
import { resolvePaths } from "../config/paths.js";
import { ConfigStore } from "../config/store.js";
import { createDatabase } from "../db/database.js";
import { reusableHead } from "../snapshots/source.js";
import { authorize, policySchema, Runner } from "./runner.js";
import { buildExit, driverConfig, exitCode } from "./protocol.js";

process.umask(0o077);
const env = process.env;
const [action, ...args] = process.argv.slice(2);
const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGTERM", cancel);
process.once("SIGINT", cancel);
const start = Date.now();
const log: Record<string, unknown> = { provider: "aliyun", profile: "ci-jvm" };
const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");

async function main() {
  if (!action || action === "--help") {
    console.log("yzc-runner config | prepare | run <script> <stage> | cleanup | gc [--dry-run] | doctor");
    return action ? 0 : 1;
  }
  log.stage = z.enum(["config", "prepare", "run", "cleanup", "doctor", "gc"]).parse(action);
  if (action === "run") {
    if (args.length !== 2) throw Error("usage");
    log.stage = z.string().regex(/^[a-zA-Z0-9_.:-]+$/).parse(args[1]);
  } else if (args.length && !(action === "gc" && args.length === 1 && args[0] === "--dry-run")) throw Error("usage");
  if (action === "cleanup" && !env.YZC_EXECUTION_KEY) return 0;
  const paths = resolvePaths();
  const config = await new ConfigStore(paths.configFile).load();
  const policy = policySchema.parse(parse(readFileSync(join(dirname(paths.configFile), "runner.toml"), "utf8")));
  if (!config.backend) throw Error("backend");
  const db = createDatabase(paths.databaseFile);
  try {
    chmodSync(paths.databaseFile, 0o600);
    const backend = (timeoutMs: number) => new BackendRegistry({
      ...config, backend: { ...config.backend!, timeoutMs },
    }, db).get();
    const runner = new Runner(db, config, policy, backend, controller.signal);
    if (action === "doctor") {
      const checks = await backend(config.backend.timeoutMs).doctor!();
      const projects = Object.values(policy.projects);
      const manager = execFileSync("gitlab-runner", ["--version"], {
        encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
      }).match(/^Version:\s+(\S+)/m)?.[1];
      const ready = manager === policy.runnerVersion && projects.length > 0 && projects.every(project => {
        const spec = config.projects[project];
        return spec?.enabled && spec.workspace === "/builds/workspace"
          && new URL(spec.repository).origin === policy.instance && reusableHead(db, project, "aliyun", Date.now());
      });
      output({ checks, ready, manager, runnerVersion: policy.runnerVersion, maxTtlMs: config.backend.timeoutMs });
      return ready ? 0 : 1;
    }
    if (action === "gc") {
      output({ executions: await runner.gc(args.length > 0) });
      return 0;
    }
    const job = authorize(JSON.parse(readFileSync(env.JOB_RESPONSE_FILE!, "utf8")), config, policy, env.CUSTOM_ENV_YZC_PROFILE);
    const resolveStart = Date.now();
    const key = action === "config" ? runner.configure(job) : z.uuid().parse(env.YZC_EXECUTION_KEY);
    const row = runner.lookup(key, job);
    Object.assign(log, { job_id: job.jobId, project_id: job.projectId, execution_key: key,
      snapshot_id: row.snapshotId, sandbox_id: row.sandboxId });
    if (action === "config") {
      log.resolve_ms = Date.now() - resolveStart;
      output(driverConfig(key));
    }
    if (action === "prepare") {
      await runner.prepare(key, log);
      log.sandbox_id = runner.lookup(key).sandboxId;
    }
    if (action === "cleanup") {
      await runner.cleanup(key);
      log.total_ms = Date.now() - row.created;
    }
    if (action === "run") {
      const code = await runner.run(key, Readable.from([readFileSync(args[0]!)]), args[1]!);
      log.remote_exit = code;
      return buildExit(code, env);
    }
    return 0;
  } finally {
    db.$client.close();
  }
}

try {
  process.exitCode = await main();
  log.result = process.exitCode === 0 ? "ok" : "failed";
} catch (error) {
  process.exitCode = exitCode.safeParse(env.SYSTEM_FAILURE_EXIT_CODE).data ?? 1;
  log.result = "system_failure";
  log.error_code = controller.signal.aborted ? "cancelled" :
    error instanceof Error && ["policy", "identity", "no_snapshot", "restore_unavailable", "deadline",
      "readiness", "cleanup_pending", "not_ready", "gc_failed", "busy", "conflict", "usage"].includes(error.message)
      ? error.message : "driver_error";
} finally {
  if (log.stage) process.stderr.write(JSON.stringify({ ...log, duration_ms: Date.now() - start }) + "\n");
}
