import { describe, expect, it } from "vitest";
import {
  authorizationHeaderName,
  authorizationSecretReference,
  parseConfig,
  phaseNetworkProfile,
  type Authorization,
} from "../../src/config/schema.js";
import { redact, resolveSecret, safeErrorMessage } from "../../src/network/secrets.js";
import { networkSecretValues, resolveNetworkProfile } from "../../src/network/profiles.js";

const project = (overrides: Record<string, unknown> = {}) => ({
  repository: "https://git.example.test/team/app.git", enabled: true, trusted: true,
  snapshot: { authorizations: [], envs: {} }, runtime: { authorizations: [], envs: {} }, ...overrides,
});

describe("resolveSecret", () => {
  it("resolves only non-empty environment references", () => {
    expect(resolveSecret("env:GIT_TOKEN", { GIT_TOKEN: "secret-value" })).toBe("secret-value");
    expect(() => resolveSecret("file:/token", {})).toThrow(/only env:/i);
    expect(() => resolveSecret("env:MISSING", {})).toThrow(/MISSING/);
    expect(() => resolveSecret("env:EMPTY", { EMPTY: "" })).toThrow(/EMPTY/);
  });

  it("rejects header injection through secret values", () => {
    expect(() => resolveSecret("env:GIT_TOKEN", { GIT_TOKEN: "ok\r\nX-Evil: yes" })).toThrow(/newline/i);
  });

  it("redacts all resolved values from text and errors", () => {
    const secrets = ["short", "a-much-longer-secret"];
    expect(redact("short then a-much-longer-secret and short", secrets)).toBe("[REDACTED] then [REDACTED] and [REDACTED]");
    expect(safeErrorMessage(new Error("failed with short"), secrets)).toBe("failed with [REDACTED]");
  });
});

