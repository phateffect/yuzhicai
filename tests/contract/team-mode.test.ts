import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CommandExitError, Sandbox } from "e2b";
import { AliyunE2BDriver } from "../../src/backends/e2b/aliyun.js";
import type { AliyunBackendSpec } from "../../src/config/schema.js";
import type { SandboxRef, SnapshotRef } from "../../src/backends/types.js";

/**
 * Team-mode prerequisites (docs/superpowers/plans/2026-12-12-team-mode-server.md, Phase 0):
 * 1. a member key connects to and controls a sandbox the builder key created;
 * 2. a member key restores a snapshot the builder key took;
 * 3. the scheduled build cycle (restore head -> fetch/checkout -> mise install + prepare
 *    -> snapshot) completes, with wall-clock timings as evidence.
 *
 * Requires YZC_RUN_ALIYUN_CONTRACT=1 plus the builder credentials documented in AGENTS.md.
 * Set YZC_E2B_MEMBER_API_KEY to a second key of the same Team for true cross-key evidence;
 * without it the member steps reuse E2B_API_KEY, which exercises the same mechanics but is
 * NOT cross-key evidence (the console output labels the mode). Test 3 clones a public Git
 * repository; set YZC_TEAM_CONTRACT_REPO to override it when the default is unreachable
 * from the sandbox network.
 */

const contractRepo = process.env.YZC_TEAM_CONTRACT_REPO ?? "https://github.com/octocat/Hello-World.git";

function memberKeyMode(): { envName: string; crossKey: boolean } {
  const envName = process.env.YZC_E2B_MEMBER_API_KEY?.trim() ? "YZC_E2B_MEMBER_API_KEY" : "E2B_API_KEY";
  return { envName, crossKey: envName === "YZC_E2B_MEMBER_API_KEY" };
}

/** An existing template consumes only its ID; the endpoint must still match the region. */
function aliyunBackend(template: string, timeoutMs: number, apiKey = "env:E2B_API_KEY"): AliyunBackendSpec {
  return {
    provider: "aliyun",
    region: process.env.YZC_ALIYUN_REGION ?? "cn-beijing",
    teamId: process.env.YZC_ALIYUN_TEAM_ID ?? "unspecified",
    apiKey,
    aliyunAccessKeyId: "env:ALIBABA_CLOUD_ACCESS_KEY_ID",
    aliyunAccessKeySecret: "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET",
    concurrency: 1,
    timeoutMs,
    template,
  };
}

function memberConnection(): { apiKey: string; domain: string; apiUrl: string } {
  const domain = process.env.E2B_DOMAIN?.trim();
  const apiUrl = process.env.E2B_API_URL?.trim().replace(/\/$/, "");
  const apiKey = process.env.YZC_E2B_MEMBER_API_KEY?.trim() ?? process.env.E2B_API_KEY?.trim();
  if (!domain || !apiUrl || !apiKey) {
    throw new Error("Set E2B_DOMAIN, E2B_API_URL and optionally YZC_E2B_MEMBER_API_KEY (a second key of the same Team; otherwise E2B_API_KEY is reused).");
  }
  return { apiKey, domain, apiUrl };
}

function emptyNetwork() {
  return { denied: [] as string[], headers: {} as Record<string, Record<string, string>>, paths: {} as Record<string, never> };
}

/** `commands.run` rejects with CommandExitError on non-zero exits; resolve to the exit code instead. */
async function curlExitCode(instance: { commands: { run(command: string): Promise<{ exitCode: number }> } }, url: string): Promise<number> {
  try {
    return (await instance.commands.run(`curl -sI --max-time 10 ${url}`)).exitCode;
  } catch (error) {
    if (error instanceof CommandExitError) return error.exitCode;
    throw error;
  }
}

