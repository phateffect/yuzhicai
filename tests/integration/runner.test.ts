import { afterEach, expect, test, vi } from "vitest";
import { Readable } from "node:stream";
import { parseConfig } from "../../src/config/schema.js";
import { createDatabase } from "../../src/db/database.js";
import { insertSnapshot, publishSnapshot } from "../../src/db/snapshots.js";
import { FakeBackend } from "../helpers/fake-backend.js";
import { Runner, policySchema, authorize } from "../../src/runner/runner.js";

const repository = "https://git.example.org/team/project.git";
const config = parseConfig({
  backend: { provider: "aliyun", template: "ci", region: "cn-hangzhou", teamId: "team" },
  projects: { ci: { repository, workspace: "/builds/workspace" } },
});
const policy = policySchema.parse({
  instance: "https://git.example.org", namespace: "manager", runnerVersion: "18.9.0",
  projects: { "123": "ci" },
});
const response = {
  id: 17, job_info: { project_id: 123 }, runner_info: { timeout: 300 },
  git_info: { sha: "a".repeat(40), repo_url: repository.replace("//", "//user:secret@") },
  image: { name: "" }, services: null,
};
function fixture() {
  const db = createDatabase(":memory:");
  const backend = new FakeBackend();
  const runner = () => new Runner(db, config, policy, () => backend);
  function publish(id: string) {
    insertSnapshot(db, { id, projectId: "ci", backendId: "aliyun", gitCommit: "base",
      templateRef: "ci", providerSnapshotRef: id, createdAt: new Date(Number(id)).toISOString() });
    publishSnapshot(db, id);
  }
  publish("1");
  const job = authorize(response, config, policy);
  const key = runner().configure(job);
  return { db, backend, runner, job, key, publish };
}
afterEach(() => vi.restoreAllMocks());

test("authorize only trusted IDs, repository, profile and empty container settings", () => {
  const { image, services, ...withoutContainers } = response;
  expect(authorize(withoutContainers, config, policy).project).toBe("ci");
  for (const change of [{ job_info: { project_id: 333 } }, { image: { name: "other" } },
    { services: [{}] }, { git_info: { ...response.git_info, repo_url: repository + "2" } },
    { runner_info: { timeout: 99999 } }]) {
    expect(() => authorize({ ...response, ...change }, config, policy)).toThrow();
  }
  expect(() => authorize(response, config, policy, "other")).toThrow();
});

test("pins across config retries, streams script only to guest and reuses one sandbox", async () => {
  const { runner, backend, job, key, publish } = fixture();
  publish("2");
  expect(runner().configure(job)).toBe(key);
  await runner().prepare(key);
  await runner().prepare(key);
  backend.execHandler = async cmd => {
    expect(cmd.pty).toBeFalsy();
    expect(cmd.argv.join(" ")).not.toContain("sensitive");
    let input = "";
    for await (const chunk of cmd.stdin!) input += chunk;
    expect(input).toBe("sensitive");
    return { exitCode: 42, stdout: "", stderr: "" };
  };
  for (const stage of ["unknown", "after_script"]) {
    expect(await runner().run(key, Readable.from(["sensitive"]), stage)).toBe(42);
  }
  expect(backend.operations).toEqual(["restore:1", "connect:vm-1", "connect:vm-1"]);
  await runner().cleanup(key);
  await runner().cleanup(key);
  expect(backend.destroyed).toEqual(["vm-1"]);
});

test("lost stage cannot replay, GC retries failed cleanup only", async () => {
  const { runner, backend, key, job } = fixture();
  await runner().prepare(key);
  const second = runner().configure({ ...job, jobId: 18 });
  await runner().prepare(second);
  backend.execHandler = () => { throw Error("private"); };
  for (let i = 0; i < 2; i++) await expect(runner().run(key, Readable.from([]), "script")).rejects.toThrow();
  expect(backend.operations.filter(x => x.startsWith("connect"))).toHaveLength(1);
  const destroy = vi.spyOn(backend, "destroy").mockRejectedValue(Error("private"));
  await expect(runner().cleanup(key)).rejects.toThrow();
  destroy.mockRestore();
  expect(await runner().gc(true)).toEqual([key]);
  expect(backend.destroyed).toEqual([]);
  await runner().gc(false);
  expect(backend.destroyed).toEqual(["vm-1"]);
});