describe("authorizations", () => {
  it("names the header and the secret reference of each recipe", () => {
    const recipes: Authorization[] = [
      { host: "git.example.test", type: "gitlab", args: { token: "env:GITLAB_PAT" }, availableInRuntime: false },
      { host: "nexus.example.test", type: "basic_auth", args: { userName: "reader", password: "env:NEXUS_PASSWORD" }, availableInRuntime: true },
      { host: "registry.example.test", type: "header", args: { header: "X-Api-Key", value: "env:API_KEY" }, availableInRuntime: true },
    ];
    expect(recipes.map(authorizationHeaderName)).toEqual(["Authorization", "Authorization", "X-Api-Key"]);
    expect(recipes.map(authorizationSecretReference)).toEqual(["env:GITLAB_PAT", "env:NEXUS_PASSWORD", "env:API_KEY"]);
  });

  it("resolves GitLab, GitHub, Basic Auth and custom headers from host secrets", () => {
    const config = parseConfig({
      authorizations: {
        gitlab: { host: "GIT.EXAMPLE.TEST", type: "gitlab", args: { token: "env:GITLAB_PAT" }, availableInRuntime: true },
        github: { host: "github.com", type: "github", args: { token: "env:GITHUB_PAT" }, availableInRuntime: true },
        nexus: { host: "nexus.example.test", type: "basic_auth", args: { userName: "reader", password: "env:NEXUS_PASSWORD" }, availableInRuntime: true },
        registry: { host: "git.example.test", type: "header", args: { header: "X-Api-Key", value: "env:API_KEY" }, availableInRuntime: true },
      },
      projects: { app: project({ runtime: { authorizations: ["gitlab", "github", "nexus", "registry"], envs: {} } }) },
    });
    const resolved = resolveNetworkProfile(phaseNetworkProfile(config, "app", "runtime"), {
      GITLAB_PAT: "gitlab-pat", GITHUB_PAT: "github-pat", NEXUS_PASSWORD: "pass", API_KEY: "key",
    });
    const gitlab = Buffer.from("oauth2:gitlab-pat").toString("base64");
    const github = Buffer.from("x-access-token:github-pat").toString("base64");
    const nexus = Buffer.from("reader:pass").toString("base64");
    expect(resolved.headers["git.example.test"]).toEqual({ Authorization: `Basic ${gitlab}`, "X-Api-Key": "key" });
    expect(resolved.headers["github.com"]).toEqual({ Authorization: `Basic ${github}` });
    expect(resolved.headers["nexus.example.test"]).toEqual({ Authorization: `Basic ${nexus}` });
    expect(networkSecretValues(resolved)).toEqual(expect.arrayContaining([
      "gitlab-pat", gitlab, "github-pat", github, "pass", nexus, "key",
    ]));
    expect(resolved).not.toHaveProperty("authorization");
  });

  it("keeps each phase to its own authorizations and merges the selected host rules", () => {
    const config = parseConfig({
      authorizations: {
        gitlab: { host: "git.example.test", type: "gitlab", args: { token: "env:GITLAB_PAT" }, availableInRuntime: false },
        nexus: { host: "nexus.example.test", type: "basic_auth", args: { userName: "reader", password: "env:NEXUS_PASSWORD" }, availableInRuntime: true },
      },
      "network-profiles": { restricted: { allowed: ["git.example.test", "nexus.example.test"] } },
      projects: { app: project({
        network: "restricted",
        snapshot: { authorizations: ["gitlab", "nexus"], envs: {} },
        runtime: { authorizations: ["nexus"], envs: {} },
      }) },
    });
    const env = { GITLAB_PAT: "gitlab-pat", NEXUS_PASSWORD: "pass" };
    expect(resolveNetworkProfile(phaseNetworkProfile(config, "app", "snapshot"), env).headers).toHaveProperty("git.example.test");
    const runtime = resolveNetworkProfile(phaseNetworkProfile(config, "app", "runtime"), env);
    expect(runtime.headers).not.toHaveProperty("git.example.test");
    expect(runtime.allowed).toEqual(["git.example.test", "nexus.example.test"]);
    expect(() => resolveNetworkProfile(phaseNetworkProfile(config, "app", "snapshot"), { NEXUS_PASSWORD: "pass" })).toThrow(/GITLAB_PAT/);
  });

  it("requires trust and rejects duplicate Authorization for the same host", () => {
    const authorization = { host: "git.example.test", type: "basic_auth", args: { userName: "oauth2", password: "env:GITLAB_PAT" } };
    expect(() => parseConfig({
      authorizations: { git: authorization },
      projects: { app: project({ trusted: false, snapshot: { authorizations: ["git"], envs: {} } }) },
    })).toThrow(/trusted/i);
    expect(() => parseConfig({
      authorizations: { git: authorization, legacy: { host: "GIT.example.test", type: "header", args: { header: "authorization", value: "env:LEGACY" } } },
      projects: { app: project({ snapshot: { authorizations: ["git", "legacy"], envs: {} } }) },
    })).toThrow(/duplicate/i);
  });

  it("checks custom header names, secret references and case-insensitive conflicts", () => {
    const entry = { host: "git.example.test", type: "header" } as const;
    const config = (args: Record<string, unknown>) => ({
      authorizations: {
        api: { ...entry, args },
        other: { ...entry, args: { header: "X-API-KEY", value: "env:OTHER" } },
      },
      projects: { app: project({ snapshot: { authorizations: ["api", "other"], envs: {} } }) },
    });
    expect(() => parseConfig(config({ header: "x-api-key", value: "env:KEY" }))).toThrow(/duplicate x-api-key/i);
    expect(() => parseConfig(config({ header: "Invalid Header", value: "env:KEY" }))).toThrow(/invalid header name/i);
    expect(() => parseConfig(config({ header: "X-Api-Key", value: "literal" }))).toThrow(/env:/);
    // The same header on different hosts is not a conflict.
    expect(parseConfig({
      authorizations: { api: { ...entry, args: { header: "X-Api-Key", value: "env:KEY" } }, other: { ...entry, host: "nexus.example.test", args: { header: "X-Api-Key", value: "env:OTHER" } } },
      projects: { app: project({ snapshot: { authorizations: ["api", "other"], envs: {} } }) },
    }).authorizations).toHaveProperty("other");
  });
});
