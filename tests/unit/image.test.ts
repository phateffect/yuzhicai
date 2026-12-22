import { Writable } from "node:stream";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultMiseTools, parseConfig, type AliyunBackendSpec } from "../../src/config/schema.js";
import {
  assertRegistryLogin,
  buildImage,
  detectImageEngine,
  imageBuildArguments,
  imageBuildPlan,
  imageRegistryHost,
  registryLogin,
  type EngineCommand,
  type EngineRunner,
} from "../../src/images/base.js";

function backend(image: Record<string, unknown> = {}) {
  const config = parseConfig({
    backend: {
      provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "tmpl-existing",
      image: {
        tag: "registry.example.test/team/yuzhicai:1.8.0",
        baseImage: "registry.example.test/runtime/base:v0.0.52",
        engine: "podman",
        extraMiseTools: ["pi@latest", "fd@13.0.0"],
        proxy: "http://proxy.example.test:1080",
        noProxy: "localhost,127.0.0.1",
        ...image,
      },
    },
  });
  return config.backend as AliyunBackendSpec;
}

const directories: string[] = [];
const stubs: Array<() => void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  stubs.splice(0).forEach((restore) => restore());
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "yzc-image-"));
  directories.push(directory);
  return directory;
}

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

const sink = () => new Writable({ write: (_chunk, _encoding, done) => done() });

function recordingRunner() {
  const commands: EngineCommand[] = [];
  const runner: EngineRunner = async (command) => { commands.push(command); };
  return { runner, commands };
}

/** Puts fake `docker`, `podman` and credential-helper scripts on PATH and logs every invocation. */
async function fakeEngines() {
  const directory = await temporaryDirectory();
  const log = join(directory, "engine.log");
  const bin = join(directory, "bin");
  await mkdir(bin);
  // `podman login --get-login` reports the login state; Docker's state is read from its config and helpers.
  const engine = [
    "#!/bin/sh",
    '{ printf "args:"; for arg in "$@"; do printf " [%s]" "$arg"; done; printf "\\n"; } >> "$YZC_ENGINE_LOG"',
    'case "$1" in',
    '  login) if [ "$YZC_FAKE_LOGGED_IN" = "1" ]; then printf "reader\\n"; else printf "not logged in\\n" >&2; exit 125; fi ;;',
    '  build) printf "build-stdout\\n"; printf "build-stderr\\n" >&2 ;;',
    '  push) printf "push-ok\\n" >&2 ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
  for (const name of ["docker", "podman"]) await writeFile(join(bin, name), engine, { mode: 0o700 });
  await writeFile(join(bin, "docker-credential-yzc-test"), [
    "#!/bin/sh",
    'printf "helper:%s\\n" "$1" >> "$YZC_ENGINE_LOG"',
    '[ "$1" = "list" ] || exit 1',
    'printf \'{"%s":"reader"}\\n\' "$YZC_FAKE_SERVER"',
    "",
  ].join("\n"), { mode: 0o700 });
  vi.stubEnv("PATH", bin + delimiter + (process.env.PATH ?? ""));
  vi.stubEnv("YZC_ENGINE_LOG", log);
  vi.stubEnv("DOCKER_CONFIG", join(directory, "docker-config"));
  return {
    directory,
    log,
    lines: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean),
    dockerConfig: async (config: unknown) => {
      await mkdir(join(directory, "docker-config"), { recursive: true });
      await writeFile(join(directory, "docker-config", "config.json"), JSON.stringify(config));
    },
  };
}