// Client-side curl diagnostics cannot observe headers rewritten downstream by the egress proxy.
const echoHost = "httpbin.org";
async function echoedProbe(sandbox: Sandbox): Promise<string | undefined> {
  const nonce = randomUUID();
  const result = await sandbox.commands.run(
    `curl --noproxy '*' -fsS --max-time 10 -H 'x-yzc-control: ${nonce}' https://${echoHost}/headers?nonce=${nonce}`,
  );
  const { headers } = JSON.parse(result.stdout);
  const values = new Headers(headers);
  if (values.get("x-yzc-control") !== nonce) throw new Error("Invalid or cached echo response");
  return values.get("x-yzc-probe") ?? undefined;
}

async function eventually(operation: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await operation()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`Condition did not hold within ${timeoutMs}ms${lastError ? `: ${String(lastError)}` : ""}`);
}

async function cleanup(operations: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(operations);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/** Snapshots stay in use until every sandbox restored from them is destroyed, so destroy first, then delete. */
async function cleanupSandboxesThenSnapshots(sandboxes: SandboxRef[], snapshots: SnapshotRef[], driver: AliyunE2BDriver): Promise<void> {
  await cleanup(sandboxes.map((sandbox) => driver.destroy(sandbox)));
  await cleanup(snapshots.map((snapshot) => driver.deleteSnapshot(snapshot)));
}

/** Driver argv never expands variables, so resolve $HOME once per sandbox. */
async function homeDirectory(driver: AliyunE2BDriver, sandbox: SandboxRef): Promise<string> {
  const result = await driver.exec(sandbox, { argv: ["sh", "-c", "printf %s \"$HOME\""] });
  expect(result.exitCode).toBe(0);
  const home = result.stdout.trim();
  expect(home).toMatch(/^\//);
  return home;
}

describe.skipIf(process.env.YZC_RUN_ALIYUN_CONTRACT !== "1")("real Aliyun E2B team-mode prerequisites", () => {
  it("a member key connects to a builder-created sandbox and controls its egress", { timeout: 600_000 }, async () => {
    const template = process.env.YZC_ALIYUN_TEMPLATE;
    if (!template) throw new Error("Set YZC_ALIYUN_TEMPLATE to a Snapshot-enabled template with git and mise.");
    const connection = memberConnection();
    const { crossKey } = memberKeyMode();
    console.log(`[team-mode] member connection uses ${connection.apiKey === process.env.E2B_API_KEY?.trim() ? "E2B_API_KEY (same-key mode, not cross-key evidence)" : "YZC_E2B_MEMBER_API_KEY (cross-key)"}; crossKey=${crossKey}`);
    const driver = new AliyunE2BDriver(aliyunBackend(template, 180_000));
    const sandboxes: SandboxRef[] = [];
    try {
      const sandbox = await driver.create(template, { network: emptyNetwork() });
      sandboxes.push(sandbox);

      // 0.1 Connect and execute with the member key.
      const connected = await Sandbox.connect(sandbox.id, { ...connection, timeoutMs: 600_000 });
      expect((await connected.commands.run("true")).exitCode).toBe(0);

      // 0.2 Member-side egress control: cut internet, verify, restore, verify.
      await Sandbox.updateNetwork(sandbox.id, { allowInternetAccess: false, rules: {} }, connection);
      await eventually(async () => (await curlExitCode(connected, "https://example.com")) !== 0);
      await Sandbox.updateNetwork(sandbox.id, { allowInternetAccess: true, rules: {} }, connection);
      await eventually(async () => (await curlExitCode(connected, "https://example.com")) === 0);

      const marker = `yzc-${randomUUID()}`;
      await Sandbox.updateNetwork(sandbox.id, {
        allowInternetAccess: true,
        rules: { [echoHost + ":443"]: [{ transform: { headers: { "x-yzc-probe": marker } } }] },
      }, connection);
      await eventually(async () => await echoedProbe(connected) === marker, 60_000);
      await Sandbox.updateNetwork(sandbox.id, { allowInternetAccess: true, rules: {} }, connection);
      expect(await echoedProbe(connected)).toBeUndefined();
    } finally {
      await cleanup(sandboxes.map((sandbox) => driver.destroy(sandbox)));
    }
  });

  it("retains runtime authentication and permits reconnection after the restoring process exits", { timeout: 600_000 }, async () => {
    const template = process.env.YZC_ALIYUN_TEMPLATE;
    if (!template) throw new Error("Set YZC_ALIYUN_TEMPLATE");
    const config = aliyunBackend(template, 300_000);
    const driver = new AliyunE2BDriver(config);
    const sandboxes: SandboxRef[] = [];
    const snapshots: SnapshotRef[] = [];
    try {
      const base = await driver.create(template, { network: emptyNetwork() });
      sandboxes.push(base);
      const snapshot = await driver.snapshot(base, randomUUID());
      snapshots.push(snapshot);
      await driver.destroy(base);
      sandboxes.pop();

      const marker = `yzc-${randomUUID()}`;
      const script = fileURLToPath(new URL("./detached-client.ts", import.meta.url));
      const child = spawnSync(process.execPath, [
        "--import", "tsx", script, JSON.stringify(config), snapshot.ref, echoHost, marker,
      ], { encoding: "utf8", timeout: 150_000 });
      const id = /^sandbox=(\S+)$/m.exec(child.stdout ?? "")?.[1];
      if (!id) throw new Error("Restoring process returned no sandbox ID");
      sandboxes.push({ id });
      expect(child.status).toBe(0);
      const connection = memberConnection();
      const connected = await Sandbox.connect(id, { ...connection, timeoutMs: 180_000 });
      await eventually(async () => await echoedProbe(connected) === marker, 60_000);
      await Sandbox.updateNetwork(id, { allowInternetAccess: true, rules: {} }, connection);
      expect(await echoedProbe(connected)).toBeUndefined();
    } finally {
      await cleanupSandboxesThenSnapshots(sandboxes, snapshots, driver);
    }
  });

  it("a member key restores a snapshot the builder key took", { timeout: 600_000 }, async () => {
    const template = process.env.YZC_ALIYUN_TEMPLATE;
    if (!template) throw new Error("Set YZC_ALIYUN_TEMPLATE to a Snapshot-enabled template with git and mise.");
    const builder = new AliyunE2BDriver(aliyunBackend(template, 180_000));
    const member = new AliyunE2BDriver(aliyunBackend(template, 180_000, memberKeyMode().envName === "YZC_E2B_MEMBER_API_KEY" ? "env:YZC_E2B_MEMBER_API_KEY" : "env:E2B_API_KEY"));
    const sandboxes: SandboxRef[] = [];
    let snapshot: SnapshotRef | undefined;
    const options = { network: emptyNetwork() };
    try {
      const sandbox = await builder.create(template, options);
      sandboxes.push(sandbox);
      const marker = randomUUID();
      expect((await builder.exec(sandbox, { argv: ["sh", "-c", 'printf "%s" "$1" > "$HOME/.yzc-team-contract" && sync', "sh", marker] })).exitCode).toBe(0);
      const saved = await builder.snapshot(sandbox, marker, `yzc-team-member-restore-${randomUUID().slice(0, 8)}`);
      snapshot = { ref: saved.ref };
      await builder.destroy(sandbox);
      sandboxes.pop();

      const restored = await member.restore(snapshot, options);
      sandboxes.push(restored);
      expect((await member.exec(restored, { argv: ["sh", "-c", "cat \"$HOME/.yzc-team-contract\""] })).stdout.trim()).toBe(marker);
    } finally {
      await cleanupSandboxesThenSnapshots(sandboxes, snapshot ? [snapshot] : [], builder);
    }
  });

  it("the scheduled build cycle: restore head, incremental prepare, snapshot, member restore", { timeout: 1_200_000 }, async () => {
    const template = process.env.YZC_ALIYUN_TEMPLATE;
    if (!template) throw new Error("Set YZC_ALIYUN_TEMPLATE to a Snapshot-enabled template with git and mise.");
    const builder = new AliyunE2BDriver(aliyunBackend(template, 300_000));
    const member = new AliyunE2BDriver(aliyunBackend(template, 300_000, memberKeyMode().envName === "YZC_E2B_MEMBER_API_KEY" ? "env:YZC_E2B_MEMBER_API_KEY" : "env:E2B_API_KEY"));
    const sandboxes: SandboxRef[] = [];
    const snapshots: SnapshotRef[] = [];
    const options = { network: emptyNetwork() };
    const seconds = (from: number) => `${((Date.now() - from) / 1000).toFixed(1)}s`;
    try {
      // Clean prepare from the template.
      const cleanStarted = Date.now();
      const first = await builder.create(template, options);
      sandboxes.push(first);
      const home = await homeDirectory(builder, first);
      const workspace = `${home}/workspaces/team-cycle`;
      expect((await builder.exec(first, { argv: ["git", "clone", "--", contractRepo, workspace] })).exitCode).toBe(0);
      const branch = (await builder.exec(first, { argv: ["sh", "-c", `git -C "${workspace}" symbolic-ref --short HEAD`] })).stdout.trim();
      expect(branch).toMatch(/^[\w.-]+$/);
      expect((await builder.exec(first, { argv: ["sh", "-c", `printf "[tasks.prepare]\\nrun = \\"touch .yzc-prepare-marker\\"\\n" > "${workspace}/mise.toml"`] })).exitCode).toBe(0);
      expect((await builder.exec(first, { argv: ["mise", "--yes", "trust"], cwd: workspace })).exitCode).toBe(0);
      expect((await builder.exec(first, { argv: ["mise", "install"], cwd: workspace })).exitCode).toBe(0);
      for (const pass of [1, 2]) {
        const result = await builder.exec(first, { argv: ["mise", "run", "prepare"], cwd: workspace });
        expect(result.exitCode, `prepare pass ${pass}`).toBe(0);
      }
      const head = await builder.snapshot(first, "team-cycle-head", "yzc-team-cycle-head");
      snapshots.push(head);
      await builder.destroy(first);
      sandboxes.pop();
      console.log(`[team-cycle] clean prepare + snapshot: ${seconds(cleanStarted)}`);

      // Scheduled incremental build from the head snapshot.
      const incrementalStarted = Date.now();
      const second = await builder.restore(head, options);
      sandboxes.push(second);
      expect((await builder.exec(second, { argv: ["git", "-C", workspace, "fetch", "--prune", "origin"] })).exitCode).toBe(0);
      expect((await builder.exec(second, { argv: ["git", "-C", workspace, "checkout", branch] })).exitCode).toBe(0);
      expect((await builder.exec(second, { argv: ["git", "-C", workspace, "reset", "--hard", `origin/${branch}`] })).exitCode).toBe(0);
      expect((await builder.exec(second, { argv: ["mise", "install"], cwd: workspace })).exitCode).toBe(0);
      for (const pass of [1, 2]) {
        const result = await builder.exec(second, { argv: ["mise", "run", "prepare"], cwd: workspace });
        expect(result.exitCode, `prepare pass ${pass}`).toBe(0);
      }
      const head2 = await builder.snapshot(second, "team-cycle-head-2", "yzc-team-cycle-head-2");
      snapshots.push(head2);
      await builder.destroy(second);
      sandboxes.pop();
      console.log(`[team-cycle] incremental prepare + snapshot: ${seconds(incrementalStarted)}`);

      // Member restore of the fresh head.
      const memberStarted = Date.now();
      const delivered = await member.restore(head2, options);
      sandboxes.push(delivered);
      expect((await member.exec(delivered, { argv: ["test", "-f", `${workspace}/.yzc-prepare-marker`] })).exitCode).toBe(0);
      const commit = await member.exec(delivered, { argv: ["git", "-C", workspace, "rev-parse", "HEAD"] });
      expect(commit.exitCode).toBe(0);
      console.log(`[team-cycle] member restore + verify: ${seconds(memberStarted)}; commit ${commit.stdout.trim().slice(0, 12)}`);
    } finally {
      await cleanupSandboxesThenSnapshots(sandboxes, snapshots, builder);
    }
  });
});
