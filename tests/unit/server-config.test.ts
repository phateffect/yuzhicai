import { describe, expect, it } from "vitest";
import { configSources } from "../../src/config/store.js";
import { parseConfig, parseIntervalMs, serverRole } from "../../src/config/schema.js";
import { ConfigurationError } from "../../src/core/errors.js";

const builderConfig = {
  backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
  server: { listen: "127.0.0.1:7080", token: "env:YZC_SERVER_TOKEN" },
};

const memberConfig = {
  backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
  server: { url: "https://builder.example.com", token: "env:YZC_SERVER_TOKEN" },
};

describe("server role configuration", () => {
  it("recognises a builder by listen and a member by url", () => {
    expect(serverRole(parseConfig(builderConfig))).toBe("builder");
    expect(serverRole(parseConfig(memberConfig))).toBe("member");
    expect(serverRole(parseConfig({}))).toBeUndefined();
  });

  it("keeps the server block in the config.toml document", () => {
    const config = parseConfig(builderConfig);
    expect((configSources(config).config as { server?: unknown }).server).toEqual({ listen: "127.0.0.1:7080", token: "env:YZC_SERVER_TOKEN" });
  });

  it("rejects a server block that is neither builder nor member", () => {
    expect(() => parseConfig({ server: { token: "env:T" } })).toThrow(/configure listen .builder. or url .member./);
    expect(() => parseConfig({ ...builderConfig, server: { listen: "127.0.0.1:7080", url: "https://b.example.com", token: "env:T" } })).toThrow(/use either listen .builder. or url .member./);
  });

  it("requires an env-referenced token", () => {
    expect(() => parseConfig({ ...builderConfig, server: { listen: "127.0.0.1:7080" } })).toThrow(/token/);
    expect(() => parseConfig({ ...builderConfig, server: { listen: "127.0.0.1:7080", token: "secret-literal" } })).toThrow(/env:VARIABLE_NAME/);
  });

  it("validates the listen address and the member URL", () => {
    expect(() => parseConfig({ ...builderConfig, server: { listen: "127.0.0.1", token: "env:T" } })).toThrow(/listen port|listen address|expected/i);
    expect(() => parseConfig({ ...builderConfig, server: { listen: "127.0.0.1:99999", token: "env:T" } })).toThrow(/between 0 and 65535/);
    expect(() => parseConfig({ ...memberConfig, server: { url: "http://builder.example.com", token: "env:T" } })).toThrow(/HTTPS/);
    expect(() => parseConfig({ ...memberConfig, server: { url: "https://user@builder.example.com", token: "env:T" } })).toThrow(/HTTPS/);
  });

  it("accepts a build schedule of one hour or more", () => {
    expect(parseIntervalMs("1d")).toBe(24 * 60 * 60_000);
    expect(parseIntervalMs("12h")).toBe(12 * 60 * 60_000);
    expect(parseIntervalMs("90m")).toBe(90 * 60_000);
    for (const value of ["30m", "0h", "abc", "1w", ""]) {
      expect(() => parseIntervalMs(value)).toThrow(ConfigurationError);
    }
  });

  it("validates project schedules and names the project", () => {
    const project = (schedule?: string, cleanSchedule?: string) => ({
      ...builderConfig,
      projects: {
        app: {
          repository: "https://example.test/team/app.git",
          ...(schedule ? { schedule } : {}),
          ...(cleanSchedule ? { cleanSchedule } : {}),
        },
      },
    });
    expect(() => parseConfig(project("1d"))).not.toThrow();
    expect(() => parseConfig(project("30m"))).toThrow(/app/);
    expect(() => parseConfig(project(undefined, "weekly"))).toThrow(/app/);
  });
});