describe("image build plan", () => {
  it("installs the native toolchain in the built-in Aliyun image", async () => {
    const dockerfile = await readFile(new URL("../../images/aliyun/Dockerfile", import.meta.url), "utf8");
    const install = dockerfile.replaceAll("\\\n", " ").split("&&").find(step => step.includes("apt-get install") && step.includes("docker-cli"));
    expect(install?.split(/\s+/)).toEqual(expect.arrayContaining(["gcc", "libc6-dev", "zlib1g-dev", "binutils"]));
  });

  it("uses the provider's built-in Dockerfile and the regional official base image", () => {
    const plan = imageBuildPlan(parseConfig({
      backend: {
        provider: "aliyun", region: "cn-shanghai", teamId: "team-test", template: "tmpl-existing", image: { tag: "yuzhicai:local" },
      },
    }).backend as AliyunBackendSpec);
    expect(plan.dockerfile.replaceAll("\\", "/")).toMatch(/images\/aliyun\/Dockerfile$/);
    expect(plan.context.replaceAll("\\", "/")).toMatch(/images\/aliyun$/);
    expect(plan).toMatchObject({
      tag: "yuzhicai:local",
      platform: "linux/amd64",
      baseImage: "fc-e2b-registry.cn-shanghai.cr.aliyuncs.com/runtime/base:v0.0.52",
      miseTools: [...defaultMiseTools],
    });
  });

  it("appends extra tools after the defaults without duplicating them", () => {
    expect(imageBuildPlan(backend()).miseTools).toEqual(["fd@latest", "rg@latest", "pi@latest", "fd@13.0.0"]);
    expect(imageBuildPlan(backend({ extraMiseTools: ["rg@latest"] })).miseTools).toEqual(["fd@latest", "rg@latest"]);
  });

  it("maps the plan to Docker-compatible build arguments without any registry credential", () => {
    const plan = imageBuildPlan(backend());
    expect(imageBuildArguments(plan)).toEqual([
      "build",
      "--platform", "linux/amd64",
      "--file", plan.dockerfile,
      "--build-arg", "BASE_IMAGE=registry.example.test/runtime/base:v0.0.52",
      "--build-arg", "MISE_DEFAULT_TOOLS=fd@latest rg@latest pi@latest fd@13.0.0",
      "--build-arg", "BUILD_HTTP_PROXY=http://proxy.example.test:1080",
      "--build-arg", "BUILD_HTTPS_PROXY=http://proxy.example.test:1080",
      "--build-arg", "BUILD_NO_PROXY=localhost,127.0.0.1",
      "--tag", "registry.example.test/team/yuzhicai:1.8.0",
      plan.context,
    ]);
    expect(imageBuildArguments(imageBuildPlan(backend({ proxy: undefined, noProxy: undefined }))).some((arg) => arg.startsWith("BUILD_"))).toBe(false);
  });
});

describe("buildImage", () => {
  it("runs the configured engine without a shell and reports an unpushed image", async () => {
    const { runner, commands } = recordingRunner();
    const plan = imageBuildPlan(backend());
    const { stream, text } = capture();
    await expect(buildImage(plan, { push: false, runner, stderr: stream })).resolves.toEqual({
      image: plan.tag, engine: "podman", platform: "linux/amd64", pushed: false,
    });
    expect(commands).toEqual([{ engine: "podman", args: imageBuildArguments(plan) }]);
    expect(text()).toBe("");
  });

  it("confirms the engine's registry login before building and pushes after a successful build", async () => {
    const engines = await fakeEngines();
    vi.stubEnv("YZC_FAKE_LOGGED_IN", "1");
    const plan = imageBuildPlan(backend({ engine: "podman" }));
    const { stream, text } = capture();
    await expect(buildImage(plan, { push: true, stderr: stream })).resolves.toMatchObject({ engine: "podman", pushed: true });
    const recorded = (values: string[]) => `args: ${values.map((value) => `[${value}]`).join(" ")}`;
    expect(await engines.lines()).toEqual([
      recorded(["login", "--get-login", "registry.example.test"]),
      recorded(imageBuildArguments(plan)),
      recorded(["push", plan.tag]),
    ]);
    for (const line of ["build-stdout", "build-stderr", "push-ok"]) expect(text()).toContain(line);
    expect(text()).not.toContain("reader");
  });

  it("stops before building when the engine is not logged in to the registry", async () => {
    const engines = await fakeEngines();
    vi.stubEnv("YZC_FAKE_LOGGED_IN", "0");
    const plan = imageBuildPlan(backend({ engine: "podman" }));
    const build = buildImage(plan, { push: true, stderr: sink() });
    await expect(build).rejects.toThrow("podman is not logged in to registry.example.test");
    await expect(build).rejects.toMatchObject({ exitCode: 2, fix: "Run `podman login registry.example.test` first. yzc does not handle registry credentials for the local engine." });
    expect(await engines.lines()).toEqual(["args: [login] [--get-login] [registry.example.test]"]);

    vi.stubEnv("YZC_FAKE_LOGGED_IN", "1");
    // --no-push builds locally without asking for a login.
    await expect(buildImage(plan, { push: false, stderr: sink() })).resolves.toMatchObject({ pushed: false });
    expect((await engines.lines()).slice(1).map((line) => line.slice(0, "args: [build]".length))).toEqual(["args: [build]"]);
  });

  it("auto-detects the engine when the declaration omits it", async () => {
    const plan = imageBuildPlan(backend({ engine: undefined }));
    const { runner, commands } = recordingRunner();
    const detector = vi.fn(async () => "docker" as const);
    await expect(buildImage(plan, { push: false, runner, stderr: sink(), detectEngine: detector })).resolves.toMatchObject({
      engine: "docker", pushed: false,
    });
    expect(detector).toHaveBeenCalledWith(undefined);
    expect(commands[0]?.engine).toBe("docker");
  });

  it("tries Docker before Podman and rejects when neither engine is available", async () => {
    const probe = vi.fn(async (engine: "docker" | "podman") => engine === "podman");
    await expect(detectImageEngine(undefined, probe)).resolves.toBe("podman");
    expect(probe.mock.calls.map(([engine]) => engine)).toEqual(["docker", "podman"]);
    await expect(detectImageEngine(undefined, async () => false)).rejects.toThrow(/No available Docker or Podman build engine/);
  });
});

