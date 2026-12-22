import { Writable } from "node:stream";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type CliRuntime } from "../../src/cli/main.js";
import { ConfigStore } from "../../src/config/store.js";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { createDatabase } from "../../src/db/database.js";
import { insertSnapshot, publishSnapshot } from "../../src/db/snapshots.js";
import { createJob } from "../../src/db/jobs.js";
import { Yuzhicai } from "../../src/core/yuzhicai.js";
import { FakeBackend } from "../helpers/fake-backend.js";

const noAuthorizations = { authorizations: [], envs: {} };
const gitlab = {
  host: "git.example.test", type: "gitlab", args: { token: "env:GITLAB_PAT" }, availableInRuntime: false,
} as const;
const nexus = {
  host: "nexus.example.test", type: "basic_auth", args: { userName: "reader", password: "env:NEXUS_PASSWORD" }, availableInRuntime: true,
} as const;
const aliyunEnv = {
  E2B_API_KEY: "key", ALIBABA_CLOUD_ACCESS_KEY_SECRET: "secret", YZC_DOCTOR_REGISTRY: "registry",
  E2B_API_URL: "https://api.cn-beijing.sandbox.aliyuncs.com", E2B_DOMAIN: "cn-beijing.sandbox.aliyuncs.com",
};

let directory: string;
let config: Config;
let store: ConfigStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-cli-"));
  config = parseConfig({
    defaults: { network: "public" },
    backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
    "network-profiles": { public: {} },
    projects: { app: { repository: "https://example.test/app.git", enabled: true, trusted: false, snapshot: noAuthorizations, runtime: noAuthorizations } },
  });
  store = new ConfigStore(join(directory, "config.toml"));
  await store.update((draft) => { Object.assign(draft, config); });
});

afterEach(async () => {
  vi.unstubAllEnvs();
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
    jobsDir: join(directory, "jobs"), env,
  });
  const runtime: CliRuntime = {
    db, core, config: runtimeConfig, store, env,
    paths: {
      configFile: store.configFile, authorizationsFile: store.authorizationsFile, runtimeFile: store.runtimeFile,
      stateDir: directory, databaseFile: join(directory, "state.db"), jobsDir: join(directory, "jobs"),
    },
  };
  await prepare?.(runtime, backend);
  const exitCode = await runCli(args, {
    stdout: stdout.stream,
    stderr: stderr.stream,
    createRuntime: async () => runtime,
  });
  return { exitCode, stdout: stdout.text(), stderr: stderr.text(), backend };
}

function seedSnapshot(id = "snapshot-1") {
  return (runtime: CliRuntime) => {
    insertSnapshot(runtime.db, {
      id, projectId: "app", backendId: "aliyun", providerSnapshotRef: `opaque:${id}`,
      templateRef: "coding-base", gitCommit: "a82f9c1", createdAt: "2026-12-04T00:00:00.000Z",
      expiresAt: null, status: "pending", metadata: "{}",
    });
    publishSnapshot(runtime.db, id);
  };
}

