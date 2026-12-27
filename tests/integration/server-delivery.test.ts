import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { getSnapshotHead, getSnapshot } from "../../src/db/snapshots.js";
import { listJobs } from "../../src/db/jobs.js";
import { listManagedSandboxes } from "../../src/db/sandboxes.js";
import { PrepareEngine } from "../../src/prepare/engine.js";
import {
  deliverSandbox, InvalidRequestError, NoHeadError, projectInfo, UnknownProjectError,
} from "../../src/server/delivery.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let db: AppDatabase;
let config: Config;
let backend: FakeBackend;
let jobsDir: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-delivery-"));
  db = createDatabase(":memory:");
  backend = new FakeBackend();
  jobsDir = join(directory, "jobs");
  config = parseConfig({
    backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
    authorizations: { git: { host: "git.example.test", type: "gitlab", args: { token: "env:GIT_TOKEN" } } },
    projects: {
      app: {
        repository: "https://git.example.test/team/app.git",
        branch: "main",
        enabled: true,
        trusted: true,
        snapshot: { authorizations: ["git"], envs: {} },
        runtime: { authorizations: [], envs: {} },
      },
    },
  });
});

afterEach(async () => {
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

const deliveryOptions = () => ({
  db, config, backend: () => backend, jobsDir, env: { GIT_TOKEN: "real-canary" },
});

async function prepareHead(): Promise<void> {
  const engine = new PrepareEngine({
    db, config, backend: () => backend, jobsDir, env: { GIT_TOKEN: "real-canary" },
  });
  await engine.prepare("app");
}

describe("deliverSandbox", () => {
  it("delivers a prepared head without build secrets or repeated preparation", async () => {
    await prepareHead();
    backend.commands.length = 0;
    config.authorizations.git!.env = { BUILD_ACCESS: "enabled" };
    await deliverSandbox({ ...deliveryOptions(), env: {}, project: "app", prepared: true });
    expect(backend.commands.map(c => c.argv)).toEqual([["git", "rev-parse", "HEAD"]]);
    expect(backend.commands[0]?.env).not.toHaveProperty("BUILD_ACCESS");
    expect(backend.appliedNetworks.at(-1)?.headers).toEqual({});
  });

  it("restores the head, checks out the requested branch, prepares and clears credentials", async () => {
    await prepareHead();
    const head = getSnapshot(db, getSnapshotHead(db, "app", "aliyun")!.snapshotId)!;
    const result = await deliverSandbox({ ...deliveryOptions(), project: "app", branch: "main" });

    expect(result).toMatchObject({
      project: "app", workspace: "/workspace/app", branch: "main", commit: "a82f9c1",
      snapshotRef: head.providerSnapshotRef,
    });
    expect(result.sandboxId).toMatch(/^vm-/);
    const deliveries = backend.operations.slice(3);
    expect(deliveries[0]).toBe(`restore:${head.providerSnapshotRef}`);
    expect(deliveries).toEqual([
      `restore:${head.providerSnapshotRef}`,
      "apply-network",
    ]);

    const start = backend.commands.findIndex(({ argv }) => argv.includes("fetch"));
    expect(start).toBeGreaterThan(-1);
    const argv = backend.commands.slice(start).map(({ argv }) => argv);
    expect(argv).toEqual(expect.arrayContaining([
      ["git", "fetch", "--prune", "origin"],
      ["git", "checkout", "-B", "main", "origin/main"],
      ["mise", "--yes", "trust"],
      ["mise", "install"],
      ["mise", "run", "prepare"],
      ["git", "rev-parse", "HEAD"],
    ]));
    expect(argv.filter(args => args.join(" ") === "mise run prepare")).toHaveLength(1);
    for (const command of backend.commands.slice(start)) {
      expect(command.cwd).toBe("/workspace/app");
      expect(command.env?.NO_PROXY).toContain("git.example.test");
      expect(command.env?.GIT_TOKEN).toBeUndefined();
    }

    // The delivered sandbox carries no credential rules and stays running for the member.
    const lastNetwork = backend.appliedNetworks.at(-1)!;
    expect(Object.keys(lastNetwork.headers)).toEqual([]);
    expect(lastNetwork.secretValues ?? []).toEqual([]);

    const runJob = listJobs(db).find(({ type }) => type === "run");
    expect(runJob).toMatchObject({ status: "succeeded", projectId: "app" });
    expect(listManagedSandboxes(db).find(({ jobId }) => jobId === runJob?.id)?.status).toBe("delivered");
  });

  it("creates a new sandbox-local branch from a base branch when newBranch is given", async () => {
    await prepareHead();
    const result = await deliverSandbox({ ...deliveryOptions(), project: "app", branch: "main", newBranch: "feature/x" });
    expect(result.branch).toBe("feature/x");
    const start = backend.commands.findIndex(({ argv }) => argv.includes("fetch"));
    const argv = backend.commands.slice(start).map(({ argv }) => argv);
    expect(argv).toEqual(expect.arrayContaining([["git", "checkout", "-B", "feature/x", "origin/main"]]));
    expect(argv).not.toEqual(expect.arrayContaining([["git", "checkout", "main"]]));
  });

  it("creates a new branch from the project branch when only newBranch is given", async () => {
    await prepareHead();
    const result = await deliverSandbox({ ...deliveryOptions(), project: "app", newBranch: "spike" });
    expect(result.branch).toBe("spike");
    const start = backend.commands.findIndex(({ argv }) => argv.includes("fetch"));
    const argv = backend.commands.slice(start).map(({ argv }) => argv);
    expect(argv).toEqual(expect.arrayContaining([["git", "checkout", "-B", "spike", "origin/main"]]));
  });

  it("delivers the head as built when no branch is requested", async () => {
    await prepareHead();
    const result = await deliverSandbox({ ...deliveryOptions(), project: "app" });
    expect(result.branch).toBe("main");
    const start = backend.commands.findIndex(({ argv }) => argv.includes("fetch"));
    const argv = backend.commands.slice(start).map(({ argv }) => argv);
    expect(argv.some((command) => command.includes("checkout"))).toBe(false);
  });

  it("rejects branch names that could be parsed as options", async () => {
    await prepareHead();
    await expect(deliverSandbox({ ...deliveryOptions(), project: "app", branch: "-evil" })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(deliverSandbox({ ...deliveryOptions(), project: "app", newBranch: "a..b" })).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it("fails with NoHeadError when no snapshot is ready", async () => {
    await expect(deliverSandbox({ ...deliveryOptions(), project: "app" })).rejects.toBeInstanceOf(NoHeadError);
  });

  it("fails with UnknownProjectError for unknown or disabled projects", async () => {
    await prepareHead();
    await expect(deliverSandbox({ ...deliveryOptions(), project: "missing" })).rejects.toBeInstanceOf(UnknownProjectError);
    db.$client.exec("UPDATE snapshots SET status = 'ready'");
    config.projects.app!.enabled = false;
    await expect(deliverSandbox({ ...deliveryOptions(), project: "app" })).rejects.toBeInstanceOf(UnknownProjectError);
  });

  it("destroys the sandbox and fails the job when a prepare step fails", async () => {
    await prepareHead();
    backend.execHandler = (command) => {
      if (command.argv[0] === "mise" && command.argv[1] === "run") return { exitCode: 23, stdout: "", stderr: "prepare exploded" };
      return { exitCode: 0, stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : "", stderr: "" };
    };
    const error = await deliverSandbox({ ...deliveryOptions(), project: "app", branch: "main" }).catch((cause: unknown) => cause);
    expect((error as Error).message).toContain("prepare exploded");
    expect((error as Error).message).not.toContain("real-canary");
    expect(backend.operations.at(-1)).toMatch(/^destroy:/);
    const runJob = listJobs(db).find(({ type }) => type === "run");
    expect(runJob).toMatchObject({ status: "failed" });
    expect(listManagedSandboxes(db).find(({ jobId }) => jobId === runJob?.id)?.status).toBe("destroyed");
  });

  it("retains the redacted cleanup failure when the builder cannot destroy a failed delivery", async () => {
    await prepareHead();
    backend.applyNetwork = async () => { throw new Error("credential removal failed"); };
    backend.destroy = async () => { throw new Error("cannot delete real-canary"); };
    await expect(deliverSandbox({ ...deliveryOptions(), project: "app" })).rejects.toThrow("credential removal failed");
    const job = listJobs(db).find(({ type }) => type === "run")!;
    expect(job.error).toContain("cannot delete [REDACTED]");
    expect(job.error).not.toContain("real-canary");
    expect(listManagedSandboxes(db).find(({ jobId }) => jobId === job.id)?.status).toBe("orphaned");
  });
});

describe("projectInfo", () => {
  it("reports the project and its head metadata", async () => {
    const options = deliveryOptions();
    expect(projectInfo(options, "app")).toMatchObject({ name: "app", enabled: true, branch: "main", head: null });
    await prepareHead();
    const info = projectInfo(options, "app")!;
    expect(info.head).toMatchObject({ commit: "a82f9c1", branch: "main", preparedBy: "standalone" });
    expect(projectInfo(options, "missing")).toBeNull();
  });
});

it("retains host restrictions without credentials and prepares JDK trust", async () => {
  config["network-profiles"].restricted = { denied: ["blocked.example.test"], paths: {} };
  config.projects.app!.network = "restricted";
  await prepareHead();
  backend.commands.length = 0;
  await deliverSandbox({ ...deliveryOptions(), project: "app" });
  expect(backend.appliedNetworks.at(-1)).toEqual({ denied: ["blocked.example.test"], paths: {}, headers: {}, secretValues: [] });
  expect(backend.commands.some(({ label }) => label?.includes("JDK"))).toBe(true);
});

it("fails delivery when HEAD cannot be read", async () => {
  await prepareHead();
  backend.execHandler = ({ argv }) => ({ exitCode: argv.includes("rev-parse") ? 1 : 0, stdout: "", stderr: "missing HEAD" });
  await expect(deliverSandbox({ ...deliveryOptions(), project: "app" })).rejects.toThrow(/missing HEAD/);
  expect(backend.operations.at(-1)).toMatch(/^destroy:/);
});

it("destroys instead of transferring ownership when cancelled during credential removal", async () => {
  await prepareHead();
  const controller = new AbortController();
  backend.applyNetwork = async () => { controller.abort(); };
  await expect(deliverSandbox({ ...deliveryOptions(), project: "app", signal: controller.signal })).rejects.toThrow();
  expect(backend.operations.at(-1)).toMatch(/^destroy:/);
});
