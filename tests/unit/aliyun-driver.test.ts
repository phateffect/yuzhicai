import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { AliyunE2BDriver } from "../../src/backends/e2b/aliyun.js";
import { parseConfig, type AliyunBackendSpec, type AliyunTemplateSpec } from "../../src/config/schema.js";

const network = { denied: [], headers: {}, paths: {} };
const options = { network };
const env = {
  E2B_API_KEY: "test-key",
  E2B_API_URL: "https://api.cn-beijing.sandbox.aliyuncs.com",
  E2B_DOMAIN: "cn-beijing.sandbox.aliyuncs.com",
};

function vpcTemplate(internetAccess = true): AliyunTemplateSpec {
  return {
    region: "cn-beijing", teamId: "team-test",
    accessKeyId: "env:ALIBABA_CLOUD_ACCESS_KEY_ID", accessKeySecret: "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET",
    cpu: 2, memoryGiB: 8, diskGiB: 15, buildTimeoutMs: 1_200_000, internetAccess,
    vpcId: "vpc-a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a",
  };
}

function fixture() {
  const spec = parseConfig({
    backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
  }).backend as AliyunBackendSpec;
  const sandbox = {
    sandboxId: "vm-1",
    createSnapshot: vi.fn().mockResolvedValue({ snapshotId: "snapshot-1" }),
    updateNetwork: vi.fn().mockResolvedValue(undefined),
    commands: { run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" }) },
  };
  const sdk = {
    connect: vi.fn().mockResolvedValue(sandbox),
    create: vi.fn().mockResolvedValue(sandbox),
    kill: vi.fn().mockResolvedValue(true),
    deleteSnapshot: vi.fn().mockResolvedValue(true),
  };
  return { driver: new AliyunE2BDriver(spec, env, sdk), sdk, sandbox, spec };
}

describe("Aliyun E2B", () => {
  it("redacts credentials split across stdout and stderr chunks independently", async () => {
    const { driver, sandbox } = fixture();
    const secret = "synthetic-token";
    const ref = await driver.create("coding-base", {
      network: { ...network, headers: { "example.test": { "X-Token": secret } } },
    });
    let out = "", err = "";
    const stdout = new Writable({ write(chunk, _encoding, done) { out += chunk.toString(); done(); } });
    const stderr = new Writable({ write(chunk, _encoding, done) { err += chunk.toString(); done(); } });
    sandbox.commands.run.mockImplementation(async (_shell, callbacks) => {
      callbacks.onStdout("out synthetic-");
      expect(out).toBe("out ");
      callbacks.onStderr("err synt");
      callbacks.onStdout("token synth");
      callbacks.onStderr("hetic-token!");
      return { exitCode: 0, stdout: "out synthetic-token synth", stderr: "err synthetic-token!" };
    });
    await driver.exec(ref, { argv: ["test"], stdout, stderr });
    expect(out).toBe("out [REDACTED] synth");
    expect(err).toBe("err [REDACTED]!");
  });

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

  it("replaces the credentials of a live sandbox: clear first, then apply the runtime phase", async () => {
    const { driver, sandbox } = fixture();
    const controller = new AbortController();
    const ref = await driver.create("coding-base", { network: {
      ...network, headers: { "git.example.com": { Authorization: "Basic prepare-value" } },
    } });
    await driver.applyNetwork(ref, {
      ...network, headers: { "nexus.example.com": { Authorization: "Basic runtime-value" } },
    }, controller.signal);
    const runtimeRule = [{ transform: { headers: { Authorization: "Basic runtime-value" } } }];
    expect(sandbox.updateNetwork).toHaveBeenCalledTimes(2);
    expect(sandbox.updateNetwork).toHaveBeenNthCalledWith(1, { allowInternetAccess: true, rules: {} }, { signal: controller.signal });
    expect(sandbox.updateNetwork).toHaveBeenNthCalledWith(2, { allowInternetAccess: true, rules: { "nexus.example.com:443": runtimeRule } }, { signal: controller.signal });
    // The sandbox now carries runtime credentials, so a later snapshot clears those.
    await driver.snapshot(ref, "local-id");
    expect(sandbox.updateNetwork).toHaveBeenNthCalledWith(3, { allowInternetAccess: true, rules: {} });
    expect(sandbox.createSnapshot).toHaveBeenCalledTimes(1);
  });

  it("only clears when the runtime phase has no credentials", async () => {
    const { driver, sandbox } = fixture();
    const ref = await driver.create("coding-base", { network: {
      ...network, headers: { "git.example.com": { Authorization: "Basic prepare-value" } },
    } });
    await driver.applyNetwork(ref, { ...network, headers: {} });
    expect(sandbox.updateNetwork).toHaveBeenCalledTimes(1);
    expect(sandbox.updateNetwork).toHaveBeenLastCalledWith({ allowInternetAccess: true, rules: {} }, {});
    // Without credentials there is nothing to clear before a snapshot.
    await driver.snapshot(ref, "local-id");
    expect(sandbox.updateNetwork).toHaveBeenCalledTimes(1);
  });

  it("keeps internet disabled when updating an unrestricted VPC profile", async () => {
    const { sdk, sandbox, spec } = fixture();
    const driver = new AliyunE2BDriver(spec, env, sdk, {
      template: vpcTemplate(false), ensure: vi.fn(),
    });
    const credentials = { ...network, headers: { "git.example.com": { Authorization: "Basic fixture" } } };
    const ref = await driver.restore({ ref: "snapshot-1" }, { network: credentials });
    await driver.snapshot(ref, "local-id");
    await driver.applyNetwork(ref, network);
    expect(sandbox.updateNetwork).toHaveBeenNthCalledWith(1, { allowInternetAccess: false, rules: {} });
    expect(sandbox.updateNetwork).toHaveBeenNthCalledWith(2, { allowInternetAccess: false, rules: {} }, {});
  });

  it("applies the host rules of the runtime profile and redacts both phases when the update fails", async () => {
    const { sdk, sandbox, spec } = fixture();
    const driver = new AliyunE2BDriver(spec, env, sdk, {
      template: vpcTemplate(true), ensure: vi.fn().mockResolvedValue({ alias: "2c8g", templateId: "tmpl-vpc" }),
    });
    const ref = await driver.create("2c8g", { network: {
      ...network, allowed: ["git.example.com"], headers: { "git.example.com": { Authorization: "Basic prepare-value" } },
    } });
    sandbox.updateNetwork.mockRejectedValueOnce(new Error("provider rejected Basic runtime-value after Basic prepare-value"));
    await expect(driver.applyNetwork(ref, {
      ...network, allowed: ["nexus.example.com"], headers: { "nexus.example.com": { Authorization: "Basic runtime-value" } },
    })).rejects.toThrow("provider rejected [REDACTED] after [REDACTED]");
    expect(sdk.create).toHaveBeenLastCalledWith("tmpl-vpc", expect.objectContaining({
      allowInternetAccess: false, network: expect.objectContaining({ allowOut: ["git.example.com"] }),
    }));
    expect(sandbox.updateNetwork).toHaveBeenLastCalledWith({ allowInternetAccess: false, allowOut: ["nexus.example.com"], rules: {} }, {});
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
    const driver = new AliyunE2BDriver(spec, env, sdk, {
      template: vpcTemplate(false),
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
    const driver = new AliyunE2BDriver(spec, env, sdk, { template: vpcTemplate(true), ensure });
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

  it("rejects unrelated or cross-region endpoints before transmitting an API key", async () => {
    const { sdk, spec } = fixture();
    const driver = new AliyunE2BDriver(spec, { ...env, E2B_API_URL: "https://api.example.com" }, sdk);
    await expect(driver.create("coding-base", options)).rejects.toThrow(/endpoint/i);
    const otherRegion = new AliyunE2BDriver(spec, {
      ...env, E2B_DOMAIN: "cn-shanghai.sandbox.aliyuncs.com", E2B_API_URL: "https://api.cn-shanghai.sandbox.aliyuncs.com",
    }, sdk);
    await expect(otherRegion.create("coding-base", options)).rejects.toThrow(/region cn-beijing/);
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it("reports host network policy only for a managed VPC template and fails closed without a declaration", async () => {
    const { sdk, spec } = fixture();
    const driver = new AliyunE2BDriver(spec, env, sdk);
    expect(driver.capabilities()).toMatchObject({ hostNetworkPolicy: false, detachedSandbox: false, pty: false });
    expect(new AliyunE2BDriver(spec, env, sdk, { template: vpcTemplate(), ensure: vi.fn() }).capabilities().hostNetworkPolicy).toBe(true);
    expect(() => driver.buildTemplate()).toThrow(/\[backend\.template\]/);
  });
});

it("releases a local attachment without killing the transferred sandbox", async () => {
  const { driver, sdk } = fixture();
  const ref = await driver.create("coding-base", options);
  driver.release(ref);
  await expect(driver.exec(ref, { argv: ["true"] })).rejects.toThrow();
  expect(sdk.kill).not.toHaveBeenCalled();
  await driver.connect(ref);
  const [id, connection] = sdk.connect.mock.calls[0]!;
  expect(id).toBe(ref.id);
  expect(connection.apiKey).toBe(env.E2B_API_KEY);
});

it("kills the non-PTY stdin command when the driver is cancelled", async () => {
  const { driver, sandbox } = fixture();
  const ref = await driver.connect({ id: "vm-1" });
  const controller = new AbortController();
  const kill = vi.fn().mockResolvedValue(true);
  sandbox.commands.run.mockResolvedValue({
    sendStdin: async () => controller.abort(), closeStdin: async () => {},
    wait: () => new Promise(() => {}), kill,
  });
  await expect(driver.exec(ref, {
    argv: ["bash", "-s"], stdin: Readable.from(["hello"]), signal: controller.signal,
  })).rejects.toThrow();
  expect(kill).toHaveBeenCalledOnce();
});

it("cancels the remote command on failed stdin delivery", async () => {
  const { driver, sandbox } = fixture();
  const ref = await driver.connect({ id: "vm-1" });
  const kill = vi.fn().mockResolvedValue(true);
  sandbox.commands.run.mockResolvedValue({
    sendStdin: async () => { throw Error("lost"); },
    wait: () => new Promise(() => {}), kill,
  });
  await expect(driver.exec(ref, { argv: ["bash", "-s"], stdin: Readable.from(["hello"]) })).rejects.toThrow();
  expect(kill).toHaveBeenCalledOnce();
});
