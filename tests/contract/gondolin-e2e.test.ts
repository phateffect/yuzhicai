import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GondolinDriver, type VmLike } from "../../src/backends/gondolin/driver.js";
import { resolveNetworkProfile } from "../../src/network/profiles.js";
import { resolvePaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { Yuzhicai } from "../../src/core/yuzhicai.js";
import { createDatabase } from "../../src/db/database.js";
import { createGitHttpsFixture } from "./helpers/git-https-server.js";

const enabled = process.env.YZC_RUN_GONDOLIN_CONTRACT === "1";
const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(root, "dist/cli/main.js");

async function invoke(config: string, state: string, args: string[], env: NodeJS.ProcessEnv, json = true, pty = false) {
  const cliArgs = [cli, "--config", config, "--state", state, ...(json ? ["--json"] : []), ...args];
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const child = pty
    ? spawn("script", ["-q", "-e", "-c", ["node", ...cliArgs].map(quote).join(" "), "/dev/null"], {
      cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
    })
    : spawn("node", cliArgs, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const timer = setTimeout(() => child.kill("SIGTERM"), 300_000);
  const status = await new Promise<number | null>((resolve) => child.once("close", resolve));
  clearTimeout(timer);
  return { status, stdout, stderr };
}

describe.skipIf(!enabled)("real yuzhicai QEMU end-to-end", () => {
  it("prepares an authenticated HTTPS mise project cleanly and incrementally", async () => {
    const fixture = await createGitHttpsFixture();
    const state = await mkdtemp(join(tmpdir(), "yzc-e2e-state-"));
    const config = join(state, "config.toml");
    const template = process.env.YZC_GONDOLIN_TEMPLATE ?? "yuzhicai-coding-base:test";
    await writeFile(config, `[defaults]\nbackend = "local"\nnetwork = "company"\nretention = 3\n\n[backends.local]\ndriver = "gondolin"\ntemplate = "${template}"\nvmm = "qemu"\nconcurrency = 1\nmemory = "2G"\ncpus = 2\nrootfsSize = "4G"\n\n[network-profiles.company]\nallowed = ["${fixture.host}"]\nallowedInternal = ["${fixture.host}"]\n\n[network-profiles.company.headers."${fixture.host}"]\nAuthorization = "env:GIT_READONLY_AUTH"\n\n[projects.fixture]\nrepository = "${fixture.url}"\nbranch = "main"\nbackends = ["local"]\nnetwork = "company"\ntrusted = true\n`);
    const env = {
      ...process.env,
      GIT_READONLY_AUTH: fixture.authorization,
      NODE_EXTRA_CA_CERTS: fixture.certificate,
    };
    const driver = new GondolinDriver({
      driver: "gondolin", template, concurrency: 1, vmm: "qemu", memory: "2G", cpus: 2, rootfsSize: "4G",
    }, join(state, "snapshots"));
    let restored: { id: string } | undefined;

    try {
      const doctor = await invoke(config, state, ["doctor"], env);
      expect(doctor.status, doctor.stderr).toBe(0);

      const clean = await invoke(config, state, ["prepare", "fixture", "--clean"], env);
      if (clean.status !== 0) {
        console.error("Fixture requests:", JSON.stringify(fixture.requests, null, 2));
        for (const file of await readdir(join(state, "jobs"))) {
          console.error(`Job log ${file}:\n${await readFile(join(state, "jobs", file), "utf8")}`);
        }
      }
      expect(clean.status, clean.stderr).toBe(0);
      expect(clean.stderr).not.toContain("test-readonly");
      const cleanDescriptor = JSON.parse(clean.stdout);
      expect(cleanDescriptor).toMatchObject({ project: "fixture", backend: "local", workspace: "/workspace/fixture" });
      expect(cleanDescriptor.commit).toMatch(/^[0-9a-f]{40}$/);

      const incremental = await invoke(config, state, ["prepare", "fixture"], env);
      expect(incremental.status, incremental.stderr).toBe(0);
      const incrementalDescriptor = JSON.parse(incremental.stdout);
      expect(incrementalDescriptor.id).not.toBe(cleanDescriptor.id);
      expect(incrementalDescriptor.commit).toBe(cleanDescriptor.commit);

      const resolved = await invoke(config, state, ["resolve", "fixture"], env);
      expect(resolved.status, resolved.stderr).toBe(0);
      const resolvedDescriptor = JSON.parse(resolved.stdout);
      expect(resolvedDescriptor.id).toBe(incrementalDescriptor.id);

      const snapshots = await invoke(config, state, ["snapshots", "fixture"], env);
      expect(snapshots.status, snapshots.stderr).toBe(0);
      expect(JSON.parse(snapshots.stdout)).toHaveLength(2);

      const gc = await invoke(config, state, ["gc", "--dry-run"], env);
      expect(gc.status, gc.stderr).toBe(0);
      expect(JSON.parse(gc.stdout).dryRun).toBe(true);

      const snapshotBytes = await readFile(resolvedDescriptor.snapshotRef);
      expect(snapshotBytes.includes(Buffer.from("test-readonly"))).toBe(false);
      expect(fixture.requests.length).toBeGreaterThan(0);
      expect(fixture.requests.every((request) => request.authorization === fixture.authorization)).toBe(true);

      restored = await driver.restore({ ref: resolvedDescriptor.snapshotRef }, {
        network: resolveNetworkProfile({
          allowed: [fixture.host], allowedInternal: [fixture.host], denied: [],
          headers: { [fixture.host]: { Authorization: "env:GIT_READONLY_AUTH" } }, paths: {},
        }, env),
      });
      const prepared = await driver.exec(restored, { argv: ["cat", "/workspace/fixture/.yuzhicai/state.txt"] });
      expect(prepared.exitCode, prepared.stderr).toBe(0);
      expect(prepared.stdout).toBe("prepared\n");
      const commit = await driver.exec(restored, { argv: ["git", "rev-parse", "HEAD"], cwd: "/workspace/fixture" });
      expect(commit.stdout.trim()).toBe(cleanDescriptor.commit);

      await driver.destroy(restored);
      restored = undefined;

      const run = await invoke(config, state, [
        "run", "fixture", "--ref", "main", "--", "sh", "-lc",
        "printf 'foreground-ok\\n'; test \"$(cat /workspace/fixture/.yuzhicai/state.txt)\" = prepared",
      ], env, false);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("foreground-ok");
      expect(run.stderr).not.toContain("test-readonly");

      const interactive = await invoke(config, state, [
        "run", "fixture", "--", "sh", "-c",
        "if [ -t 0 ] && [ -t 1 ]; then printf 'pty-ok\\n'; else exit 9; fi",
      ], env, false, true);
      expect(interactive.status, interactive.stderr).toBe(0);
      expect(interactive.stdout).toContain("pty-ok");

      const failedCommand = await invoke(config, state, ["run", "fixture", "--", "sh", "-c", "exit 23"], env, false);
      expect(failedCommand.status, failedCommand.stderr).toBe(23);
      expect(failedCommand.stderr).not.toContain("Error:");

      const detached = await invoke(config, state, ["run", "fixture", "--detach"], env);
      expect(detached.status).toBe(3);
      expect(detached.stderr).toContain("does not support detached sandboxes");

      const paths = resolvePaths({ configFile: config, stateDir: state });
      const store = new ConfigStore(config);
      const db = createDatabase(paths.databaseFile);
      try {
        const core = new Yuzhicai({
          db, config: await store.load(), store, snapshotsDir: paths.snapshotsDir, jobsDir: paths.jobsDir, env,
        });
        const environment = await core.launch<VmLike>({ project: "fixture", ref: "main" });
        try {
          expect(environment.descriptor.workspace).toBe("/workspace/fixture");
          const result = await environment.native.exec(["/usr/bin/env", "cat", "/workspace/fixture/.yuzhicai/state.txt"]);
          expect(result.exitCode, result.stderr).toBe(0);
          expect(result.stdout).toBe("prepared\n");
        } finally {
          await environment.dispose();
        }
      } finally {
        db.$client.close();
      }
    } finally {
      if (restored) await driver.destroy(restored).catch(() => undefined);
      await fixture.close();
      await rm(state, { recursive: true, force: true });
    }
  }, 900_000);
});
