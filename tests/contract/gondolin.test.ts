import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { accessSync, constants } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { GondolinBackendSpec, NetworkProfile } from "../../src/config/schema.js";
import { GondolinDriver } from "../../src/backends/gondolin/driver.js";
import { resolveNetworkProfile } from "../../src/network/profiles.js";
import type { SandboxRef } from "../../src/backends/types.js";

const enabled = process.env.YZC_RUN_GONDOLIN_CONTRACT === "1";
if (!enabled) console.warn("BLOCKED: real Gondolin contracts were not requested; set YZC_RUN_GONDOLIN_CONTRACT=1 to run them.");

function checkPrerequisites(vmm: "krun" | "qemu"): void {
  if (vmm === "krun") {
    try {
      accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
    } catch {
      throw new Error("BLOCKED: krun requires read/write /dev/kvm on this Linux host");
    }
  }
  if (vmm === "qemu") {
    const binary = process.arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
    const result = spawnSync(binary, ["--version"], { stdio: "ignore" });
    if (result.status !== 0) throw new Error(`BLOCKED: ${binary} is required for the QEMU contract`);
  }
}

function backend(vmm: "krun" | "qemu"): GondolinBackendSpec {
  return {
    driver: "gondolin",
    template: process.env.YZC_GONDOLIN_TEMPLATE ?? "alpine-base:latest",
    concurrency: 1,
    vmm,
    memory: "2G",
    cpus: 2,
    rootfsSize: "4G",
    startTimeoutMs: 180_000,
  };
}

function network(secretName: string, host: string): NetworkProfile {
  return {
    allowed: [host],
    allowedInternal: [host],
    denied: [],
    headers: { [host]: { Authorization: `env:${secretName}` } },
    paths: {},
  };
}

function contractHost(): string {
  if (process.env.YZC_CONTRACT_HOST) return process.env.YZC_CONTRACT_HOST;
  const addresses = Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
  const host = addresses.find((address) => address === "172.17.0.1") ?? addresses[0];
  if (!host) throw new Error("BLOCKED: no non-loopback IPv4 address is available for the contract server");
  return host;
}

async function listen(server: Server, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

describe.skipIf(!enabled)("real Gondolin Provider contracts", () => {
  for (const vmm of ["krun", "qemu"] as const) {
    it(`${vmm}: create, authenticate, checkpoint, rotate, isolate and clean up`, async () => {
      checkPrerequisites(vmm);
      const directory = await mkdtemp(join(tmpdir(), `yzc-gondolin-${vmm}-`));
      const snapshotRef = { ref: join(directory, "prepared.qcow2") };
      const receivedAuthorization: Array<string | undefined> = [];
      const server = createServer((request, response) => {
        receivedAuthorization.push(request.headers.authorization);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true }));
      });
      const host = contractHost();
      const port = await listen(server, host);
      const driver = new GondolinDriver(backend(vmm), directory);
      const sandboxes: SandboxRef[] = [];
      const oldCanary = `old-contract-${crypto.randomUUID()}`;
      const newCanary = `new-contract-${crypto.randomUUID()}`;
      const env = { OLD_CANARY: `Bearer ${oldCanary}`, NEW_CANARY: `Bearer ${newCanary}` };
      let source: SandboxRef | undefined;

      try {
        source = await driver.create(backend(vmm).template, {
          network: resolveNetworkProfile(network("OLD_CANARY", host), env),
          sessionLabel: `yzc-contract-${vmm}`,
        });
        sandboxes.push(source);
        const environment = await driver.exec(source, { argv: ["sh", "-lc", "env"] });
        expect(environment.stdout).not.toContain(oldCanary);
        expect(environment.stdout).not.toContain(newCanary);

        const authenticated = await driver.exec(source, { argv: ["curl", "--noproxy", "*", "-sS", "-f", `http://${host}:${port}/initial`] });
        expect(authenticated.exitCode, authenticated.stderr).toBe(0);
        expect(receivedAuthorization.at(-1)).toBe(`Bearer ${oldCanary}`);

        expect((await driver.exec(source, { argv: ["sh", "-lc", "printf base > /root/yzc-contract && sync"] })).exitCode).toBe(0);
        expect((await driver.snapshot(source, "prepared")).ref).toBe(snapshotRef.ref);
        const snapshotBytes = await readFile(snapshotRef.ref);
        expect(snapshotBytes.includes(Buffer.from(oldCanary))).toBe(false);
        expect(snapshotBytes.includes(Buffer.from(newCanary))).toBe(false);

        const restoredOptions = { network: resolveNetworkProfile(network("NEW_CANARY", host), env) };
        const first = await driver.restore(snapshotRef, restoredOptions);
        const second = await driver.restore(snapshotRef, restoredOptions);
        sandboxes.push(first, second);
        expect((await driver.exec(first, { argv: ["cat", "/root/yzc-contract"] })).stdout).toBe("base");
        expect((await driver.exec(second, { argv: ["cat", "/root/yzc-contract"] })).stdout).toBe("base");

        await driver.exec(first, { argv: ["sh", "-lc", "printf changed > /root/yzc-contract"] });
        expect((await driver.exec(first, { argv: ["cat", "/root/yzc-contract"] })).stdout).toBe("changed");
        expect((await driver.exec(second, { argv: ["cat", "/root/yzc-contract"] })).stdout).toBe("base");

        await driver.exec(first, { argv: ["curl", "--noproxy", "*", "-sS", "-f", `http://${host}:${port}/rotated`] });
        expect(receivedAuthorization.at(-1)).toBe(`Bearer ${newCanary}`);
        expect(receivedAuthorization).not.toContain(`Bearer ${newCanary}${oldCanary}`);
        const rotatedEnvironment = await driver.exec(first, { argv: ["sh", "-lc", "env"] });
        expect(rotatedEnvironment.stdout).not.toContain(oldCanary);
        expect(rotatedEnvironment.stdout).not.toContain(newCanary);
      } finally {
        for (const sandbox of sandboxes.reverse()) await driver.destroy(sandbox).catch(() => undefined);
        await driver.deleteSnapshot(snapshotRef).catch(() => undefined);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    }, 300_000);
  }
});
