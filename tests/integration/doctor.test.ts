import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { runDoctor } from "../../src/cli/doctor.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let db: AppDatabase;
let backend: FakeBackend;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-doctor-"));
  db = createDatabase(":memory:");
  backend = new FakeBackend();
});

afterEach(async () => {
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

const builderConfig = (schedule?: string) => parseConfig({
  backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
  server: { listen: "127.0.0.1:0", token: "env:YZC_SERVER_TOKEN" },
  authorizations: { git: { host: "git.example.test", type: "gitlab", args: { token: "env:GIT_TOKEN" } } },
  projects: { app: {
    repository: "https://git.example.test/team/app.git", enabled: true,
    ...(schedule ? { schedule } : {}),
    snapshot: { authorizations: ["git"], envs: {} }, runtime: { authorizations: [], envs: {} },
  } },
});

const memberConfig = () => parseConfig({
  backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
  server: { url: "http://127.0.0.1:9", token: "env:YZC_SERVER_TOKEN" },
  projects: { app: {
    repository: "https://git.example.test/team/app.git", enabled: true,
    runtime: { authorizations: [], envs: {} },
    snapshot: { authorizations: [], envs: {} },
  } },
});

describe("Node.js minimum version", () => {
  it.each([["23.9.0", "fail"], ["24.0.0", "pass"], ["26.15.0", "pass"]])("checks Node %s", async (version, expected) => {
    const original = Object.getOwnPropertyDescriptor(process.versions, "node")!;
    try {
      Object.defineProperty(process.versions, "node", { ...original, value: version });
      const checks = await runDoctor({ config: builderConfig(), db, backend: () => backend });
      expect(checks.find(check => check.name === "runtime.node")?.status).toBe(expected);
    } finally {
      Object.defineProperty(process.versions, "node", original);
    }
  });
});

describe("runDoctor roles", () => {
  it.each(["sandboxReconnection", "nativeHttpEgressHeaderReplacement"] as const)(
    "warns about independent delivery if %s is unavailable", async capability => {
      const capabilities = backend.capabilities();
      backend.capabilities = () => ({ ...capabilities, [capability]: false });
      const checks = await runDoctor({ config: builderConfig(), db, backend: () => backend });
      expect(checks.find(check => check.name === "backend.detached-sandbox")?.status).toBe("warn");
    },
  );

  it("warns when a builder build interval exceeds the snapshot lifetime", async () => {
    const checks = await runDoctor({ config: builderConfig("14d"), db, backend: () => backend });
    const schedule = checks.find(({ name }) => name === "builder.schedule");
    expect(schedule?.status).toBe("warn");
    expect(schedule?.message).toContain("app");
    const onTime = await runDoctor({ config: builderConfig("1d"), db, backend: () => backend });
    expect(onTime.find(({ name }) => name === "builder.schedule")?.status).toBe("pass");
  });

  it("member mode checks reconnection and server reachability, not template credentials", async () => {
    const config = memberConfig();
    const checks = await runDoctor({ config, db, backend: () => backend, env: {} });
    const names = checks.map(({ name }) => name);
    expect(names).toContain("server.reachable");
    expect(names).not.toContain("builder.schedule");
    expect(names).not.toContain("backend.aliyunAccessKeySecret");
    expect(names).not.toContain("snapshots.expiration");
    // Unreachable loopback port 9 and an unresolvable token both fail.
    expect(checks.find(({ name }) => name === "server.reachable")?.status).toBe("fail");
    expect(checks.find(({ name }) => name === "server.token")?.status).toBe("fail");
    // FakeBackend declares reconnection, so capabilities pass.
    expect(checks.find(({ name }) => name === "backend.capabilities")?.status).toBe("pass");
  });

  it("member mode fails on a backend without verified reconnection", async () => {
    const failing: Partial<FakeBackend> = {
      capabilities: () => ({
        nativeSnapshot: true, snapshotExpiration: true, concurrentSnapshotRestoration: true, snapshotDeletion: true,
        nativeHttpEgressHeaderReplacement: true, hostNetworkPolicy: true, pathNetworkPolicy: true,
        sandboxReconnection: false, sandboxLifetimeIndependentOfClient: true, detachedSandbox: false,
        pty: false, snapshotExternalAccess: null,
      }),
    };
    const checks = await runDoctor({ config: memberConfig(), db, backend: () => Object.assign(backend, failing), env: { YZC_SERVER_TOKEN: "t" } });
    expect(checks.find(({ name }) => name === "backend.capabilities")?.status).toBe("fail");
  });
});