describe("registry login", () => {
  it("derives the registry host from the image reference", () => {
    expect(imageRegistryHost("registry.example.test/team/yuzhicai:1.8.0")).toBe("registry.example.test");
    expect(imageRegistryHost("localhost:5000/team/yuzhicai:1")).toBe("localhost:5000");
    expect(imageRegistryHost("registry:5000/team/yuzhicai:1")).toBe("registry:5000");
    expect(imageRegistryHost("team/yuzhicai:1.8.0")).toBeUndefined();
    expect(imageRegistryHost("yuzhicai:local")).toBeUndefined();
    expect(imageRegistryHost("yuzhicai.dev:local")).toBeUndefined();
  });

  it("asks podman for the logged-in user of the registry", async () => {
    const engines = await fakeEngines();
    vi.stubEnv("YZC_FAKE_LOGGED_IN", "0");
    expect(await registryLogin("podman", "registry.example.test")).toBe(false);
    expect(await registryLogin("podman", undefined)).toBe(false);
    vi.stubEnv("YZC_FAKE_LOGGED_IN", "1");
    expect(await registryLogin("podman", "registry.example.test")).toBe(true);
    await expect(assertRegistryLogin("podman", undefined)).resolves.toBeUndefined();
    expect((await engines.lines()).filter((line) => line.startsWith("args:"))).toEqual([
      "args: [login] [--get-login] [registry.example.test]",
      "args: [login] [--get-login] [docker.io]",
      "args: [login] [--get-login] [registry.example.test]",
      "args: [login] [--get-login] [docker.io]",
    ]);
  });

  it("reads Docker's stored login for the registry, Docker Hub included", async () => {
    const engines = await fakeEngines();
    expect(await registryLogin("docker", "registry.example.test")).toBe(false);

    await engines.dockerConfig({ auths: { "registry.example.test": {}, "other.example.test": { auth: "dTpQ" } } });
    expect(await registryLogin("docker", "registry.example.test")).toBe(false);
    expect(await registryLogin("docker", "other.example.test")).toBe(true);
    expect(await registryLogin("docker", "docker.io")).toBe(false);

    await engines.dockerConfig({ auths: { "https://index.docker.io/v1/": { auth: "dTpQ" } } });
    expect(await registryLogin("docker", undefined)).toBe(true);
    expect(await registryLogin("docker", "docker.io")).toBe(true);
    expect(await engines.lines()).toEqual([]);
  });

  it("asks Docker's credential helper when the config delegates to one", async () => {
    const engines = await fakeEngines();
    vi.stubEnv("YZC_FAKE_SERVER", "registry.example.test");
    await engines.dockerConfig({ auths: { "registry.example.test": {} }, credsStore: "yzc-test" });
    expect(await registryLogin("docker", "registry.example.test")).toBe(true);
    // A helper stores Docker Hub under its index URL.
    vi.stubEnv("YZC_FAKE_SERVER", "https://index.docker.io/v1/");
    expect(await registryLogin("docker", undefined)).toBe(true);
    expect(await registryLogin("docker", "quay.io")).toBe(false);
    // A registry-specific helper wins over the default store.
    vi.stubEnv("YZC_FAKE_SERVER", "quay.io");
    await engines.dockerConfig({ auths: {}, credsStore: "yzc-test", credHelpers: { "quay.io": "yzc-test" } });
    expect(await registryLogin("docker", "quay.io")).toBe(true);
    expect(await registryLogin("docker", "registry.example.test")).toBe(false);
    expect(await engines.lines()).toEqual(Array<string>(5).fill("helper:list"));
  });

  it("fails a missing or unusable helper closed and explains the fix", async () => {
    const engines = await fakeEngines();
    await engines.dockerConfig({ credsStore: "missing" });
    expect(await registryLogin("docker", "registry.example.test")).toBe(false);
    await expect(assertRegistryLogin("docker", undefined)).rejects.toMatchObject({
      exitCode: 2,
      message: "docker is not logged in to docker.io",
      fix: "Run `docker login docker.io` first. yzc does not handle registry credentials for the local engine.",
    });
    await engines.dockerConfig({ credsStore: "yzc-test", auths: { "registry.example.test": {} } });
    vi.stubEnv("YZC_FAKE_SERVER", "other.example.test");
    expect(await registryLogin("docker", "registry.example.test")).toBe(false);
  });
});
