import { describe, expect, it, vi } from "vitest";
import { AliyunE2BDriver } from "../../src/backends/e2b/aliyun.js";
import { parseConfig } from "../../src/config/schema.js";

const network = { denied: [], headers: {}, paths: {} };
const options = { network };
const env = {
  E2B_API_KEY: "test-key",
  E2B_API_URL: "https://api.cn-beijing.sandbox.aliyuncs.com",
  E2B_DOMAIN: "cn-beijing.sandbox.aliyuncs.com",
};

function fixture() {
  const spec = parseConfig({
    backends: { aliyun: { driver: "e2b", provider: "aliyun", template: "coding-base" } },
  }).backends.aliyun!;
  if (spec.driver !== "e2b") throw new Error("Expected E2B");
  const sandbox = {
    sandboxId: "vm-1",
    createSnapshot: vi.fn().mockResolvedValue({ snapshotId: "snapshot-1" }),
    commands: { run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" }) },
  };
  const sdk = {
    create: vi.fn().mockResolvedValue(sandbox),
    kill: vi.fn().mockResolvedValue(true),
    deleteSnapshot: vi.fn().mockResolvedValue(true),
  };
  return { driver: new AliyunE2BDriver(spec, env, sdk), sdk, sandbox, spec };
}

describe("Aliyun E2B", () => {
  it("creates, snapshots, restores and deletes with the configured provider", async () => {
    const { driver, sdk, sandbox } = fixture();
    const source = await driver.create("coding-base", options);
    const saved = await driver.snapshot(source, "local-id");
    expect(saved.ref).toBe("snapshot-1");
    expect(Date.parse(saved.expiresAt!)).toBeGreaterThan(Date.now());
    expect(sandbox.createSnapshot).toHaveBeenCalledWith(expect.objectContaining({ name: "yzc-local-id" }));
    await driver.restore(saved, options);
    expect(sdk.create).toHaveBeenNthCalledWith(1, "coding-base", expect.objectContaining({
      apiKey: env.E2B_API_KEY, apiUrl: env.E2B_API_URL, domain: env.E2B_DOMAIN,
    }));
    expect(sdk.create).toHaveBeenNthCalledWith(2, "snapshot-1", expect.objectContaining({ domain: env.E2B_DOMAIN }));
    await driver.destroy(source);
    await driver.deleteSnapshot(saved);
    expect(sdk.kill).toHaveBeenCalledWith(source.id, expect.anything());
    expect(sdk.deleteSnapshot).toHaveBeenCalledWith(saved.ref, expect.anything());
  });

  it("rejects policy that has not been verified before creating a sandbox", async () => {
    const { driver, sdk } = fixture();
    await expect(driver.create("coding-base", { network: {
      ...network, headers: { "example.com": { Authorization: "test-secret" } },
    } })).rejects.toThrow(/network profile/i);
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it("preserves argv boundaries through the provider's shell interface", async () => {
    const { driver, sandbox } = fixture();
    const ref = await driver.create("coding-base", options);
    await driver.exec(ref, { argv: ["printf", "%s", "a'b $HOME"], cwd: "/workspace/app" });
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "exec env -- 'printf' '%s' 'a'\"'\"'b $HOME'",
      expect.objectContaining({ cwd: "/workspace/app" }),
    );
  });

  it("rejects unrelated endpoints before transmitting an API key", async () => {
    const { sdk, spec } = fixture();
    const driver = new AliyunE2BDriver(spec, { ...env, E2B_API_URL: "https://api.example.com" }, sdk);
    await expect(driver.create("coding-base", options)).rejects.toThrow(/endpoint/i);
    expect(sdk.create).not.toHaveBeenCalled();
  });
});
