import { Writable } from "node:stream";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli, type CliRuntime } from "../../src/cli/main.js";
import { ConfigStore } from "../../src/config/store.js";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { createDatabase } from "../../src/db/database.js";
import { insertSnapshot, publishSnapshot } from "../../src/db/snapshots.js";
import { createJob } from "../../src/db/jobs.js";
import { Yuzhicai } from "../../src/core/yuzhicai.js";
import { snapshotSource } from "../../src/snapshots/source.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let config: Config;
let store: ConfigStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-cli-"));
  config = parseConfig({
    defaults: { backend: "local", network: "public" },
    backends: { local: { driver: "gondolin", template: "coding-base" } },
    "network-profiles": { public: {} },
    projects: { app: { repository: "https://example.test/app.git", backends: ["local"] } },
  });
  store = new ConfigStore(join(directory, "config.toml"));
  await store.update((draft) => { Object.assign(draft, config); });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function capture() {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => text };
}

async function invoke(
  args: string[],
  prepare?: (runtime: CliRuntime, backend: FakeBackend) => void | Promise<void>,
  env: Record<string, string> = {},
) {
  const stdout = capture();
  const stderr = capture();
  const backend = new FakeBackend();
  const db = createDatabase(":memory:");
  const runtimeConfig = await store.load();
  const core = new Yuzhicai({
    db, config: runtimeConfig, store, backend: () => backend,
    snapshotsDir: join(directory, "snapshots"), jobsDir: join(directory, "jobs"), env,
  });
  const runtime: CliRuntime = {
    db, core, config: runtimeConfig, store,
    paths: {
      configFile: store.configFile, stateDir: directory, databaseFile: join(directory, "state.db"),
      snapshotsDir: join(directory, "snapshots"), jobsDir: join(directory, "jobs"),
    },
  };
  await prepare?.(runtime, backend);
  const exitCode = await runCli(args, {
    stdout: stdout.stream,
    stderr: stderr.stream,
    createRuntime: async () => runtime,
  });
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

function seedSnapshot(id = "snapshot-1") {
  return (runtime: CliRuntime) => {
    insertSnapshot(runtime.db, {
      id, projectId: "app", backendId: "local", providerSnapshotRef: `/fake/${id}.qcow2`,
      templateRef: "coding-base", gitCommit: "a82f9c1", createdAt: "2026-12-04T00:00:00.000Z",
      expiresAt: null, status: "pending", metadata: JSON.stringify({
        source: snapshotSource(runtime.config.projects.app!, runtime.config.backends.local!),
      }),
    });
    publishSnapshot(runtime.db, id);
  };
}

describe("yzc CLI", () => {
  it("lists every required command in help", async () => {
    const result = await invoke(["--help"]);
    expect(result.exitCode).toBe(0);
    for (const command of ["add", "rm", "ls", "inspect", "prepare", "snapshots", "resolve", "pin", "unpin", "gc", "run", "backends", "jobs", "logs", "doctor"]) {
      expect(result.stdout).toContain(command);
    }
  });

  it("adds, lists, inspects and removes projects through real TOML updates", async () => {
    expect((await invoke(["add", "https://example.test/team/Added%20App.git", "--backend", "local"])).exitCode).toBe(0);
    const listed = await invoke(["ls", "--json"]);
    expect(JSON.parse(listed.stdout).projects["added-app"].repository).toBe("https://example.test/team/Added%20App.git");
    const inspected = await invoke(["inspect", "added-app", "--json"]);
    expect(JSON.parse(inspected.stdout).workspace).toBe("/workspace/added-app");
    expect((await invoke(["rm", "added-app"])).exitCode).toBe(0);
    expect((await store.load()).projects["added-app"]).toBeUndefined();
  });

  it("prepares with a stable JSON descriptor", async () => {
    const result = await invoke(["prepare", "app", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ project: "app", backend: "local", commit: "a82f9c1" });
    expect(result.stderr).not.toContain("snapshotRef");
  });

  it("writes only the descriptor to stdout in JSON mode and logs to stderr", async () => {
    const result = await invoke(["resolve", "app", "--json"], seedSnapshot());
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("resolving");
    expect(JSON.parse(result.stdout).snapshotRef).toBe("/fake/snapshot-1.qcow2");
  });

  it("runs a foreground command and returns its exit code", async () => {
    const run = await invoke(["run", "app", "--ref", "feature/demo", "--", "sh", "-c", "printf foreground"], (runtime, backend) => {
      seedSnapshot()(runtime);
      backend.execHandler = (command) => ({
        exitCode: 0,
        stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : command.argv[0] === "sh" ? "foreground" : "",
        stderr: "",
      });
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("foreground");
    const snapshots = await invoke(["snapshots", "app", "--json"], seedSnapshot());
    expect(JSON.parse(snapshots.stdout)[0].id).toBe("snapshot-1");
    const gc = await invoke(["gc", "--dry-run", "--json"], seedSnapshot());
    expect(JSON.parse(gc.stdout).dryRun).toBe(true);
  });

  it("propagates a foreground command failure without wrapping it", async () => {
    const run = await invoke(["run", "app", "--", "exit", "23"], (runtime, backend) => {
      seedSnapshot()(runtime);
      backend.execHandler = (command) => ({
        exitCode: command.argv[0] === "exit" ? 23 : 0,
        stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : "",
        stderr: command.argv[0] === "exit" ? "command-stderr\n" : "",
      });
    });
    expect(run.exitCode).toBe(23);
    expect(run.stderr).toContain("command-stderr");
    expect(run.stderr).not.toContain("Error:");
  });

  it("returns a descriptor for detached run only when supported", async () => {
    const run = await invoke(["run", "app", "--detach", "--json"], seedSnapshot());
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ sandboxId: "vm-1", commit: "a82f9c1" });
  });

  it("requires a foreground command unless --detach is used", async () => {
    const run = await invoke(["run", "app"], seedSnapshot());
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("command is required");
  });

  it("shows jobs and reads redacted job logs", async () => {
    const result = await invoke(["jobs", "--json"], async (runtime) => {
      createJob(runtime.db, {
        id: "job-1", type: "prepare", projectId: "app", backendId: "local", status: "succeeded",
        currentStep: "published", attempt: 1, createdAt: "2026-12-04T00:00:00.000Z",
        startedAt: null, finishedAt: null, error: null, result: null,
      });
      await mkdir(join(directory, "jobs"), { recursive: true });
      await writeFile(join(directory, "jobs", "job-1.log"), "step: published\n");
    });
    expect(JSON.parse(result.stdout)[0].id).toBe("job-1");
    const logs = await invoke(["logs", "job-1"]);
    expect(logs.stdout).toContain("step: published");
  });

  it("redacts provider output and includes an actionable fix", async () => {
    const secretConfig = parseConfig({
      defaults: { backend: "local", network: "company" },
      backends: { local: { driver: "gondolin", template: "coding-base" } },
      "network-profiles": { company: { headers: { "example.test": { Authorization: "env:TOKEN" } } } },
      projects: { app: { repository: "https://example.test/app.git", backends: ["local"], trusted: true } },
    });
    config = secretConfig;
    await store.update((draft) => { Object.assign(draft, secretConfig); });
    const result = await invoke(["prepare", "app"], (_runtime, backend) => {
      backend.execHandler = () => ({ exitCode: 1, stdout: "", stderr: "failed with real-canary" });
    }, { TOKEN: "real-canary" });
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("Fix:");
    expect(result.stderr).not.toContain("real-canary");
  });

  it("returns usage exit code 2 for invalid commands", async () => {
    const result = await invoke(["not-a-command"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("unknown command");
  });
});
