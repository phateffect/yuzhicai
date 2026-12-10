import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../../src/config/paths.js";
import {
  parseConfig,
  projectIdFromRepository,
  projectNetworkProfile,
  type Config,
  type ProjectSpec,
} from "../../src/config/schema.js";
import { ConfigStore } from "../../src/config/store.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "yzc-config-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function publicProject(): ProjectSpec {
  return {
    repository: "https://example.test/team/app.git",
    backends: ["local"],
    enabled: true,
    trusted: false,
  };
}

function configWithPrivateProfile(): Config {
  return parseConfig({
    defaults: { backend: "local", network: "company" },
    backends: { local: { driver: "gondolin", template: "coding-base" } },
    "network-profiles": {
      company: {
        headers: { "git.example.test": { Authorization: "env:GIT_READONLY_AUTH" } },
      },
    },
    projects: { app: { ...publicProject(), network: "company", trusted: true } },
  });
}

describe("resolvePaths", () => {
  it("honors XDG directories and explicit overrides", () => {
    const xdg = resolvePaths({
      home: "/home/test",
      env: { XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "/data" },
    });
    expect(xdg.configFile).toBe("/cfg/yuzhicai/config.toml");
    expect(xdg.stateDir).toBe("/data/yuzhicai");
    expect(xdg.databaseFile).toBe("/data/yuzhicai/yuzhicai.db");

    const overridden = resolvePaths({ home: "/home/test", env: {}, configFile: "/tmp/custom.toml", stateDir: "/tmp/state" });
    expect(overridden.configFile).toBe("/tmp/custom.toml");
    expect(overridden.snapshotsDir).toBe("/tmp/state/snapshots");
  });
});

it("keeps managed aliases derived after TOML updates", async () => {
  const store = new ConfigStore(join(await temporaryDirectory(), "config.toml"));
  const config = parseConfig({
    backends: { cloud: { driver: "e2b", provider: "aliyun", build: { region: "cn-beijing", teamId: "team", cpu: 1, memoryGiB: 1 } } },
  });
  await store.update((draft) => { Object.assign(draft, config); });
  expect((await store.load()).backends.cloud?.template).toBe("1c1g");
  expect(await readFile(store.configFile, "utf8")).not.toContain('template =');
  const updated = await store.update((draft) => {
    const spec = draft.backends.cloud;
    if (spec?.driver !== "e2b" || !spec.build) throw new Error("Expected managed E2B");
    spec.build.cpu = 2;
    spec.build.memoryGiB = 8;
  });
  expect(updated.backends.cloud?.template).toBe("2c8g");
});

it("round-trips a list of managed sizes without serializing derived resources", async () => {
  const store = new ConfigStore(join(await temporaryDirectory(), "config.toml"));
  const config = parseConfig({
    backends: { cloud: { driver: "e2b", provider: "aliyun", build: {
      region: "cn-beijing", teamId: "team", sizes: ["1c1g", "1c2g"], env: { MISE_LOG_LEVEL: "debug" },
    } } },
  });
  await store.update((draft) => { Object.assign(draft, config); });
  expect(await store.load()).toEqual(config);
  const source = await readFile(store.configFile, "utf8");
  expect(source).toContain("sizes =");
  expect(source).not.toMatch(/^cpu =|^memoryGiB =/m);
});