test("separate CLI processes bind job_env to the response file without persisting credentials", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ConfigStore } = await import("../../src/config/store.js");
  const { stringify } = await import("smol-toml");
  const dir = mkdtempSync(join(tmpdir(), "yzc-runner-"));
  const root = join(dir, "yuzhicai");
  const file = join(dir, "response.json");
  const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, JOB_RESPONSE_FILE: file,
    SYSTEM_FAILURE_EXIT_CODE: "77", CUSTOM_ENV_CI_PROJECT_ID: "666" };
  const invoke = (action: string) => spawnSync(process.execPath, ["--import", "tsx", "src/runner/main.ts", action],
    { env, encoding: "utf8" });
  try {
    await new ConfigStore(join(root, "config.toml")).update(draft => { Object.assign(draft, config); });
    writeFileSync(join(root, "runner.toml"), stringify(policy));
    writeFileSync(file, JSON.stringify({ ...response, image: { name: "", executor_opts: { docker: {}, kubernetes: {} } } }));
    const database = join(root, "yuzhicai.db");
    const db = createDatabase(database);
    insertSnapshot(db, { id: "snap", projectId: "ci", backendId: "aliyun", gitCommit: "base",
      templateRef: "ci", providerSnapshotRef: "ref", createdAt: new Date().toISOString() });
    publishSnapshot(db, "snap");
    db.$client.close();
    const result = invoke("config");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("secret");
    Object.assign(env, JSON.parse(result.stdout).job_env);
    writeFileSync(file, JSON.stringify({ ...response, id: 18 }));
    expect(invoke("cleanup").status).toBe(77);
    writeFileSync(file, JSON.stringify(response));
    expect(invoke("cleanup").status).toBe(0);
    expect(readFileSync(database).includes("user:secret")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("expired pinned snapshot and ambiguous restore never fall forward or create twice", async () => {
  const { runner, backend, key, db, publish, job } = fixture();
  publish("2");
  db.$client.prepare("UPDATE snapshots SET expires_at = ? WHERE id = '1'").run(new Date(0).toISOString());
  await expect(runner().prepare(key)).rejects.toThrow();
  const another = runner().configure({ ...job, jobId: 21 });
  const restore = vi.spyOn(backend, "restore").mockRejectedValue(Error("lost"));
  await expect(runner().prepare(another)).rejects.toThrow();
  await expect(runner().prepare(another)).rejects.toThrow();
  expect(restore).toHaveBeenCalledOnce();
});

test("readiness failure destroys known sandbox and deadline GC recovers abandoned jobs", async () => {
  const { runner, backend, key, db, job } = fixture();
  backend.execHandler = () => ({ exitCode: 1, stdout: "", stderr: "" });
  await expect(runner().prepare(key)).rejects.toThrow();
  expect(backend.destroyed).toEqual(["vm-1"]);
  backend.execHandler = () => ({ exitCode: 0, stdout: "", stderr: "" });
  await runner().prepare(runner().configure({ ...job, jobId: 19 }));
  db.$client.exec("UPDATE runner_executions SET deadline_at = 0");
  await runner().gc(false);
  expect(backend.destroyed).toEqual(["vm-1", "vm-2"]);
});

test("simultaneous prepare claims and two Jobs sharing one snapshot", async () => {
  const { runner, backend, key, job } = fixture();
  const other = runner().configure({ ...job, jobId: 23 });
  const pending = runner().prepare(key);
  await expect(runner().prepare(key)).rejects.toThrow();
  await Promise.all([pending, runner().prepare(other)]);
  expect(backend.operations).toEqual(["restore:1", "restore:1"]);
  expect(runner().lookup(key).sandboxId).not.toEqual(runner().lookup(other).sandboxId);
  expect(backend.commands[0]).toMatchObject({ user: "user" });
});
