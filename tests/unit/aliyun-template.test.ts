import { afterEach, describe, expect, it, vi } from "vitest";
import { AliyunTemplateBuilder, readTemplateCredentials, readTemplateRegistryAuth, templateFingerprint, templateRequest } from "../../src/backends/e2b/template.js";
import { aliyunTemplateSpec, parseConfig, type AliyunBackendSpec, type AliyunTemplateSpec } from "../../src/config/schema.js";
import { createDatabase } from "../../src/db/database.js";

const build: AliyunTemplateSpec = {
  region: "cn-beijing", teamId: "team-test",
  accessKeyId: "env:ALIBABA_CLOUD_ACCESS_KEY_ID", accessKeySecret: "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET",
  cpu: 2, memoryGiB: 8, diskGiB: 15, buildTimeoutMs: 1_200_000,
  internetAccess: true, vpcId: "vpc-a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a",
};

function declaration(template: Record<string, unknown>, extra: Record<string, unknown> = {}): AliyunTemplateSpec {
  const backend = parseConfig({
    backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template, ...extra },
  }).backend as AliyunBackendSpec;
  const spec = aliyunTemplateSpec(backend);
  if (!spec) throw new Error("Expected a managed template");
  return spec;
}

const databases: ReturnType<typeof createDatabase>[] = [];
afterEach(() => {
  vi.useRealTimers();
  databases.splice(0).forEach((db) => db.$client.close());
});

