import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findSession } from "@earendil-works/gondolin";
import { describe, expect, it } from "vitest";

const enabled = process.env.YZC_RUN_GONDOLIN_CONTRACT === "1";
const root = fileURLToPath(new URL("../..", import.meta.url));

function run(command: string, args: string[]) {
  return spawnSync(command, args, { cwd: root, env: process.env, encoding: "utf8" });
}

describe.skipIf(!enabled)("Gondolin lifecycle contract", () => {
  it("reconnects while the creator lives and proves the VM stops when it exits", async () => {
    const binary = process.arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
    if (run(binary, ["--version"]).status !== 0) throw new Error(`BLOCKED: ${binary} is required`);
    const directory = await mkdtemp(join(tmpdir(), "yzc-lifetime-"));
    const child = spawn("mise", ["exec", "--", "pnpm", "exec", "tsx", join(root, "tests/contract/fixtures/gondolin-lifetime-child.ts")], {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let exited = false;
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("exit", () => { exited = true; });
    const exitPromise = new Promise<number | null>((resolve) => child.once("exit", resolve));

    try {
      const id = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for VM: ${stderr}`)), 120_000);
        child.stdout.on("data", () => {
          if (stdout.includes("\n")) {
            clearTimeout(timer);
            resolve(stdout.trim());
          }
        });
        child.once("error", reject);
      });
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect((await findSession(id))?.alive).toBe(true);
      const reconnected = run("mise", ["exec", "--", "pnpm", "exec", "gondolin", "exec", "--sock", id, "--", "/bin/cat", "/etc/os-release"]);
      expect(reconnected.status, reconnected.stderr).toBe(0);
      expect(reconnected.stdout).toContain("Alpine");

      expect(await exitPromise, stderr).toBe(0);
      const stoppedSession = await findSession(id);
      expect(stoppedSession?.alive ?? false).toBe(false);
    } finally {
      if (!exited) {
        child.kill("SIGTERM");
        const id = stdout.trim();
        if (id) {
          const stopped = run("mise", ["exec", "--", "pnpm", "exec", "gondolin", "snapshot", id, "--output", join(directory, "cleanup.qcow2")]);
          if (stopped.status !== 0) console.warn(`Lifetime cleanup failed: ${stopped.stderr}`);
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});
