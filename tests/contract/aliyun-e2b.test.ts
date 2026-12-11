import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AliyunE2BDriver } from "../../src/backends/e2b/aliyun.js";
import type { AliyunBackendSpec } from "../../src/config/schema.js";
import type { SandboxRef, SnapshotRef } from "../../src/backends/types.js";

/** An existing template consumes only its ID; the endpoint must still match the region. */
function aliyunBackend(template: string, timeoutMs: number): AliyunBackendSpec {
  return {
    provider: "aliyun",
    region: process.env.YZC_ALIYUN_REGION ?? "cn-beijing",
    teamId: process.env.YZC_ALIYUN_TEAM_ID ?? "unspecified",
    apiKey: "env:E2B_API_KEY",
    aliyunAccessKeyId: "env:ALIBABA_CLOUD_ACCESS_KEY_ID",
    aliyunAccessKeySecret: "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET",
    concurrency: 1,
    timeoutMs,
    template,
  };
}

describe.skipIf(process.env.YZC_RUN_ALIYUN_CONTRACT !== "1")("real Aliyun E2B snapshot contract", () => {
  it("creates, checkpoints, restores independently and cleans up", async () => {
    const template = process.env.YZC_ALIYUN_TEMPLATE;
    if (!template) throw new Error("Set YZC_ALIYUN_TEMPLATE to a Snapshot-enabled template with git and mise.");
    const driver = new AliyunE2BDriver(aliyunBackend(template, 180_000));
    const options = { network: { denied: [], headers: {}, paths: {} } };
    const sandboxes: SandboxRef[] = [];
    let snapshot: SnapshotRef | undefined;
    try {
      const sandbox = await driver.create(template, options);
      sandboxes.push(sandbox);
      expect((await driver.exec(sandbox, { argv: ["git", "--version"] })).exitCode).toBe(0);
      expect((await driver.exec(sandbox, { argv: ["mise", "--version"] })).exitCode).toBe(0);
      const marker = randomUUID();
      expect((await driver.exec(sandbox, { argv: ["sh", "-c", 'printf "%s" "$1" > "$HOME/.yzc-contract" && sync', "sh", marker] })).exitCode).toBe(0);
      snapshot = await driver.snapshot(sandbox, marker);
      expect((await driver.exec(sandbox, { argv: ["true"] })).exitCode).toBe(0);
      await driver.destroy(sandbox);
      sandboxes.pop();

      const restored = await driver.restore(snapshot, options);
      sandboxes.push(restored);
      expect((await driver.exec(restored, { argv: ["sh", "-c", 'cat "$HOME/.yzc-contract"'] })).stdout.trim()).toBe(marker);
    } finally {
      const cleanups = await Promise.allSettled([
        ...sandboxes.map((sandbox) => driver.destroy(sandbox)),
        ...(snapshot ? [driver.deleteSnapshot(snapshot)] : []),
      ]);
      for (const cleanup of cleanups) if (cleanup.status === "rejected") throw cleanup.reason;
    }
  }, 180_000);
});