describe("Aliyun managed templates", () => {
  it("redacts the configured credential values in provider errors", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    const spec = { ...build, accessKeyId: "env:CUSTOM_ID", accessKeySecret: "env:CUSTOM_SECRET" };
    const env = { CUSTOM_ID: "fixture-custom-id", CUSTOM_SECRET: " fixture-custom-secret " };
    const api = {
      list: vi.fn().mockRejectedValue(new Error("provider detail: fixture-custom-id fixture-custom-secret")),
      create: vi.fn(), status: vi.fn(),
    };
    const builder = new AliyunTemplateBuilder(db, spec, () => api, env);
    await expect(builder.ensure()).rejects.toThrow("provider detail: [REDACTED] [REDACTED]");
  });

  it("does not expose a provider error that arrives concurrently with cancellation", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    const controller = new AbortController();
    const api = {
      list: async () => {
        controller.abort();
        throw new Error("provider detail: synthetic-ram-secret");
      },
      create: vi.fn(), status: vi.fn(),
    };
    const builder = new AliyunTemplateBuilder(db, build, () => api, {
      ALIBABA_CLOUD_ACCESS_KEY_SECRET: "synthetic-ram-secret",
    });
    await expect(builder.ensure(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("requires an explicit AccessKey pair and accepts an optional STS token or a literal ID", () => {
    const missing = "Missing Aliyun template build credential";
    expect(() => readTemplateCredentials(build, { E2B_API_KEY: "fixture" })).toThrow(`${missing}: env:ALIBABA_CLOUD_ACCESS_KEY_ID`);
    expect(() => readTemplateCredentials(build, { ALIBABA_CLOUD_ACCESS_KEY_ID: "fixture-id" })).toThrow(`${missing}: env:ALIBABA_CLOUD_ACCESS_KEY_SECRET`);
    expect(readTemplateCredentials(build, {
      ALIBABA_CLOUD_ACCESS_KEY_ID: "fixture-id",
      ALIBABA_CLOUD_ACCESS_KEY_SECRET: "fixture-secret",
      ALIBABA_CLOUD_SECURITY_TOKEN: "fixture-token",
    })).toEqual({ accessKeyId: "fixture-id", accessKeySecret: "fixture-secret", securityToken: "fixture-token" });
    expect(readTemplateCredentials({ ...build, accessKeyId: "LTAI5tLiteralId" }, { ALIBABA_CLOUD_ACCESS_KEY_SECRET: "fixture-secret" }))
      .toEqual({ accessKeyId: "LTAI5tLiteralId", accessKeySecret: "fixture-secret" });
  });

  it("defaults the template build timeout and accepts a positive override", () => {
    const single = { cpu: 1, memoryGiB: 1 };
    expect(declaration(single)).toMatchObject({ buildTimeoutMs: 1_200_000, cpu: 1, memoryGiB: 1, region: "cn-beijing", teamId: "team-test" });
    expect(declaration({ ...single, buildTimeoutMs: 5000 })).toMatchObject({ buildTimeoutMs: 5000 });
    expect(() => declaration({ ...single, buildTimeoutMs: 0 })).toThrow();
  });

  it("derives the alias and builds a Gen2 template with resources, VPC and tool steps", () => {
    expect(aliyunTemplateSpec(parseConfig({
      backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: { specs: ["2c8g"] } },
    }).backend as AliyunBackendSpec)).toMatchObject({ cpu: 2, memoryGiB: 8, specs: ["2c8g"] });
    expect(templateRequest(build, "yuzhi-2c8g-20261208-1")).toMatchObject({
      teamID: "team-test", name: "yuzhi-2c8g-20261208-1", runtimeConfig: {
        cpu: 2, memorySize: 8192, diskSize: 15360,
        vpcConfig: { vpcId: "vpc-a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a" },
        sandboxConfig: { generation: 2, steps: expect.arrayContaining([
          expect.objectContaining({ type: "RUN", args: [expect.stringContaining("git"), "root"] }),
        ]) },
      },
    });
    const tools = templateRequest(build, "yuzhi-2c8g-20261208-1").runtimeConfig.sandboxConfig.steps[0]!.args[0]!;
    expect(tools).toContain("extrepo enable mise");
    expect(tools).toContain("apt-get install -y --no-install-recommends mise");
    expect(tools).not.toContain("github.com/jdx/mise");
    expect(tools).toContain("docker.io");
    expect(tools).toContain("docker-cli");
    const install = tools.split(" && ").find(step => step.includes("apt-get install") && step.includes("docker-cli"));
    expect(install?.split(/\s+/)).toEqual(expect.arrayContaining(["gcc", "libc6-dev", "zlib1g-dev", "binutils"]));
    expect(tools).toContain("iptables");
    expect(tools).toContain("usermod -aG docker user");
    expect(tools).toContain("docker --version");
    expect(tools).toContain("dockerd --version");
  });

  it("uses a prebuilt private OCI image without repeating tool installation", () => {
    const image = "registry-vpc.example.test/team/yuzhicai:1.8.0";
    const prebuilt = declaration({ specs: ["2c8g"], vpcId: "vpc-a", vSwitchIds: ["vsw-a"], securityGroupId: "sg-a" }, {
      image: { tag: image, extraMiseTools: ["pi@latest"] },
      imageRegistry: { auth: { username: "reader", password: "env:REGISTRY_PASSWORD" } },
    });
    expect(prebuilt).toMatchObject({ image, registryAuth: { username: "reader", password: "env:REGISTRY_PASSWORD" } });
    const request = templateRequest(prebuilt, "yuzhi-2c8g-20261209-1");
    expect(request.runtimeConfig.sandboxConfig).toMatchObject({
      image, registryType: "oci",
      registryConfig: { networkConfig: { vpcId: "vpc-a", vSwitchId: "vsw-a", securityGroupId: "sg-a" } },
      steps: [{ type: "USER", args: ["user"] }],
    });
    expect(JSON.stringify(request)).not.toContain("REGISTRY_PASSWORD");
    expect(readTemplateRegistryAuth(prebuilt, { REGISTRY_PASSWORD: "registry-secret" })).toEqual({
      userName: "reader", password: "registry-secret",
    });
    const { registryAuth: _registryAuth, ...anonymous } = prebuilt;
    expect(readTemplateRegistryAuth(anonymous, { REGISTRY_PASSWORD: "registry-secret" })).toBeUndefined();
    expect(() => readTemplateRegistryAuth(prebuilt, {})).toThrow("Missing Aliyun template build credential: env:REGISTRY_PASSWORD");

    // template.image overrides the built image; without a VPC there is no registry network to bind.
    const publicImage = declaration({ cpu: 1, memoryGiB: 1, image }, {});
    expect(publicImage.image).toBe(image);
    expect(templateRequest(publicImage, "custom-image-public").runtimeConfig.sandboxConfig).toMatchObject({
      image, registryType: "oci", steps: [{ type: "USER", args: ["user"] }],
    });
    expect(templateRequest(publicImage, "custom-image-public").runtimeConfig.sandboxConfig).not.toHaveProperty("registryConfig");
    expect(templateRequest(declaration({ specs: ["2c8g"] }), "official-image").runtimeConfig.sandboxConfig.steps)
      .toEqual(expect.arrayContaining([expect.objectContaining({ type: "RUN" })]));
    // Credentials never take part in reuse: the fingerprint ignores the registry password reference.
    expect(templateFingerprint(prebuilt)).toBe(templateFingerprint({ ...anonymous, accessKeySecret: "env:OTHER" }));
    expect(templateFingerprint(prebuilt)).not.toBe(templateFingerprint({ ...prebuilt, image: "registry-vpc.example.test/team/yuzhicai:1.8.0-1" }));
  });

  it("uses the requested size and passes literal build environment to the tool step", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    const spec = declaration({ specs: ["1c1g", "1c2g"], env: { MISE_LOG_LEVEL: "debug", EXAMPLE: "one'two $HOME" } });
    const api = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValueOnce("tmpl-small").mockResolvedValueOnce("tmpl-large"),
      status: vi.fn().mockResolvedValue({ state: "ready" }),
    };
    const service = new AliyunTemplateBuilder(db, spec, () => api);
    await expect(service.ensure()).resolves.toEqual({ alias: "1c1g", templateId: "tmpl-small" });
    await expect(service.ensure(undefined, "1c2g")).resolves.toEqual({ alias: "1c2g", templateId: "tmpl-large" });
    const larger = api.create.mock.calls[1]![0];
    expect(larger.runtimeConfig).toMatchObject({ cpu: 1, memorySize: 2048 });
    expect(larger.runtimeConfig.sandboxConfig.steps[0].args[0]).toContain("MISE_LOG_LEVEL='debug'");
    expect(larger.runtimeConfig.sandboxConfig.steps[0].args[0]).toContain(`EXAMPLE='one'"'"'two $HOME'`);
    await expect(service.ensure(undefined, "4c4g")).rejects.toThrow(/4c4g/);
  });

  it("records the returned ID and never recreates the same template", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    const api = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue("tmpl-01"),
      status: vi.fn().mockResolvedValue({ state: "ready" }),
    };
    const service = new AliyunTemplateBuilder(db, build, () => api);
    await expect(service.ensure()).resolves.toMatchObject({ alias: "2c8g", templateId: "tmpl-01" });
    await expect(new AliyunTemplateBuilder(db, build, () => api).ensure()).resolves.toMatchObject({ templateId: "tmpl-01" });
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it("increments explicitly rebuilt versions by date and keeps prepare on the latest ready ID", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    vi.setSystemTime(new Date("2026-12-07T16:05:00Z"));
    const api = {
      list: vi.fn().mockResolvedValue([
        { name: "yuzhi-2c8g-20261208-9", id: "older" },
        { name: "yuzhi-2c8g-20261208-10", id: "latest" },
        { name: "yuzhi-2c8g-20261207-99", id: "yesterday" },
        { name: "yuzhi-4c8g-20261208-99", id: "other-size" },
      ]),
      create: vi.fn().mockResolvedValueOnce("tmpl-11").mockResolvedValueOnce("tmpl-tomorrow"),
      status: vi.fn().mockResolvedValue({ state: "ready" }),
    };
    const service = new AliyunTemplateBuilder(db, build, () => api);
    await expect(service.ensure(undefined, undefined, { rebuild: true })).resolves.toMatchObject({ templateId: "tmpl-11" });
    expect(api.create.mock.calls[0]?.[0].name).toBe("yuzhi-2c8g-20261208-11");
    await expect(service.ensure()).resolves.toMatchObject({ templateId: "tmpl-11" });
    expect(api.list).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-08T16:05:00Z"));
    await expect(service.ensure(undefined, undefined, { rebuild: true })).resolves.toMatchObject({ templateId: "tmpl-tomorrow" });
    expect(api.create.mock.calls[1]?.[0].name).toBe("yuzhi-2c8g-20261209-1");
  });

  it("ignores dashed date versions when allocating compact names", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    vi.setSystemTime(new Date("2026-12-07T16:05:00Z"));
    const api = {
      list: vi.fn().mockResolvedValue([{
        name: "yuzhi-2c8g-2026-12-08-9", id: "tmpl-legacy-date",
        fingerprint: templateFingerprint(build), state: "ready",
      }]),
      create: vi.fn().mockResolvedValue("tmpl-compact"),
      status: vi.fn().mockResolvedValue({ state: "ready" }),
    };
    const service = new AliyunTemplateBuilder(db, build, () => api);
    await expect(service.ensure()).resolves.toMatchObject({ templateId: "tmpl-compact" });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create.mock.calls[0]?.[0].name).toBe("yuzhi-2c8g-20261208-1");
  });

  it("recovers an already submitted managed template without a local record", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    const api = {
      list: vi.fn().mockResolvedValue([{
        name: "yzc-2c8g", id: "tmpl-recovered", fingerprint: templateFingerprint(build), state: "ready",
      }]),
      create: vi.fn(),
      status: vi.fn().mockResolvedValue({ state: "ready" }),
    };
    const service = new AliyunTemplateBuilder(db, build, () => api);
    await expect(service.ensure()).resolves.toMatchObject({ templateId: "tmpl-recovered" });
    expect(api.create).not.toHaveBeenCalled();
    await service.ensure();
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("resumes a submitted build after a temporary polling failure", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    const status = vi.fn().mockRejectedValueOnce(new Error("temporary transport failure")).mockResolvedValue({ state: "ready" });
    const api = {
      list: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{
        name: "yuzhi-2c8g-20261208-1", id: "tmpl-01", fingerprint: templateFingerprint(build), state: "building",
      }]),
      create: vi.fn().mockResolvedValue("tmpl-01"), status,
    };
    const service = new AliyunTemplateBuilder(db, build, () => api);
    await expect(service.ensure()).rejects.toThrow(/temporary transport failure/);
    await expect(service.ensure(undefined, undefined, { rebuild: true })).resolves.toMatchObject({ templateId: "tmpl-01" });
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it("honors the configured template build timeout", async () => {
    vi.useFakeTimers();
    const db = createDatabase(":memory:");
    databases.push(db);
    const api = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue("tmpl-slow"),
      status: vi.fn().mockResolvedValue({ state: "building" }),
    };
    const service = new AliyunTemplateBuilder(db, { ...build, buildTimeoutMs: 1000 }, () => api);
    const pending = service.ensure();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).rejects.toThrow(/Timed out waiting for Aliyun template/);
  });

  it("retains the previous ready template on failure and builds when the VPC changes", async () => {
    const db = createDatabase(":memory:");
    databases.push(db);
    const api = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValueOnce("tmpl-old").mockResolvedValueOnce("tmpl-failed").mockResolvedValueOnce("tmpl-new"),
      status: vi.fn((id: string) => Promise.resolve({ state: id === "tmpl-failed" ? "error" : "ready" })),
    };
    const service = new AliyunTemplateBuilder(db, build, () => api);
    await expect(service.ensure()).resolves.toMatchObject({ templateId: "tmpl-old" });
    const changed = new AliyunTemplateBuilder(db, { ...build, vpcId: "vpc-other" }, () => api);
    await expect(changed.ensure()).rejects.toThrow(/tmpl-failed/);
    await expect(service.ensure()).resolves.toMatchObject({ templateId: "tmpl-old" });
    await expect(changed.ensure()).resolves.toMatchObject({ templateId: "tmpl-new" });
  });
});