describe("parseConfig", () => {
  it("parses defaults and preserves secret references", () => {
    const config = configWithPrivateProfile();
    expect(config.backends.local).toMatchObject({ vmm: "krun", concurrency: 3, memory: "2G", cpus: 2 });
    expect(config.projects.app).toMatchObject({ workspace: "/workspace/app", enabled: true, trusted: true });
    expect(config["network-profiles"].company?.headers["git.example.test"]?.Authorization).toBe("env:GIT_READONLY_AUTH");
  });

  it.each([
    { sizes: ["1c1g", "1c1g"] },
    { sizes: ["01c1g"] },
    { sizes: ["1c1g"], cpu: 1, memoryGiB: 1 },
    { sizes: ["1c1g"], env: { TOKEN: "env:BUILD_TOKEN" } },
  ])("rejects an invalid Aliyun template build declaration %#", (build) => {
    expect(() => parseConfig({ backends: { cloud: {
      driver: "e2b", provider: "aliyun", build: { region: "cn-beijing", teamId: "team", ...build },
    } } })).toThrow();
  });

  it("supports QEMU as an explicit Gondolin VMM", () => {
    const config = parseConfig({
      backends: { local: { driver: "gondolin", template: "coding-base", vmm: "qemu" } },
    });
    expect(config.backends.local).toMatchObject({ vmm: "qemu" });
  });

  it("parses common and named authorization environments", () => {
    const config = parseConfig({
      defaults: { env: { HTTPS_PROXY: "http://proxy.example.test:1080", COMMON: "literal" } },
      authorization: {
        gitlab: {
          host: "git.example.test", type: "gitlab", args: ["env:GITLAB_PAT"],
          env: { GIT_CONFIG_COUNT: "1", DUMMY_PASSWORD: "not-a-secret" },
        },
      },
      projects: { app: { ...publicProject(), backends: [], trusted: true, authorizations: ["gitlab"] } },
    });
    expect(config.defaults.env).toEqual({ HTTPS_PROXY: "http://proxy.example.test:1080", COMMON: "literal" });
    expect(config.authorization.gitlab?.env).toEqual({ GIT_CONFIG_COUNT: "1", DUMMY_PASSWORD: "not-a-secret" });
  });

  it("parses and normalizes default hosts", () => {
    const config = parseConfig({
      defaults: { hosts: {
        "192.168.1.11": ["BJU", "bju-ext-001"],
        "2001:db8::11": ["v6"],
      } },
    });
    expect(config.defaults.hosts).toEqual({
      "192.168.1.11": ["bju", "bju-ext-001"],
      "2001:db8::11": ["v6"],
    });
  });

  it.each([
    { defaults: { hosts: { "999.192.168.1.11": ["bju"] } } },
    { defaults: { hosts: { "192.168.1.11\n10.0.0.1": ["bju"] } } },
    { defaults: { hosts: { "192.168.1.11": [] } } },
    { defaults: { hosts: { "192.168.1.11": ["bad host"] } } },
    { defaults: { hosts: { "192.168.1.11": ["bju\nother"] } } },
    { defaults: { hosts: { "192.168.1.11": ["bju\0other"] } } },
  ])("rejects invalid or injectable default hosts %#", (input) => {
    expect(() => parseConfig(input)).toThrow();
  });

  it("parses base image build declarations", () => {
    const config = parseConfig({
      "base-image": {
        image: "registry.example.test/team/yuzhicai:1.8.0",
        baseImage: "registry.example.test/runtime/base:v0.0.52",
        engine: "podman",
        platform: "linux/amd64",
        miseDefaultTools: ["fd@10.5.2", "rg@16.0.0"],
        proxy: "http://proxy.example.test:1080",
        noProxy: "localhost,127.0.0.1",
      },
    });
    expect(config["base-image"]).toEqual({
      image: "registry.example.test/team/yuzhicai:1.8.0",
      baseImage: "registry.example.test/runtime/base:v0.0.52",
      engine: "podman",
      platform: "linux/amd64",
      dockerfile: "images/yuzhicai-pi/Dockerfile",
      context: "images/yuzhicai-pi",
      miseDefaultTools: ["fd@10.5.2", "rg@16.0.0"],
      proxy: "http://proxy.example.test:1080",
      noProxy: "localhost,127.0.0.1",
    });
  });

  it("omits the build engine and fixes the platform to linux/amd64", () => {
    const config = parseConfig({ "base-image": {
      image: "yuzhicai-pi:local",
      baseImage: "registry.example.test/runtime/base:v0.0.52",
    } });
    expect(config["base-image"]?.engine).toBeUndefined();
    expect(config["base-image"]?.platform).toBe("linux/amd64");
  });

  it.each([
    { image: "bad image", baseImage: "registry.example.test/base:latest" },
    { image: "yuzhicai:test", baseImage: "registry.example.test/base:latest", platform: "linux/arm64" },
    { image: "yuzhicai:test", baseImage: "registry.example.test/base:latest", miseDefaultTools: [] },
    { image: "yuzhicai:test", baseImage: "registry.example.test/base:latest", miseDefaultTools: ["fd@latest bad"] },
    { image: "yuzhicai:test", baseImage: "registry.example.test/base:latest", proxy: "http://user:secret@proxy.example.test" },
    { image: "yuzhicai:test", baseImage: "registry.example.test/base:latest", proxy: "socks5://proxy.example.test" },
    { image: "yuzhicai:test", baseImage: "registry.example.test/base:latest", noProxy: "localhost\nother" },
  ])("rejects unsafe base image build declarations %#", (declaration) => {
    expect(() => parseConfig({ "base-image": declaration })).toThrow();
  });

  it("rejects removed prepareEnv declarations", () => {
    expect(() => parseConfig({
      projects: { app: { ...publicProject(), backends: [], prepareEnv: { MISE_LOG_LEVEL: "debug" } } },
    })).toThrow(/prepareEnv/);
  });

  it.each([
    { defaults: { env: { TOKEN: "env:HOST_TOKEN" } } },
    { defaults: { env: { "INVALID-NAME": "value" } } },
    { defaults: { env: { NUL: "before\0after" } } },
    { authorization: { gitlab: { host: "git.example.test", type: "gitlab", args: ["env:PAT"], env: { TOKEN: "env:HOST_TOKEN" } } } },
    { authorization: { gitlab: { host: "git.example.test", type: "gitlab", args: ["env:PAT"], env: { "INVALID-NAME": "value" } } } },
    { authorization: { gitlab: { host: "git.example.test", type: "gitlab", args: ["env:PAT"], env: { NUL: "before\0after" } } } },
  ])("rejects unsafe common or named authorization environments %#", (input) => {
    expect(() => parseConfig(input)).toThrow();
  });

  it("rejects environments on inline network profile authorizations", () => {
    expect(() => parseConfig({
      "network-profiles": { private: { authorization: [{
        host: "git.example.test", type: "gitlab", args: ["env:PAT"], env: { COMMON: "value" },
      }] } },
    })).toThrow(/named authorization/i);
  });

  it.each([
    "http://example.test/app.git",
    "https://user:password@example.test/app.git",
    "ssh://git@example.test/app.git",
  ])("rejects insecure or credentialed repository URL %s", (repository) => {
    expect(() => parseConfig({ projects: { app: { ...publicProject(), repository } } })).toThrow(/HTTPS|credentials/i);
  });

  it("rejects wildcard hosts and literal secrets", () => {
    expect(() => parseConfig({
      "network-profiles": {
        company: { headers: { "*.example.test": { Authorization: "env:TOKEN" } } },
      },
    })).toThrow(/exact host/i);
    expect(() => parseConfig({
      "network-profiles": {
        company: { headers: { "git.example.test": { Authorization: "Bearer real-token" } } },
      },
    })).toThrow(/env:/i);
  });

  it("rejects unknown backends, profiles and unsafe project IDs", () => {
    expect(() => parseConfig({ projects: { app: publicProject() } })).toThrow(/unknown backend/i);
    expect(() => parseConfig({ projects: { app: { ...publicProject(), backends: [], network: "missing" } } })).toThrow(/unknown network/i);
    expect(() => parseConfig({ projects: { "../app": { ...publicProject(), backends: [] } } })).toThrow(/project ID/i);
  });

  it("requires explicit trust for profiles containing credentials", () => {
    const config = configWithPrivateProfile();
    config.projects.app!.trusted = false;
    expect(() => projectNetworkProfile(config, "app")).toThrow(/trusted/i);
    expect(() => parseConfig({
      backends: { local: { driver: "gondolin", template: "coding-base" } },
      "network-profiles": config["network-profiles"],
      projects: { app: { ...publicProject(), network: "company" } },
    })).toThrow(/trusted/i);
  });

  it("validates named authorization references and trust at config load", () => {
    const shared = { authorization: { gitlab: { host: "git.example.test", type: "gitlab", args: ["env:PAT"] } } };
    const project = { ...publicProject(), backends: [], trusted: true };
    expect(() => parseConfig({ ...shared, projects: { app: { ...project, authorizations: ["missing"] } } }))
      .toThrow(/app.*unknown authorization.*missing/i);
    expect(() => parseConfig({ ...shared, projects: { app: { ...project, trusted: false, authorizations: ["gitlab"] } } }))
      .toThrow(/trusted/i);
  });

  it("rejects conflicting Authorization headers across references and runtime profiles", () => {
    const input = {
      authorization: {
        gitlab: { host: "GIT.example.test", type: "gitlab", args: ["env:PAT"] },
        legacy: { host: "git.example.test", type: "header", args: ["authorization", "env:LEGACY"] },
      },
      "network-profiles": { legacy: { headers: { "git.example.test": { authorization: "env:LEGACY" } } } },
    };
    const project = { ...publicProject(), backends: [], trusted: true, authorizations: ["gitlab"] };
    const config = parseConfig({ ...input, projects: { app: project } });
    expect(() => projectNetworkProfile(config, "app", "legacy")).toThrow(/duplicate Authorization.*git\.example\.test/i);
    expect(() => parseConfig({ ...input, projects: { app: { ...project, authorizations: ["gitlab", "legacy"] } } }))
      .toThrow(/duplicate Authorization.*git\.example\.test/i);
  });

  it("validates path rules and positive limits", () => {
    expect(() => parseConfig({ defaults: { retention: 0 } })).toThrow();
    expect(() => parseConfig({
      "network-profiles": { public: { paths: { "example.test": { allow: ["relative"] } } } },
    })).toThrow(/absolute/i);
  });

  it("derives a safe project ID from a repository", () => {
    expect(projectIdFromRepository("https://example.test/team/My%20App.git")).toBe("my-app");
    expect(projectIdFromRepository("https://example.test/team/app/")).toBe("app");
  });
});

