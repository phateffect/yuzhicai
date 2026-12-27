import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../../src/config/paths.js";
import {
  aliyunTemplateSpec,
  backendTemplateRef,
  parseConfig,
  parseConfigSources,
  phaseNetworkProfile,
  projectIdFromRepository,
  type AliyunBackendSpec,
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

function project(overrides: Partial<ProjectSpec> = {}): ProjectSpec {
  return {
    repository: "https://example.test/team/app.git",
    enabled: true,
    trusted: false,
    snapshot: { authorizations: [], envs: {} },
    runtime: { authorizations: [], envs: {} },
    ...overrides,
  };
}

const gitlab = { host: "git.example.test", type: "gitlab", args: { token: "env:GITLAB_PAT" } } as const;
const nexus = {
  host: "nexus.example.test", type: "basic_auth",
  args: { userName: "readonlyUser", password: "env:NEXUS_PASSWORD" },
  availableInRuntime: true,
} as const;
const registryAuth = { username: "reader", password: "env:REGISTRY_PASSWORD" } as const;

function aliyun(template: unknown = { specs: ["2c8g", "1c2g"] }, extra: Record<string, unknown> = {}) {
  return { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template, ...extra };
}

describe("resolvePaths", () => {
  it("places authorizations.toml and runtime.toml beside config.toml", () => {
    const xdg = resolvePaths({
      home: "/home/test",
      env: { XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "/data" },
    });
    expect(xdg.configFile).toBe("/cfg/yuzhicai/config.toml");
    expect(xdg.authorizationsFile).toBe("/cfg/yuzhicai/authorizations.toml");
    expect(xdg.runtimeFile).toBe("/cfg/yuzhicai/runtime.toml");
    expect(xdg.stateDir).toBe("/data/yuzhicai");
    expect(xdg.databaseFile).toBe("/data/yuzhicai/yuzhicai.db");

    const overridden = resolvePaths({ home: "/home/test", env: {}, configFile: "/tmp/custom.toml", stateDir: "/tmp/state" });
    expect(overridden.configFile).toBe("/tmp/custom.toml");
    expect(overridden.authorizationsFile).toBe("/tmp/authorizations.toml");
    expect(overridden.runtimeFile).toBe("/tmp/runtime.toml");
    expect(overridden.jobsDir).toBe("/tmp/state/jobs");
  });
});

describe("parseConfig", () => {
  it("parses one backend with its image, registry and managed template", () => {
    const config = parseConfig({
      backend: aliyun(
        { specs: ["2c8g", "1c2g"], vpcId: "vpc-a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a" },
        {
          image: {
            tag: "registry.example.test/team/yuzhicai:1.8.0",
            extraMiseTools: ["pi@latest"],
            proxy: "http://proxy.example.test:1080",
            noProxy: "localhost,127.0.0.1",
          },
          imageRegistry: { auth: registryAuth },
        },
      ),
      defaults: { hosts: { "192.168.1.11": ["BJU", "bju-ext-001"] } },
      authorizations: { gitlab: { ...gitlab, env: { GIT_TERMINAL_PROMPT: "0" } }, nexus },
      projects: {
        app: project({
          trusted: true,
          snapshot: { authorizations: ["gitlab", "nexus"], envs: { GRADLE_USER_HOME: "/opt/gradle" } },
          runtime: { authorizations: ["nexus"], envs: { ORG_GRADLE_PROJECT_nexusUsername: "fakeUser" } },
        }),
      },
    });
    expect(config.backend).toMatchObject({
      provider: "aliyun",
      apiKey: "env:E2B_API_KEY",
      aliyunAccessKeyId: "env:ALIBABA_CLOUD_ACCESS_KEY_ID",
      aliyunAccessKeySecret: "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET",
      concurrency: 3,
      timeoutMs: 1_800_000,
      image: { tag: "registry.example.test/team/yuzhicai:1.8.0", push: true, extraMiseTools: ["pi@latest"] },
      imageRegistry: { auth: registryAuth },
      template: {
        specs: ["2c8g", "1c2g"], diskGiB: 15, internetAccess: true, buildTimeoutMs: 1_200_000,
        vpcId: "vpc-a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a",
      },
    });
    expect(config.defaults).toEqual({ retention: 3, concurrency: 4, hosts: { "192.168.1.11": ["bju", "bju-ext-001"] } });
    expect(config.authorizations.gitlab).toEqual({ ...gitlab, env: { GIT_TERMINAL_PROMPT: "0" }, availableInRuntime: false });
    expect(config.authorizations.nexus).toEqual(nexus);
    expect(config.projects.app).toMatchObject({
      workspace: "/workspace/app",
      snapshot: { authorizations: ["gitlab", "nexus"], envs: { GRADLE_USER_HOME: "/opt/gradle" } },
      runtime: { authorizations: ["nexus"], envs: { ORG_GRADLE_PROJECT_nexusUsername: "fakeUser" } },
    });
  });

  it("resolves the managed template from the backend and prefers the built image", () => {
    const config = parseConfig({
      backend: aliyun({ specs: ["2c8g", "1c2g"] }, { image: { tag: "registry.example.test/team/yuzhicai:1.8.0" }, imageRegistry: { auth: registryAuth } }),
    });
    const backend = config.backend as AliyunBackendSpec;
    expect(aliyunTemplateSpec(backend)).toEqual({
      region: "cn-beijing",
      teamId: "team-test",
      accessKeyId: "env:ALIBABA_CLOUD_ACCESS_KEY_ID",
      accessKeySecret: "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET",
      specs: ["2c8g", "1c2g"],
      cpu: 2,
      memoryGiB: 8,
      diskGiB: 15,
      buildTimeoutMs: 1_200_000,
      image: "registry.example.test/team/yuzhicai:1.8.0",
      internetAccess: true,
      registryAuth,
    });
    expect(backendTemplateRef(backend)).toBe("2c8g");

    const overridden = parseConfig({
      backend: aliyun({ cpu: 1, memoryGiB: 1, image: "registry.example.test/team/yuzhicai:2.0.0", env: undefined }),
    }).backend as AliyunBackendSpec;
    expect(aliyunTemplateSpec(overridden)).toMatchObject({ cpu: 1, memoryGiB: 1, image: "registry.example.test/team/yuzhicai:2.0.0" });
    expect(backendTemplateRef(overridden)).toBe("1c1g");
  });

  it("accepts an existing Template ID, a single size and literal or referenced AccessKey IDs", () => {
    const syntheticId = "LTAI" + "0".repeat(20);
    const backend = parseConfig({
      backend: aliyun("tmpl-existing", { aliyunAccessKeyId: syntheticId }),
    }).backend as AliyunBackendSpec;
    expect(backend.aliyunAccessKeyId).toBe(syntheticId);
    expect(backendTemplateRef(backend)).toBe("tmpl-existing");
    expect(aliyunTemplateSpec(backend)).toBeUndefined();

    const single = parseConfig({ backend: aliyun({ cpu: 4, memoryGiB: 16 }) }).backend as AliyunBackendSpec;
    expect(aliyunTemplateSpec(single)).toMatchObject({ cpu: 4, memoryGiB: 16 });
    expect(aliyunTemplateSpec(single)).not.toHaveProperty("specs");
    expect(backendTemplateRef(single)).toBe("4c16g");

    for (const accessKeyId of ["has space", "env:BAD-NAME", ""]) {
      expect(() => parseConfig({ backend: aliyun({}, { aliyunAccessKeyId: accessKeyId }) })).toThrow();
    }
    expect(() => parseConfig({ backend: aliyun({}, { aliyunAccessKeySecret: "literal-secret" }) })).toThrow(/env:/);
  });

  it("accepts only the Aliyun provider", () => {
    expect(() => parseConfig({ backend: { provider: "gondolin", template: "coding-base" } })).toThrow(/aliyun/);
    expect(() => parseConfig({ backend: { provider: "volcengine", region: "cn-beijing", teamId: "team-test", template: "tmpl" } })).toThrow(/aliyun/);
  });

  it.each([
    ["duplicate specs", { specs: ["1c1g", "1c1g"] }],
    ["malformed specs", { specs: ["01c1g"] }],
    ["specs with cpu", { specs: ["1c1g"], cpu: 1, memoryGiB: 1 }],
    ["neither specs nor cpu", { diskGiB: 20 }],
    ["partial VPC", { cpu: 1, memoryGiB: 1, vpcId: "vpc-a" }],
    ["malformed VPC", { cpu: 1, memoryGiB: 1, vpcId: "vpc_a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a" }],
    ["install env with an image", { cpu: 1, memoryGiB: 1, image: "registry.example.test/team/yuzhicai:1", env: { MISE_LOG_LEVEL: "debug" } }],
    ["secret install env", { cpu: 1, memoryGiB: 1, env: { TOKEN: "env:BUILD_TOKEN" } }],
    ["zero build timeout", { cpu: 1, memoryGiB: 1, buildTimeoutMs: 0 }],
  ])("rejects an invalid template declaration: %s", (_name, template) => {
    expect(() => parseConfig({ backend: aliyun(template) })).toThrow();
  });

  it("requires a template and ties the registry to an image", () => {
    expect(() => parseConfig({ backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test" } })).toThrow(/template/i);
    expect(() => parseConfig({ backend: aliyun("tmpl-existing", { imageRegistry: { auth: registryAuth } }) })).toThrow(/imageRegistry.*image/);
    expect(() => parseConfig({ backend: aliyun("tmpl-existing", { imageRegistry: { auth: { username: "reader", password: "literal" } } }) })).toThrow(/env:/);
  });

  it.each([
    { tag: "bad tag" },
    { tag: "" },
    { tag: "team/yuzhicai\n" },
    { tag: "registry.example.test/team/yuzhicai:1", extraMiseTools: ["pi@latest rg"] },
    { tag: "registry.example.test/team/yuzhicai:1", proxy: "http://user:secret@proxy.example.test" },
    { tag: "registry.example.test/team/yuzhicai:1", proxy: "socks5://proxy.example.test" },
    { tag: "registry.example.test/team/yuzhicai:1", noProxy: "localhost\nother" },
    { tag: "registry.example.test/team/yuzhicai:1", baseImage: "registry.example.test/base:v1", engine: "buildah" },
  ])("rejects unsafe image declarations %#", (image) => {
    expect(() => parseConfig({ backend: aliyun("tmpl-existing", { image }) })).toThrow();
  });

  it("accepts an image without pushing it", () => {
    const backend = parseConfig({
      backend: aliyun({ specs: ["1c1g"] }, { image: { tag: "yuzhicai:local", push: false } }),
    }).backend as AliyunBackendSpec;
    expect(backend.image).toEqual({ tag: "yuzhicai:local", push: false, extraMiseTools: [] });
    expect(aliyunTemplateSpec(backend)?.image).toBe("yuzhicai:local");
  });

  it.each([
    ["backends", { backends: { aliyun: { driver: "e2b" } } }],
    ["base-image", { "base-image": { image: "yuzhicai:test", baseImage: "registry.example.test/base:v1" } }],
    ["defaults.backend", { defaults: { backend: "aliyun" } }],
    ["network-profiles.company.headers", { "network-profiles": { company: { headers: { "git.example.test": { Authorization: "env:TOKEN" } } } } }],
    ["network-profiles.company.authorization", { "network-profiles": { company: { authorization: [gitlab] } } }],
    ["authorization", { authorization: { gitlab } }],
    ["projects.app.backends", { projects: { app: { ...project(), backends: [] } } }],
    ["projects.app.authorizations", { projects: { app: { ...project(), authorizations: ["gitlab"] } } }],
    ["projects.app.env", { projects: { app: { ...project(), env: { TOKEN: "value" } } } }],
    ["projects.app.prepareEnv", { projects: { app: { ...project(), prepareEnv: { MISE_LOG_LEVEL: "debug" } } } }],
    ["backend.driver", { projects: { app: project() }, backend: { provider: "aliyun", driver: "e2b" } }],
  ])("rejects the removed %s key", (key, input) => {
    expect(() => parseConfig(input as Record<string, unknown>)).toThrow(new RegExp(key.split(".").at(-1)!));
  });

  it("parses and normalizes default hosts", () => {
    const config = parseConfig({ defaults: { hosts: { "192.168.1.11": ["BJU", "bju-ext-001"], "2001:db8::11": ["v6"] } } });
    expect(config.defaults.hosts).toEqual({ "192.168.1.11": ["bju", "bju-ext-001"], "2001:db8::11": ["v6"] });
  });

  it.each([
    { "999.192.168.1.11": ["bju"] },
    { "192.168.1.11\n10.0.0.1": ["bju"] },
    { "192.168.1.11": [] },
    { "192.168.1.11": ["bad host"] },
    { "192.168.1.11": ["bju\nother"] },
  ])("rejects invalid or injectable default hosts %o", (hosts) => {
    expect(() => parseConfig({ defaults: { hosts } })).toThrow();
  });

  it.each([
    ["defaults.env", { defaults: { env: { TOKEN: "env:HOST_TOKEN" } } }],
    ["defaults.env", { defaults: { env: { "INVALID-NAME": "value" } } }],
    ["defaults.env", { defaults: { env: { NUL: "before\0after" } } }],
    ["authorizations.gitlab.env", { authorizations: { gitlab: { ...gitlab, env: { TOKEN: "env:HOST_TOKEN" } } } }],
    ["projects.app.snapshot.envs", { projects: { app: project({ snapshot: { authorizations: [], envs: { TOKEN: "env:HOST_TOKEN" } } }) } }],
    ["projects.app.runtime.envs", { projects: { app: project({ runtime: { authorizations: [], envs: { "INVALID-NAME": "value" } } }) } }],
  ])("rejects unsafe or secret-bearing environments in %s", (_name, input) => {
    expect(() => parseConfig(input)).toThrow();
  });

  it("validates authorization recipes", () => {
    const header = { host: "registry.example.test", type: "header" };
    expect(parseConfig({
      authorizations: {
        api: { ...header, args: { header: "X-Api-Key", value: "env:REGISTRY_API_KEY" }, availableInRuntime: true },
      },
    }).authorizations.api).toEqual({ ...header, args: { header: "X-Api-Key", value: "env:REGISTRY_API_KEY" }, availableInRuntime: true });
    for (const entry of [
      { ...gitlab, args: ["env:GITLAB_PAT"] },
      { ...gitlab, args: { userName: "oauth2", password: "env:GITLAB_PAT" } },
      { ...gitlab, args: { token: "literal-token" } },
      { host: "git.example.test", type: "basic_auth", args: { userName: "a:b", password: "env:NEXUS_PASSWORD" } },
      { ...header, args: { header: "Invalid Header", value: "env:REGISTRY_API_KEY" } },
      { ...header, args: { header: "X-Api-Key", value: "REGISTRY_API_KEY" } },
      { host: "*.example.test", type: "gitlab", args: { token: "env:GITLAB_PAT" } },
    ]) {
      expect(() => parseConfig({ authorizations: { entry } })).toThrow();
    }
  });

  it.each([
    "http://example.test/app.git",
    "https://user:password@example.test/app.git",
    "ssh://git@example.test/app.git",
  ])("rejects insecure or credentialed repository URL %s", (repository) => {
    expect(() => parseConfig({ projects: { app: project({ repository }) } })).toThrow(/HTTPS|credentials/i);
  });

  it("rejects wildcard hosts and unsafe project IDs", () => {
    expect(() => parseConfig({ "network-profiles": { company: { allowed: ["*.example.test"] } } })).toThrow(/exact host/i);
    expect(() => parseConfig({ projects: { "../app": project() } })).toThrow(/project ID/i);
  });

  it("validates phase references and runtime availability at config load", () => {
    const authorizations = { gitlab: { ...gitlab, availableInRuntime: true }, nexus };
    const select = (snapshot: string[], runtime: string[]) => ({
      authorizations,
      projects: { app: project({ snapshot: { authorizations: snapshot, envs: {} }, runtime: { authorizations: runtime, envs: {} } }) },
    });
    expect(() => parseConfig(select(["missing"], []))).toThrow(/app.*unknown authorization.*snapshot.*missing/i);
    expect(() => parseConfig(select([], ["missing"]))).toThrow(/runtime.*missing/i);
    expect(() => parseConfig({ authorizations: { gitlab }, projects: { app: project({ runtime: { authorizations: ["gitlab"], envs: {} } }) } }))
      .toThrow(/gitlab.*not available at runtime/i);
    // ADR-0017: authorizations attach without a trust flag; a legacy trusted key is tolerated and ignored.
    const runtimeOnly = parseConfig({ authorizations, projects: { app: project({ trusted: false, runtime: { authorizations: ["nexus"], envs: {} } }) } });
    expect(runtimeOnly.projects.app?.snapshot).toEqual({ authorizations: [], envs: {} });
    expect(phaseNetworkProfile(runtimeOnly, "app", "runtime").authorization?.[0]?.host).toBe("nexus.example.test");
  });

  it("rejects conflicting headers between the authorizations of one phase", () => {
    const authorizations = {
      gitlab: { ...gitlab, availableInRuntime: true },
      legacy: { host: "GIT.example.test", type: "header", args: { header: "authorization", value: "env:LEGACY" }, availableInRuntime: true },
    };
    const app = project({ trusted: true, snapshot: { authorizations: ["gitlab", "legacy"], envs: {} } });
    expect(() => parseConfig({ authorizations, projects: { app } })).toThrow(/duplicate authorization.*git\.example\.test/i);
    // The same credential on two hosts, or the same host in two phases, is not a conflict.
    const config = parseConfig({
      authorizations: { gitlab, github: { host: "github.com", type: "github", args: { token: "env:GITHUB_PAT" }, availableInRuntime: true } },
      projects: { app: project({ repository: "https://git.example.test/team/app.git", trusted: true, snapshot: { authorizations: ["gitlab", "github"], envs: {} } }) },
    });
    expect(phaseNetworkProfile(config, "app", "snapshot").authorization).toHaveLength(2);
    expect(phaseNetworkProfile(config, "app", "runtime").authorization).toBeUndefined();
  });

  it("validates network profile references and path rules", () => {
    expect(() => parseConfig({ defaults: { retention: 0 } })).toThrow();
    expect(() => parseConfig({ "network-profiles": { public: { paths: { "example.test": { allow: ["relative"] } } } } })).toThrow(/absolute/i);
    expect(() => parseConfig({ projects: { app: project({ network: "missing" }) } })).toThrow(/unknown network/i);
    expect(() => parseConfig({ defaults: { network: "missing" } })).toThrow(/unknown network/i);
    const config = parseConfig({
      "network-profiles": { restricted: { allowed: ["git.example.test"] } },
      projects: { app: project({ network: "restricted", trusted: true, snapshot: { authorizations: ["gitlab"], envs: {} } }) },
      authorizations: { gitlab },
    });
    expect(phaseNetworkProfile(config, "app", "snapshot")).toMatchObject({ allowed: ["git.example.test"] });
    expect(() => phaseNetworkProfile(config, "app", "snapshot", "missing")).toThrow(/unknown network/i);
  });

  it("derives a safe project ID from a repository", () => {
    expect(projectIdFromRepository("https://example.test/team/My%20App.git")).toBe("my-app");
    expect(projectIdFromRepository("https://example.test/team/app/")).toBe("app");
  });

  it("checks each file for tables that belong to another file", () => {
    const backend = { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" };
    expect(() => parseConfigSources({ config: { backend, projects: { app: project() } }, authorizations: {}, runtime: {} })).toThrow(/projects/);
    expect(() => parseConfigSources({ config: { backend }, authorizations: { authorizations: { gitlab }, backend }, runtime: {} })).toThrow(/backend/);
    expect(() => parseConfigSources({ config: { backend }, authorizations: {}, runtime: { projects: { app: project() }, authorizations: {} } })).toThrow(/authorizations/);
    expect(parseConfigSources({ config: {}, authorizations: {}, runtime: {} })).toEqual(parseConfig({}));
  });
});

describe("ConfigStore", () => {
  it("preserves a hand-written runtime file with an implicit workspace when only defaults change", async () => {
    const directory = await temporaryDirectory();
    const store = new ConfigStore(join(directory, "config.toml"));
    const runtime = [
      "# Use the default workspace",
      "[projects.app]",
      'repository = "https://example.test/team/app.git"',
      'branch = "main"',
      "",
    ].join("\n");
    await writeFile(store.runtimeFile, runtime);

    const updated = await store.update((draft) => { draft.defaults.retention = 5; });
    expect(updated.projects.app?.workspace).toBe("/workspace/app");
    expect((await store.load()).defaults.retention).toBe(5);
    expect(await readFile(store.runtimeFile, "utf8")).toBe(runtime);
  });

  it("reads three sibling files and writes only a changed document", async () => {
    const directory = await temporaryDirectory();
    const store = new ConfigStore(join(directory, "config.toml"));
    await writeFile(store.configFile, [
      "# backend and prepare behaviour",
      "[backend]",
      'provider = "aliyun"',
      'region = "cn-beijing"',
      'teamId = "team-test"',
      'template = "coding-base"',
      'apiKey = "env:E2B_TEAM_KEY"',
      "",
      "[defaults]",
      'hosts = { "192.168.1.11" = ["bju", "bju-ext-001"], "2001:db8::11" = ["v6"] }',
      "",
    ].join("\n"));
    await writeFile(store.authorizationsFile, [
      "[authorizations.gitlab]",
      'host = "git.example.test"',
      'type = "gitlab"',
      'args = { token = "env:GITLAB_PAT" }',
      "",
      "[authorizations.gitlab.env]",
      'GIT_TERMINAL_PROMPT = "0"',
      "",
    ].join("\n"));
    const loaded = await store.load();
    expect(loaded.backend).toMatchObject({ provider: "aliyun", region: "cn-beijing", template: "coding-base", apiKey: "env:E2B_TEAM_KEY", concurrency: 3 });
    expect(loaded.defaults.hosts).toEqual({ "192.168.1.11": ["bju", "bju-ext-001"], "2001:db8::11": ["v6"] });
    expect(loaded.authorizations.gitlab).toEqual({ ...gitlab, env: { GIT_TERMINAL_PROMPT: "0" }, availableInRuntime: false });

    await store.update((draft) => {
      draft.projects.app = project({ trusted: true, snapshot: { authorizations: ["gitlab"], envs: {} }, runtime: { authorizations: [], envs: { COMMON: "value" } } });
    });
    expect((await readdir(directory)).filter((name) => name.endsWith(".toml"))).toEqual(["authorizations.toml", "config.toml", "runtime.toml"]);
    expect(await readFile(store.configFile, "utf8")).toContain("# backend and prepare behaviour");
    expect(await readFile(store.authorizationsFile, "utf8")).toContain("args = { token = \"env:GITLAB_PAT\" }");
    const saved = await store.load();
    expect(saved.projects.app).toMatchObject({
      snapshot: { authorizations: ["gitlab"] }, runtime: { authorizations: [], envs: { COMMON: "value" } },
    });
    expect(phaseNetworkProfile(saved, "app", "snapshot").authorization).toEqual([loaded.authorizations.gitlab]);
    expect(phaseNetworkProfile(saved, "app", "runtime").authorization).toBeUndefined();

    await store.update((draft) => {
      const backend = draft.backend;
      if (backend?.provider !== "aliyun") throw new Error("Expected Aliyun");
      backend.headerInjection = "host";
    });
    const text = await readFile(store.configFile, "utf8");
    expect(text).not.toContain("# backend and prepare behaviour");
    expect(text).toContain('headerInjection = "host"');
    expect(text).toContain('apiKey = "env:E2B_TEAM_KEY"');
    expect(await readFile(store.authorizationsFile, "utf8")).toContain("GIT_TERMINAL_PROMPT");
  });

  it("creates only runtime.toml when registering a project into an empty directory", async () => {
    const directory = await temporaryDirectory();
    const store = new ConfigStore(join(directory, "nested", "config.toml"));
    expect(await store.load()).toEqual(parseConfig({}));
    await store.update((draft) => { draft.projects.app = project(); });
    expect((await readdir(join(directory, "nested"))).filter((name) => name.endsWith(".toml"))).toEqual(["runtime.toml"]);
    expect(await readFile(store.runtimeFile, "utf8")).toContain("[projects.app.runtime.envs]");
  });

  it("serializes concurrent updates without losing projects", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "config.toml");
    await Promise.all(Array.from({ length: 12 }, (_, index) => new ConfigStore(path).update((config) => {
      config.projects[`app-${index}`] = project();
    })));
    expect(Object.keys((await new ConfigStore(path).load()).projects)).toHaveLength(12);
  });

  it("does not write when an update is invalid", async () => {
    const directory = await temporaryDirectory();
    const store = new ConfigStore(join(directory, "config.toml"));
    await expect(store.update((config) => {
      config.projects.app = project({ repository: "https://user:secret@example.test/app.git" });
    })).rejects.toThrow(/credentials/i);
    await expect(store.update((config) => {
      config.projects.app = project({ snapshot: { authorizations: ["missing"], envs: {} } });
    })).rejects.toThrow(/unknown authorization/i);
    expect((await readdir(directory)).filter((name) => name.endsWith(".toml"))).toEqual([]);
  });

  it("reports misplaced tables and unknown references with the offending file", async () => {
    const directory = await temporaryDirectory();
    const store = new ConfigStore(join(directory, "config.toml"));
    await writeFile(store.configFile, "[projects.app]\nrepository = \"https://example.test/app.git\"\n");
    await expect(store.load()).rejects.toThrow(/projects/);
    await writeFile(store.configFile, "[backend]\nprovider = \"aliyun\"\nregion = \"cn-beijing\"\nteamId = \"team-test\"\ntemplate = \"coding-base\"\n");
    await writeFile(store.runtimeFile, "[projects.app]\nrepository = \"https://example.test/app.git\"\ntrusted = true\n\n[projects.app.snapshot]\nauthorizations = [\"gitlab\"]\n");
    await expect(store.load()).rejects.toThrow(/unknown authorization.*gitlab/i);
  });
});

describe("Config helper", () => {
  it("keeps the merged configuration equal to its three sources", () => {
    const config: Config = parseConfig({
      backend: aliyun({ specs: ["1c1g"] }, { image: { tag: "registry.example.test/team/yuzhicai:1" } }),
      authorizations: { nexus },
      projects: { app: project({ trusted: true, runtime: { authorizations: ["nexus"], envs: {} } }) },
    });
    expect(parseConfigSources({
      config: { backend: config.backend, defaults: config.defaults },
      authorizations: { authorizations: config.authorizations },
      runtime: { projects: config.projects },
    })).toEqual(config);
  });
});