/** A fake Podman that reports its login state from YZC_FAKE_LOGGED_IN and logs every invocation. */
async function fakePodman(loggedIn: boolean) {
  const bin = join(directory, "bin");
  const log = join(directory, "engine.log");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "podman"), [
    "#!/bin/sh",
    '{ printf "args:"; for arg in "$@"; do printf " [%s]" "$arg"; done; printf "\\n"; } >> "$YZC_ENGINE_LOG"',
    'case "$1" in',
    '  login) if [ "$YZC_FAKE_LOGGED_IN" = "1" ]; then printf "reader\\n"; else exit 125; fi ;;',
    '  build) printf "build-stdout\\n"; printf "build-stderr\\n" >&2 ;;',
    '  push) printf "push-ok\\n" >&2 ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n"), { mode: 0o700 });
  vi.stubEnv("PATH", bin + delimiter + (process.env.PATH ?? ""));
  vi.stubEnv("YZC_ENGINE_LOG", log);
  vi.stubEnv("YZC_FAKE_LOGGED_IN", loggedIn ? "1" : "0");
  return async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

describe("yzc CLI", () => {
  it("runs its executable entry point through a symlink", async () => {
    const link = join(directory, "yzc.ts");
    await symlink(fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url)), link);
    const result = spawnSync(process.execPath, ["--import", "tsx", link, "--version"], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("builds a local image through the default runtime", async () => {
    const engineLog = await fakePodman(false);
    await store.update((draft) => {
      draft.backend!.image = { tag: "example.test/app:local", engine: "podman", push: true, extraMiseTools: [] };
    });
    const stdout = capture();
    const stderr = capture();
    const exitCode = await runCli([
      "--config", store.configFile, "--state", directory, "--json", "build", "--image", "--no-push",
    ], { stdout: stdout.stream, stderr: stderr.stream });
    expect(exitCode, stderr.text()).toBe(0);
    expect(JSON.parse(stdout.text())).toMatchObject({ image: { pushed: false } });
    expect(await engineLog()).toEqual([expect.stringMatching(/^args: \[build\]/)]);
  });

  it("lists every required command in help", async () => {
    const result = await invoke(["--help"]);
    expect(result.exitCode).toBe(0);
    for (const command of ["add", "rm", "ls", "inspect", "build", "prepare", "snapshots", "resolve", "pin", "unpin", "gc", "run", "backend", "jobs", "logs", "doctor"]) {
      expect(result.stdout).toContain(command);
    }
    expect(result.stdout).not.toContain("--backend ");
  });

  it("prints the configured backend with its capabilities", async () => {
    const result = await invoke(["backend", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base",
      apiKey: "env:E2B_API_KEY", capabilities: { nativeSnapshot: true, detachedSandbox: false, pty: false },
    });
    const none = await invoke(["backend"], (runtime) => { runtime.config.backend = undefined; });
    expect(none.exitCode).toBe(2);
    expect(none.stderr).toContain("No [backend] is configured");
  });

  it("builds all configured template specs in order and reports their IDs", async () => {
    const buildTemplate = vi.fn(async (_signal: AbortSignal | undefined, size?: string) => ({
      alias: size!, templateId: `tmpl-${size}`,
    }));
    const result = await invoke(["build", "--json"], (runtime, backend) => {
      runtime.config.backend = parseConfig({
        backend: { provider: "aliyun", region: "cn-beijing", teamId: "team", template: { specs: ["1c1g", "1c2g"] } },
      }).backend;
      Object.assign(backend, { buildTemplate });
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ templates: [
      { alias: "1c1g", templateId: "tmpl-1c1g" },
      { alias: "1c2g", templateId: "tmpl-1c2g" },
    ] });
    expect(buildTemplate.mock.calls.map(([, size]) => size)).toEqual(["1c1g", "1c2g"]);
  });

  it("confirms the engine's registry login before building, then pushes the declared image", async () => {
    const lines = await fakePodman(true);
    await store.update((draft) => {
      draft.backend = parseConfig({
        backend: {
          provider: "aliyun", region: "cn-beijing", teamId: "team", template: "tmpl-existing",
          image: { tag: "registry.example.test/team/yuzhicai:test", engine: "podman", extraMiseTools: ["pi@latest"] },
          imageRegistry: { auth: { username: "reader", password: "env:REGISTRY_PASSWORD" } },
        },
      }).backend;
    });
    const result = await invoke(["build", "--json"], undefined, { REGISTRY_PASSWORD: "registry-canary" });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      image: { image: "registry.example.test/team/yuzhicai:test", engine: "podman", platform: "linux/amd64", pushed: true },
    });
    const recorded = await lines();
    expect(recorded.map((line) => line.slice(0, line.indexOf("] ") + 1))).toEqual([
      "args: [login]", "args: [build]", "args: [push]",
    ]);
    expect(recorded[0]).toBe("args: [login] [--get-login] [registry.example.test]");
    expect(recorded.at(-1)).toBe("args: [push] [registry.example.test/team/yuzhicai:test]");
    for (const line of ["build-stdout", "build-stderr", "push-ok"]) expect(result.stderr).toContain(line);
    expect(`${result.stderr}${result.stdout}${recorded.join("\n")}`).not.toContain("registry-canary");
  });

  it("refuses to build for a push before the engine is logged in to the registry", async () => {
    const lines = await fakePodman(false);
    await store.update((draft) => {
      draft.backend = parseConfig({
        backend: {
          provider: "aliyun", region: "cn-beijing", teamId: "team", template: "tmpl-existing",
          image: { tag: "registry.example.test/team/yuzhicai:test", engine: "podman" },
          imageRegistry: { auth: { username: "reader", password: "env:REGISTRY_PASSWORD" } },
        },
      }).backend;
    });
    const refused = await invoke(["build", "--json"]);
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("podman is not logged in to registry.example.test");
    expect(refused.stderr).toContain("podman login registry.example.test");
    expect(await lines()).toEqual(["args: [login] [--get-login] [registry.example.test]"]);

    // A local build needs no login, and the registry credential is checked before any work.
    const local = await invoke(["build", "--image", "--no-push", "--json"]);
    expect(local.exitCode).toBe(0);
    expect(JSON.parse(local.stdout)).toMatchObject({ image: { pushed: false } });
    expect((await lines()).at(-1)).toMatch(/^args: \[build\]/);

    await store.update((draft) => {
      draft.backend = parseConfig({
        backend: {
          provider: "aliyun", region: "cn-beijing", teamId: "team", template: { specs: ["1c1g"] },
          image: { tag: "registry.example.test/team/yuzhicai:test", engine: "podman" },
          imageRegistry: { auth: { username: "reader", password: "env:REGISTRY_PASSWORD" } },
        },
      }).backend;
    });
    const missing = await invoke(["build", "--json"]);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain("Missing registry credential for the template builder: env:REGISTRY_PASSWORD");
  });

  it("rejects conflicting build targets and templates that cannot reach the image", async () => {
    const both = await invoke(["build", "--image", "--template"]);
    expect(both.exitCode).toBe(2);
    expect(both.stderr).toContain("--image and --template select one target each");

    const nothing = await invoke(["build"]);
    expect(nothing.exitCode).toBe(2);
    expect(nothing.stderr).toContain("Nothing to build");

    await store.update((draft) => {
      draft.backend = parseConfig({
        backend: {
          provider: "aliyun", region: "cn-beijing", teamId: "team", template: { specs: ["1c1g"] },
          image: { tag: "registry.example.test/team/yuzhicai:test", push: false },
        },
      }).backend;
    });
    const templates = await invoke(["build"]);
    expect(templates.exitCode).toBe(2);
    expect(templates.stderr).toContain("image.push is disabled");
    expect(templates.stderr).toContain("Fix:");
  });

  it("adds, lists, inspects and removes projects through real TOML updates", async () => {
    await store.update((draft) => { draft.authorizations = { gitlab, nexus }; });
    const added = await invoke([
      "add", "https://example.test/team/Added%20App.git", "--branch", "main", "--authorization", "gitlab", "--runtime-authorization", "nexus", "--json",
    ]);
    expect(added.exitCode).toBe(0);
    expect(JSON.parse(added.stdout).project).toMatchObject({
      branch: "main", snapshot: { authorizations: ["gitlab"] }, runtime: { authorizations: ["nexus"] },
    });
    const listed = await invoke(["ls", "--json"]);
    expect(JSON.parse(listed.stdout).projects["added-app"].repository).toBe("https://example.test/team/Added%20App.git");
    const inspected = await invoke(["inspect", "added-app", "--json"]);
    expect(JSON.parse(inspected.stdout).workspace).toBe("/workspace/added-app");
    expect(await readFile(store.runtimeFile, "utf8")).toContain("[projects.added-app]");
    expect(await readFile(store.runtimeFile, "utf8")).toContain("[projects.added-app.runtime]");
    expect(await readFile(store.authorizationsFile, "utf8")).toContain("[authorizations.nexus]");
    expect((await invoke(["rm", "added-app"])).exitCode).toBe(0);
    expect((await store.load()).projects["added-app"]).toBeUndefined();

    // ADR-0017: authorizations attach without a trust flag; only runtime availability gates.
    const withoutTrusted = await invoke(["add", "https://example.test/other.git", "--authorization", "gitlab", "--json"]);
    expect(withoutTrusted.exitCode).toBe(0);
    expect(JSON.parse(withoutTrusted.stdout).project.snapshot.authorizations).toEqual(["gitlab"]);
    const unavailable = await invoke(["add", "https://example.test/other2.git", "--runtime-authorization", "gitlab"]);
    expect(unavailable.exitCode).toBe(2);
    expect(unavailable.stderr).toContain("Authorization gitlab is not available at runtime");
    expect(Object.keys((await store.load()).projects)).toEqual(["app", "other"]);
  });

  it("reports configuration errors with the offending field", async () => {
    // The real runtime factory loads the files, so the CLI formats the validation error itself.
    const real = async (args: string[]) => {
      const stdout = capture();
      const stderr = capture();
      const exitCode = await runCli(["--config", store.configFile, "--state", join(directory, "state"), ...args], {
        stdout: stdout.stream, stderr: stderr.stream,
      });
      return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
    };
    await writeFile(store.configFile, '[backends.local]\ndriver = "e2b"\n');
    const legacy = await real(["ls", "--json"]);
    expect(legacy.exitCode).toBe(2);
    expect(legacy.stderr).toContain("Invalid configuration");
    expect(legacy.stderr).toContain("backends");

    await writeFile(store.configFile, '[backend]\nprovider = "aliyun"\nregion = "cn-beijing"\nteamId = "team"\ntemplate = "coding-base"\n');
    await writeFile(store.runtimeFile, '[projects.app]\nrepository = "https://example.test/app.git"\nauthorizations = ["gitlab"]\n');
    const misplaced = await real(["ls", "--json"]);
    expect(misplaced.exitCode).toBe(2);
    expect(misplaced.stderr).toContain('projects.app: Unrecognized key: "authorizations"');
    expect(misplaced.stdout).toBe("");

    await writeFile(store.runtimeFile, '[projects.app]\nrepository = "https://example.test/app.git"\n\n[projects.app.snapshot]\nauthorizations = ["gitlab"]\n');
    const unknown = await real(["ls", "--json"]);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain("references unknown authorization in its snapshot phase: gitlab");

    await writeFile(store.configFile, '[backend]\nprovider = "gondolin"\ntemplate = "coding-base"\n');
    const removed = await real(["ls", "--json"]);
    expect(removed.exitCode).toBe(2);
    expect(removed.stderr).toContain('backend.provider: Invalid input: expected "aliyun"');
  });

  it("prepares with a stable JSON descriptor", async () => {
    const result = await invoke(["prepare", "app", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ project: "app", backend: "aliyun", driver: "e2b", commit: "a82f9c1" });
    expect(result.stderr).not.toContain("snapshotRef");
  });

  it("writes only the descriptor to stdout in JSON mode and logs to stderr", async () => {
    const result = await invoke(["resolve", "app", "--json"], seedSnapshot());
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("resolving");
    expect(JSON.parse(result.stdout).snapshotRef).toBe("opaque:snapshot-1");
    expect(JSON.parse(result.stdout)).toMatchObject({ backend: "aliyun", driver: "e2b" });
  });

  it("runs a foreground command and returns its exit code", async () => {
    const run = await invoke(["run", "app", "--ref", "feature/demo", "--", "sh", "-c", "printf foreground"], (runtime, backend) => {
      seedSnapshot()(runtime);
      backend.execHandler = (command) => ({
        exitCode: 0,
        stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : command.argv[3] === "sh" ? "foreground" : "",
        stderr: "",
      });
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("foreground");
    expect(run.backend.commands.map(({ argv }) => argv)).toContainEqual(["git", "checkout", "--detach", "feature/demo"]);
    expect(run.backend.operations).toEqual(["restore:opaque:snapshot-1", "apply-network", "destroy:vm-1"]);
    const snapshots = await invoke(["snapshots", "app", "--json"], seedSnapshot());
    expect(JSON.parse(snapshots.stdout)[0].id).toBe("snapshot-1");
    const gc = await invoke(["gc", "--dry-run", "--json"], seedSnapshot());
    expect(JSON.parse(gc.stdout).dryRun).toBe(true);
  });

  it("refreshes a private project with its snapshot-phase Git access and delivers without it", async () => {
    await store.update((draft) => {
      draft.authorizations = { gitlab: { ...gitlab, host: "example.test", args: { token: "env:GITLAB_PAT" } } };
      draft.projects.app = { ...draft.projects.app!, trusted: true, snapshot: { authorizations: ["gitlab"], envs: {} } };
    });
    const run = await invoke(["run", "app", "--", "true"], seedSnapshot(), { GITLAB_PAT: "token" });
    expect(run.exitCode).toBe(0);
    const argv = run.backend.commands.map(({ argv }) => argv);
    expect(argv).toContainEqual(["git", "fetch", "--prune", "origin"]);
    expect(argv).toContainEqual(["git", "reset", "--hard", "origin/HEAD"]);
    expect(run.backend.appliedNetworks).toHaveLength(1);
    expect(run.backend.appliedNetworks[0]?.headers).toEqual({});
  });

  it("propagates a foreground command failure without wrapping it", async () => {
    const run = await invoke(["run", "app", "--", "exit", "23"], (runtime, backend) => {
      seedSnapshot()(runtime);
      backend.execHandler = (command) => ({
        exitCode: command.argv[3] === "exit" ? 23 : 0,
        stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : "",
        stderr: command.argv[3] === "exit" ? "command-stderr\n" : "",
      });
    });
    expect(run.exitCode).toBe(23);
    expect(run.stderr).toContain("command-stderr");
    expect(run.stderr).not.toContain("Error:");
  });

  it("creates at the warm commit without Git fetch or a second prepare", async () => {
    const result = await invoke(["create", "app", "--json"], seedSnapshot());
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ sandboxId: "vm-1", snapshotRef: "opaque:snapshot-1" });
    expect(result.backend.commands.map(c => c.argv[0])).toEqual(["sh", "git"]);
    expect(result.backend.destroyed).toEqual([]);
  });

  it("refreshes a requested branch and prepares a local branch", async () => {
    const result = await invoke(["create", "app", "--branch", "main", "--new-branch", "feature/x"], seedSnapshot());
    expect(result.exitCode).toBe(0);
    expect(result.backend.commands.map(c => c.argv)).toEqual(expect.arrayContaining([
      ["git", "checkout", "-B", "feature/x", "origin/main"], ["mise", "run", "prepare"],
    ]));
    const invalid = await invoke(["create", "app", "--branch", "a..b"]);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.backend.operations).toEqual([]);
  });

  it("lists and destroys only locally owned detached sandboxes", async () => {
    const seed = async (runtime: CliRuntime) => {
      seedSnapshot()(runtime);
      await runtime.core.create({ project: "app" });
    };
    const listed = await invoke(["sandboxes", "--json"], seed);
    expect(JSON.parse(listed.stdout)).toMatchObject([{ sandboxId: "vm-1", project: "app" }]);
    const removed = await invoke(["destroy", "vm-1", "--json"], seed);
    expect(JSON.parse(removed.stdout)).toEqual({ sandboxId: "vm-1", status: "destroyed" });
    expect(removed.backend.destroyed).toEqual(["vm-1"]);
    const unknown = await invoke(["destroy", "foreign"], seed);
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.backend.destroyed).toEqual([]);
  });

  it("returns a descriptor for detached run only when supported", async () => {
    const run = await invoke(["run", "app", "--detach", "--json"], seedSnapshot());
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ sandboxId: "vm-1", backend: "aliyun", commit: "a82f9c1" });
  });

  it("requires a foreground command unless --detach is used", async () => {
    const run = await invoke(["run", "app"], seedSnapshot());
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("command is required");
  });

  it("shows jobs and reads redacted job logs", async () => {
    const result = await invoke(["jobs", "--json"], async (runtime) => {
      createJob(runtime.db, {
        id: "job-1", type: "prepare", projectId: "app", backendId: "aliyun", status: "succeeded",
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
    await store.update((draft) => {
      draft.authorizations = { git: { host: "example.test", type: "header", args: { header: "Authorization", value: "env:TOKEN" }, availableInRuntime: false } };
      draft.projects.app = { ...draft.projects.app!, trusted: true, snapshot: { authorizations: ["git"], envs: {} } };
    });
    const result = await invoke(["prepare", "app"], (_runtime, backend) => {
      backend.execHandler = () => ({ exitCode: 1, stdout: "", stderr: "failed with real-canary" });
    }, { TOKEN: "real-canary" });
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("Fix:");
    expect(result.stderr).not.toContain("real-canary");
  });

  it("resolves a referenced authorization before sandbox creation and checks it in doctor", async () => {
    const secret = "YZC_TEST_NAMED_AUTHORIZATION";
    await store.update((draft) => {
      draft.authorizations = { gitlab: { host: "example.test", type: "gitlab", args: { token: `env:${secret}` }, availableInRuntime: false } };
      draft.projects.app = { ...draft.projects.app!, trusted: true, snapshot: { authorizations: ["gitlab"], envs: {} } };
    });
    const missing = await invoke(["prepare", "app"]);
    expect(missing.exitCode).toBe(4);
    expect(missing.stderr).toContain(secret);

    const prepared = await invoke(["prepare", "app"], (_runtime, backend) => {
      const create = backend.create.bind(backend);
      vi.spyOn(backend, "create").mockImplementation((template, options) => {
        const encoded = Buffer.from("oauth2:fixture-token").toString("base64");
        expect(options.network.headers["example.test"]).toEqual({ Authorization: `Basic ${encoded}` });
        return create(template, options);
      });
    }, { [secret]: "fixture-token" });
    expect(prepared.exitCode).toBe(0);

    vi.stubEnv(secret, undefined);
    const doctor = await invoke(["doctor", "--json"], (runtime) => {
      runtime.config.backend = undefined;
    });
    expect(doctor.exitCode).toBe(4);
    expect(JSON.parse(doctor.stdout)).toContainEqual(expect.objectContaining({
      name: "authorization.gitlab", status: "fail", message: expect.stringContaining(secret),
    }));
    expect(JSON.parse(doctor.stdout)).toContainEqual(expect.objectContaining({
      name: "backend", status: "fail", message: expect.stringContaining("No [backend] is configured"),
    }));
  });

  it("requires credential injection in doctor only once a project selects an authorization", async () => {
    const checks = await invoke(["doctor", "--json"], (runtime) => {
      runtime.config.backend = parseConfig({
        backend: {
          provider: "aliyun", region: "cn-beijing", teamId: "team", template: "tmpl-existing", aliyunAccessKeyId: "LTAI5tLiteral",
          image: { tag: "registry.example.test/team/yuzhicai:1" },
          imageRegistry: { auth: { username: "reader", password: "env:YZC_DOCTOR_REGISTRY" } },
        },
      }).backend;
    }, aliyunEnv);
    expect(checks.exitCode).toBe(0);
    const names = (JSON.parse(checks.stdout) as Array<{ name: string; status: string }>).map(({ name, status }) => `${name}:${status}`);
    expect(names).toEqual(expect.arrayContaining([
      "backend.capabilities:pass", "backend.apiKey:pass", "backend.aliyunAccessKeySecret:pass", "backend.imageRegistry.password:pass",
    ]));
    expect(names).not.toContain("backend.aliyunAccessKeyId:pass");

    // The FC endpoint cannot inject credentials, which matters only for a project that selects an authorization.
    const credentialed = await invoke(["doctor", "--json"], (runtime) => {
      runtime.config.authorizations = { nexus };
      runtime.config.projects.app = { ...runtime.config.projects.app!, trusted: true, runtime: { authorizations: ["nexus"], envs: {} } };
    }, { ...aliyunEnv, E2B_API_URL: "https://api.cn-beijing.e2b.fc.aliyuncs.com", E2B_DOMAIN: "cn-beijing.e2b.fc.aliyuncs.com", NEXUS_PASSWORD: "pass" });
    expect(credentialed.exitCode).toBe(4);
    expect(JSON.parse(credentialed.stdout)).toContainEqual(expect.objectContaining({
      name: "backend.capabilities", status: "fail", message: expect.stringContaining("Credential injection needs an Agent Sandbox endpoint"),
    }));
  });

  it("checks backend and registry secrets in doctor without failing an existing-template setup", async () => {
    const missing = await invoke(["doctor", "--json"], (runtime) => {
      runtime.config.backend = parseConfig({
        backend: { provider: "aliyun", region: "cn-beijing", teamId: "team", template: { specs: ["1c1g"] } },
      }).backend;
    }, { E2B_API_KEY: "key", E2B_API_URL: aliyunEnv.E2B_API_URL, E2B_DOMAIN: aliyunEnv.E2B_DOMAIN });
    expect(missing.exitCode).toBe(4);
    expect(JSON.parse(missing.stdout)).toContainEqual(expect.objectContaining({ name: "backend.apiKey", status: "pass" }));
    expect(JSON.parse(missing.stdout)).toContainEqual(expect.objectContaining({
      name: "backend.aliyunAccessKeySecret", status: "fail", message: expect.stringContaining("ALIBABA_CLOUD_ACCESS_KEY_SECRET"),
    }));
  });

  it("returns usage exit code 2 for invalid commands", async () => {
    const result = await invoke(["not-a-command"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("unknown command");
  });
});
