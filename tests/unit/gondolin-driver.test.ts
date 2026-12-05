import { describe, expect, it, vi } from "vitest";
import type { BackendSpec } from "../../src/config/schema.js";
import { GondolinDriver, type GondolinSdk, type VmLike } from "../../src/backends/gondolin/driver.js";
import type { CompiledNetworkProfile } from "../../src/backends/gondolin/network.js";

function config(vmm: "krun" | "qemu" = "krun"): BackendSpec {
  return {
    driver: "gondolin", template: "alpine-base:latest", concurrency: 3, vmm,
    memory: "3G", cpus: 4, rootfsSize: "9G", startTimeoutMs: 45_000,
  };
}

function network(): CompiledNetworkProfile {
  return {
    httpHooks: { marker: "current-network" } as unknown as CompiledNetworkProfile["httpHooks"],
    env: { YZC_HEADER_0: "placeholder" },
    placeholders: ["placeholder"],
    secretValues: ["secret"],
    egressAllowlist: null,
    injectHeaders: () => undefined,
  };
}

function vm(id = "vm-1"): VmLike & { calls: unknown[][]; closed: boolean } {
  const calls: unknown[][] = [];
  return {
    id,
    calls,
    closed: false,
    start: async () => { calls.push(["start"]); },
    close: async () => { calls.push(["close"]); },
    exec: (argv: string[], options?: { cwd?: string }) => {
      calls.push(["exec", argv, options]);
      return Promise.resolve({ exitCode: 0, stdout: "ok\n", stderr: "" });
    },
    checkpoint: async (path: string) => {
      calls.push(["checkpoint", path]);
      return { path };
    },
  };
}

function sdkDouble() {
  const calls: Array<{ method: string; value?: unknown }> = [];
  const activeVm = vm();
  const resumedVm = vm("vm-2");
  const checkpoint = {
    delete: () => { calls.push({ method: "delete" }); },
    toJSON: () => ({ version: 1 as const, name: "snap", diskFile: "snap.qcow2", createdAt: "2026-12-04T03:00:00Z", guestAssetBuildId: "image-1", createdWithVmm: "krun" as const }),
    resume: async (options: unknown) => {
      calls.push({ method: "resume", value: options });
      return resumedVm;
    },
  };
  const sdk: GondolinSdk = {
    create: async (options) => {
      calls.push({ method: "create", value: options });
      return activeVm;
    },
    load: (path) => {
      calls.push({ method: "load", value: path });
      return checkpoint;
    },
    findSession: async () => null,
  };
  return { sdk, calls, activeVm, resumedVm };
}

describe("GondolinDriver", () => {
  it.each(["krun", "qemu"] as const)("creates a %s VM with explicit SDK options", async (vmm) => {
    const double = sdkDouble();
    const driver = new GondolinDriver(config(vmm), double.sdk);
    const sandbox = await driver.create("alpine-base:latest", { network: network() });
    expect(sandbox.id).toBe("vm-1");
    const options = double.calls[0]?.value as Record<string, unknown>;
    expect(options).toMatchObject({
      memory: "3G", cpus: 4, tmpfs: {}, env: { YZC_HEADER_0: "placeholder" },
      rootfs: { size: "9G" }, startTimeoutMs: 45_000,
      sandbox: { imagePath: "alpine-base:latest", vmm },
    });
    expect(options.httpHooks).toEqual({ marker: "current-network" });
    expect(double.activeVm.calls).toContainEqual(["start"]);
  });

  it("restores from a fresh disk checkpoint with current network options", async () => {
    const double = sdkDouble();
    const driver = new GondolinDriver(config(), double.sdk);
    const currentNetwork = network();
    await driver.restore({ ref: "/state/snap.qcow2" }, { network: currentNetwork });
    expect(double.calls.map(({ method }) => method)).toEqual(["load", "resume"]);
    expect(double.calls[1]?.value).toMatchObject({ httpHooks: currentNetwork.httpHooks, env: currentNetwork.env });
    expect(double.resumedVm.calls).toContainEqual(["start"]);
  });

  it("executes argv through env without shell interpolation", async () => {
    const double = sdkDouble();
    const driver = new GondolinDriver(config(), double.sdk);
    const sandbox = await driver.create("template", { network: network() });
    await driver.exec(sandbox, { argv: ["git", "checkout", "feature/a;echo unsafe"], cwd: "/workspace/app" });
    expect(double.activeVm.calls).toContainEqual([
      "exec", ["/usr/bin/env", "git", "checkout", "feature/a;echo unsafe"], { cwd: "/workspace/app" },
    ]);
  });

  it("exposes the attached provider-native VM and forwards output streams", async () => {
    const double = sdkDouble();
    const driver = new GondolinDriver(config(), double.sdk);
    const sandbox = await driver.create("template", { network: network() });
    const stdout = { write: () => true } as unknown as NodeJS.WritableStream;
    await driver.exec(sandbox, { argv: ["pwd"], stdout });
    expect(driver.native(sandbox)).toBe(double.activeVm);
    expect(double.activeVm.calls).toContainEqual([
      "exec", ["/usr/bin/env", "pwd"], { stdout },
    ]);
  });

  it("uses the native PTY attachment for interactive commands", async () => {
    const double = sdkDouble();
    const attach = vi.fn();
    double.activeVm.exec = () => Object.assign(Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }), { attach });
    const driver = new GondolinDriver(config(), double.sdk);
    const sandbox = await driver.create("template", { network: network() });
    await driver.exec(sandbox, { argv: ["bash"], stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, pty: true });
    expect(attach).toHaveBeenCalledWith(process.stdin, process.stdout, process.stderr);
  });

  it("forgets a checkpointed source and destroys idempotently", async () => {
    const double = sdkDouble();
    const driver = new GondolinDriver(config(), double.sdk);
    const sandbox = await driver.create("template", { network: network() });
    await driver.snapshot(sandbox, "/state/snap.qcow2");
    await driver.destroy(sandbox);
    await driver.destroy(sandbox);
    expect(double.activeVm.calls.filter(([name]) => name === "close")).toHaveLength(0);
    expect(double.activeVm.calls.filter(([name]) => name === "checkpoint")).toHaveLength(1);
  });

  it("deletes and describes a native checkpoint", async () => {
    const double = sdkDouble();
    const driver = new GondolinDriver(config(), double.sdk);
    expect(await driver.describeSnapshot({ ref: "/state/snap.qcow2" })).toMatchObject({
      createdAt: "2026-12-04T03:00:00Z", guestAssetBuildId: "image-1",
    });
    await driver.deleteSnapshot({ ref: "/state/snap.qcow2" });
    expect(double.calls.map(({ method }) => method)).toEqual(["load", "load", "delete"]);
  });

  it("reports verified reconnection and disabled independent-client lifetime", () => {
    const driver = new GondolinDriver(config(), sdkDouble().sdk);
    expect(driver.capabilities()).toMatchObject({
      nativeSnapshot: true,
      nativeHttpEgressHeaderReplacement: true,
      sandboxLifetimeIndependentOfClient: false,
      sandboxReconnection: true,
    });
  });
});