describe("ConfigStore", () => {
  it("round-trips inline default hosts through TOML", async () => {
    const store = new ConfigStore(join(await temporaryDirectory(), "config.toml"));
    await writeFile(store.configFile, [
      "[defaults]",
      'hosts = { "192.168.1.11" = ["bju", "bju-ext-001"], "2001:db8::11" = ["v6"] }',
      "",
    ].join("\n"));
    const config = await store.load();
    expect(config.defaults.hosts).toEqual({
      "192.168.1.11": ["bju", "bju-ext-001"],
      "2001:db8::11": ["v6"],
    });

    await store.update(() => {});
    expect(await store.load()).toEqual(config);
    expect(await readFile(store.configFile, "utf8")).toContain("192.168.1.11");
  });

  it("round-trips a base image build declaration through TOML", async () => {
    const store = new ConfigStore(join(await temporaryDirectory(), "config.toml"));
    const config = parseConfig({
      "base-image": {
        image: "yuzhicai-pi:local",
        baseImage: "registry.example.test/runtime/base:v0.0.52",
        miseDefaultTools: ["fd@latest", "rg@latest", "pi@latest"],
      },
    });
    await store.update((draft) => { Object.assign(draft, config); });
    expect((await store.load())["base-image"]).toEqual(config["base-image"]);
    expect(await readFile(store.configFile, "utf8")).toContain("[base-image]");
  });

  it("round-trips a shared authorization and applies it to each referencing project", async () => {
    const store = new ConfigStore(join(await temporaryDirectory(), "config.toml"));
    const gitlab = {
      host: "git.example.test", type: "basic_auth", args: ["oauth2", "env:GITLAB_PAT"],
      env: { DUMMY_USERNAME: "readonly", SHARED: "authorization" },
    };
    const nexus = { host: "nexus.example.test", type: "basic_auth", args: ["reader", "env:NEXUS_PASSWORD"] };
    const project = { ...publicProject(), backends: [], trusted: true, authorizations: ["gitlab"] };
    const config = parseConfig({
      defaults: { env: { HTTPS_PROXY: "http://proxy.example.test:1080", SHARED: "common" } },
      authorization: { gitlab, nexus },
      "network-profiles": { restricted: { allowed: ["git.example.test"] } },
      projects: { app: project, other: { ...project, authorizations: ["gitlab", "nexus"] } },
    });
    await store.update((draft) => { Object.assign(draft, config); });
    const saved = await store.load();
    expect(saved).toEqual(config);
    expect(projectNetworkProfile(saved, "app").authorization).toEqual([gitlab]);
    expect(projectNetworkProfile(saved, "other").authorization).toEqual([gitlab, nexus]);
    expect(projectNetworkProfile(saved, "app", "restricted")).toMatchObject({
      allowed: ["git.example.test"], authorization: [gitlab],
    });
    expect(saved["network-profiles"].restricted?.authorization).toBeUndefined();
  });

  it("loads a missing file as empty config and atomically round-trips TOML", async () => {
    const directory = await temporaryDirectory();
    const configFile = join(directory, "nested", "config.toml");
    const store = new ConfigStore(configFile);
    expect(await store.load()).toEqual(parseConfig({}));

    await store.update((config) => {
      config.backends.local = { driver: "gondolin", template: "coding-base", concurrency: 3, vmm: "krun", memory: "2G", cpus: 2 };
      config.projects.app = publicProject();
      config["network-profiles"].company = {
        allowed: [],
        denied: [],
        headers: { "git.example.test": { Authorization: "env:GIT_READONLY_AUTH" } },
        paths: {},
      };
    });

    const text = await readFile(configFile, "utf8");
    expect(text).toContain("env:GIT_READONLY_AUTH");
    expect((await store.load()).projects.app?.repository).toBe(publicProject().repository);
    expect(await readdir(join(directory, "nested"))).toEqual(["config.toml"]);
  });

  it("serializes concurrent updates without losing projects", async () => {
    const directory = await temporaryDirectory();
    const store = new ConfigStore(join(directory, "config.toml"));
    await Promise.all(Array.from({ length: 12 }, (_, index) => store.update((config) => {
      config.projects[`app-${index}`] = { ...publicProject(), backends: [] };
    })));
    expect(Object.keys(await store.load())).not.toHaveLength(0);
    expect(Object.keys((await store.load()).projects)).toHaveLength(12);
  });

  it("does not write when an update is invalid", async () => {
    const directory = await temporaryDirectory();
    const configFile = join(directory, "config.toml");
    const store = new ConfigStore(configFile);
    await expect(store.update((config) => {
      config.projects.app = { ...publicProject(), repository: "https://user:secret@example.test/app.git" };
    })).rejects.toThrow(/credentials/i);
    await expect(readFile(configFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(directory)).toEqual([]);
  });
});
