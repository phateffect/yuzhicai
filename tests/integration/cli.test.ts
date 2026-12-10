import { Writable } from "node:stream";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
    for (const command of ["add", "rm", "ls", "inspect", "build", "prepare", "snapshots", "resolve", "pin", "unpin", "gc", "run", "backends", "jobs", "logs", "doctor"]) {
      expect(result.stdout).toContain(command);
    }
  });

  it("prints the managed template alias and ID when build finishes", async () => {
    const result = await invoke(["build", "--backend", "aliyun", "--json"], (runtime) => {
      const build = vi.spyOn(runtime.core, "buildTemplate");
      build.mockImplementation(async (backend) => {
        expect(backend).toBe("aliyun");
        return { backend: "aliyun", alias: "2c8g", templateId: "tmpl-built" };
      });
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ backend: "aliyun", alias: "2c8g", templateId: "tmpl-built" });
  });

  it("builds the configured base image through the dedicated build mode", async () => {
    const buildBaseImage = vi.fn(async () => ({
      image: "registry.example.test/team/yuzhicai:1.8.0", engine: "podman" as const, platform: "linux/amd64" as const,
    }));
    const result = await invoke(["build", "--base-image", "--json"], (runtime) => {
      runtime.core.config["base-image"] = {
        image: "registry.example.test/team/yuzhicai:1.8.0",
        baseImage: "registry.example.test/runtime/base:v0.0.52",
        engine: "podman", platform: "linux/amd64", dockerfile: "images/yuzhicai-pi/Dockerfile",
        context: "images/yuzhicai-pi", miseDefaultTools: ["fd@latest", "rg@latest", "pi@latest"],
      };
      vi.spyOn(runtime.core, "buildBaseImage").mockImplementation(buildBaseImage);
    });
    expect(result.exitCode).toBe(0);
    expect(buildBaseImage).toHaveBeenCalledOnce();
    expect(JSON.parse(result.stdout)).toEqual({
      image: "registry.example.test/team/yuzhicai:1.8.0", engine: "podman", platform: "linux/amd64",
    });
  });

  it("keeps base image build logs off JSON stdout", async () => {
    const bin = join(directory, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "docker"), [
      "#!/bin/sh",
      "printf 'build-stdout\\n'",
      "printf 'build-stderr\\n' >&2",
      "",
    ].join("\n"), { mode: 0o700 });
    await store.update((draft) => {
      draft["base-image"] = parseConfig({ "base-image": {
        image: "yuzhicai-pi:test", baseImage: "registry.example.test/base:latest",
      } })["base-image"];
    });
    vi.stubEnv("PATH", bin + delimiter + (process.env.PATH ?? ""));
    try {
      const result = await invoke(["build", "--base-image", "--json"]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        image: "yuzhicai-pi:test", engine: "docker", platform: "linux/amd64",
      });
      expect(result.stderr).toContain("build-stdout");
      expect(result.stderr).toContain("build-stderr");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects combining base image and backend template build selection", async () => {
    const result = await invoke(["build", "--base-image", "--backend", "aliyun"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--base-image");
  });

  it("builds all configured sizes in order and reports their IDs", async () => {
    const buildTemplate = vi.fn(async (_signal: AbortSignal | undefined, size: string) => ({
      alias: size, templateId: `tmpl-${size}`,
    }));
    const result = await invoke(["build", "--backend", "cloud", "--json"], (runtime, backend) => {
      const declarations = parseConfig({ backends: { cloud: {
        driver: "e2b", provider: "aliyun", build: { region: "cn-beijing", teamId: "team", sizes: ["1c1g", "1c2g"] },
      } } });
      runtime.core.config.backends.cloud = declarations.backends.cloud!;
      Object.assign(backend, { buildTemplate });
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ backend: "cloud", templates: [
      { alias: "1c1g", templateId: "tmpl-1c1g" },
      { alias: "1c2g", templateId: "tmpl-1c2g" },
    ] });
    expect(buildTemplate.mock.calls.map(([, size]) => size)).toEqual(["1c1g", "1c2g"]);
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
        stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : command.argv[3] === "sh" ? "foreground" : "",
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
        exitCode: command.argv[3] === "exit" ? 23 : 0,
        stdout: command.argv.includes("rev-parse") ? "a82f9c1\n" : "",
        stderr: command.argv[3] === "exit" ? "command-stderr\n" : "",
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

  it("resolves a referenced authorization before sandbox creation and checks it in doctor", async () => {
    const secret = "YZC_TEST_NAMED_AUTHORIZATION";
    const privateConfig = parseConfig({
      ...config,
      authorization: { gitlab: { host: "example.test", type: "gitlab", args: [`env:${secret}`] } },
      projects: { app: { ...config.projects.app, trusted: true, authorizations: ["gitlab"] } },
    });
    await store.update((draft) => { Object.assign(draft, privateConfig); });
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
    try {
      const doctor = await invoke(["doctor", "--json"], (runtime) => {
        runtime.config.backends = {};
      });
      expect(doctor.exitCode).toBe(4);
      expect(JSON.parse(doctor.stdout)).toContainEqual(expect.objectContaining({
        name: "authorization.gitlab", status: "fail", message: expect.stringContaining(secret),
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns usage exit code 2 for invalid commands", async () => {
    const result = await invoke(["not-a-command"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("unknown command");
  });
});
