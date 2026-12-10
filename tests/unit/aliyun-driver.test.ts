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
    updateNetwork: vi.fn().mockResolvedValue(undefined),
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
    const withEnv = { ...options, env: { NO_PROXY: "localhost" } };
    const source = await driver.create("coding-base", withEnv);
    const saved = await driver.snapshot(source, "local-id");
    expect(saved.ref).toBe("snapshot-1");
    expect(Date.parse(saved.expiresAt!)).toBeGreaterThan(Date.now());
    expect(sandbox.createSnapshot).toHaveBeenCalledWith(expect.objectContaining({ name: "yzc-local-id" }));
    await driver.restore(saved, withEnv);
    expect(sdk.create).toHaveBeenNthCalledWith(1, "coding-base", expect.objectContaining({
      apiKey: env.E2B_API_KEY, apiUrl: env.E2B_API_URL, domain: env.E2B_DOMAIN, envs: withEnv.env,
    }));
    expect(sdk.create).toHaveBeenNthCalledWith(2, "snapshot-1", expect.objectContaining({ domain: env.E2B_DOMAIN }));
    expect(sdk.create.mock.calls[1]?.[1]).not.toHaveProperty("envs");
    await driver.destroy(source);
    await driver.deleteSnapshot(saved);
    expect(sdk.kill).toHaveBeenCalledWith(source.id, expect.anything());
    expect(sdk.deleteSnapshot).toHaveBeenCalledWith(saved.ref, expect.anything());
  });

  it("uses a project-qualified provider snapshot name when supplied", async () => {
    const { driver, sandbox } = fixture();
    const source = await driver.create("coding-base", options);
    await driver.snapshot(source, "local-id", "kt-mixer-local-id");
    expect(sandbox.createSnapshot).toHaveBeenCalledWith(expect.objectContaining({ name: "kt-mixer-local-id" }));
  });

  it("uses host-scoped HTTPS injection and removes it before snapshotting", async () => {
    const { driver, sdk, sandbox } = fixture();
    const credentials = { ...network, headers: { "git.example.com": { Authorization: "Basic first-value" } } };
    const ref = await driver.create("coding-base", { network: credentials });
    expect(sdk.create).toHaveBeenCalledWith("coding-base", expect.objectContaining({
      network: { allowPublicTraffic: false, rules: { "git.example.com:443": [
        { transform: { headers: { Authorization: "Basic first-value" } } },
      ] } },
    }));
    const snapshot = await driver.snapshot(ref, "local-id");
    expect(sandbox.updateNetwork).toHaveBeenCalledWith({ allowInternetAccess: true, rules: {} });
    expect(sandbox.updateNetwork.mock.invocationCallOrder[0]).toBeLessThan(sandbox.createSnapshot.mock.invocationCallOrder[0]!);
    await driver.restore(snapshot, { network: { ...credentials, headers: {
      "git.example.com": { Authorization: "Basic rotated-value" },
    } } });
    expect(JSON.stringify(sdk.create.mock.calls[1])).toContain("Basic rotated-value");
    expect(JSON.stringify(sdk.create.mock.calls[1])).not.toContain("Basic first-value");
  });

  it("blocks snapshots if clearing the egress credentials fails", async () => {
    const { driver, sandbox } = fixture();
    const ref = await driver.create("coding-base", { network: {
      ...network, headers: { "git.example.com": { Authorization: "Basic test-secret" } },
    } });
    sandbox.updateNetwork.mockRejectedValueOnce(new Error("provider rejected Basic test-secret"));
    await expect(driver.snapshot(ref, "local-id")).rejects.toThrow("provider rejected [REDACTED]");
    expect(sandbox.createSnapshot).not.toHaveBeenCalled();
  });

  it("only omits the credential rule port when the backend opts into host matching", async () => {
    const { sdk, spec } = fixture();
    const driver = new AliyunE2BDriver({ ...spec, headerInjection: "host" }, env, sdk);
    await driver.create("coding-base", { network: {
      ...network, headers: { "git.example.com": { Authorization: "Basic fixture" } },
    } });
    expect(sdk.create).toHaveBeenCalledWith("coding-base", expect.objectContaining({ network: {
      allowPublicTraffic: false, rules: { "git.example.com": [{ transform: { headers: { Authorization: "Basic fixture" } } }] },
    } }));
  });

  it("rejects unsupported path rules before creating a sandbox", async () => {
    const { driver, sdk } = fixture();
    await expect(driver.create("coding-base", { network: {
      ...network, paths: { "example.com": { allow: ["/git"], deny: [] } },
    } })).rejects.toThrow(/path rules/i);
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it("preserves argv boundaries through the provider's shell interface", async () => {
    const { driver, sandbox } = fixture();
    const ref = await driver.create("coding-base", options);
    await driver.exec(ref, { argv: ["printf", "%s", "a'b $HOME"], cwd: "/workspace/app", env: { NO_PROXY: "git.example.test" } });
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "exec env -- 'printf' '%s' 'a'\"'\"'b $HOME'",
      expect.objectContaining({ cwd: "/workspace/app", envs: { NO_PROXY: "git.example.test" } }),
    );
  });

  it("leaves egress to the managed VPC when the profile is empty", async () => {
    const { sdk, spec } = fixture();
    const build = {
      region: "cn-beijing", teamId: "team-test", cpu: 2, memoryGiB: 8, diskGiB: 15, buildTimeoutMs: 1_200_000, internetAccess: false,
      vpc: { id: "vpc-a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a" },
    };
    const driver = new AliyunE2BDriver({ ...spec, build }, env, sdk, {
      ensure: vi.fn().mockResolvedValue({ alias: "2c8g", templateId: "tmpl-vpc" }),
    });
    await driver.create("2c8g", options);
    await driver.restore({ ref: "snapshot-vpc" }, options);
    for (const [, createOptions] of sdk.create.mock.calls) {
      expect(createOptions.network).toEqual({ allowPublicTraffic: false });
      expect(createOptions).not.toHaveProperty("allowInternetAccess");
    }
  });

  it("builds before a cold start, restores by snapshot ID and restricts VPC egress", async () => {
    const { sdk, spec } = fixture();
    const ensure = vi.fn().mockResolvedValue({ alias: "2c8g", templateId: "tmpl-vpc" });
    const build = {
      region: "cn-beijing", teamId: "team-test", cpu: 2, memoryGiB: 8, diskGiB: 15, buildTimeoutMs: 1_200_000, internetAccess: true,
      vpc: { id: "vpc-a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a" },
    };
    const driver = new AliyunE2BDriver({ ...spec, build }, env, sdk, { ensure });
    const vpcOptions = { network: {
      ...network, allowed: ["git.example.com", "blocked.example.com"], denied: ["blocked.example.com"],
    } };
    await expect(driver.create("2c8g", vpcOptions)).resolves.toMatchObject({ templateRef: "tmpl-vpc" });
    await driver.restore({ ref: "opaque-snapshot-id" }, vpcOptions);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(ensure).toHaveBeenNthCalledWith(1, undefined);
    await driver.buildTemplate(undefined, "2c8g");
    expect(ensure).toHaveBeenNthCalledWith(2, undefined, "2c8g", { rebuild: true });
    const egress = {
      allowInternetAccess: false,
      network: { allowPublicTraffic: false, allowOut: ["git.example.com"] },
    };
    expect(sdk.create).toHaveBeenNthCalledWith(1, "tmpl-vpc", expect.objectContaining(egress));
    expect(sdk.create).toHaveBeenNthCalledWith(2, "opaque-snapshot-id", expect.objectContaining(egress));
  });

  it("rejects unrelated endpoints before transmitting an API key", async () => {
    const { sdk, spec } = fixture();
    const driver = new AliyunE2BDriver(spec, { ...env, E2B_API_URL: "https://api.example.com" }, sdk);
    await expect(driver.create("coding-base", options)).rejects.toThrow(/endpoint/i);
    expect(sdk.create).not.toHaveBeenCalled();
  });
});
