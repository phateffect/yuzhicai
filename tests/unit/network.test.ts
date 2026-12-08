import { describe, expect, it } from "vitest";
import { parseConfig, type NetworkProfile } from "../../src/config/schema.js";
import { redact, resolveSecret, safeErrorMessage } from "../../src/network/secrets.js";
import { networkSecretValues, resolveNetworkProfile } from "../../src/network/profiles.js";
import { compileNetworkProfile as compileGondolinNetwork } from "../../src/backends/gondolin/network.js";

function compileNetworkProfile(profile: NetworkProfile, env: Record<string, string>) {
  return compileGondolinNetwork(resolveNetworkProfile(profile, env));
}

function profile(overrides: Partial<NetworkProfile> = {}): NetworkProfile {
  return {
    denied: [],
    headers: {
      "git.example.test": { Authorization: "env:GIT_TOKEN" },
    },
    paths: {},
    ...overrides,
  };
}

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

describe("compileNetworkProfile", () => {
  it("sets placeholders for the exact host without exposing real values", async () => {
    const compiled = compileNetworkProfile(profile(), { GIT_TOKEN: "real-secret" });
    const request = new Request("https://git.example.test/team/repo", {
      headers: { Authorization: "dummy" },
    });
    await compiled.injectHeaders(request);
    expect(request.headers.get("authorization")).toBe(compiled.placeholders[0]);
    expect(compiled.placeholders[0]).not.toBe("real-secret");
    expect(JSON.stringify(compiled.env)).not.toContain("real-secret");
    expect(compiled.env).toEqual({ YZC_HEADER_0: compiled.placeholders[0] });
  });

  it("replaces existing headers case-insensitively", async () => {
    const compiled = compileNetworkProfile(profile({
      headers: { "git.example.test": { "X-AUTH-Token": "env:GIT_TOKEN" } },
    }), { GIT_TOKEN: "real-secret" });
    const request = new Request("https://GIT.EXAMPLE.test/repo", { headers: { "x-auth-token": "dummy" } });
    await compiled.injectHeaders(request);
    expect(request.headers.get("X-Auth-Token")).toBe(compiled.placeholders[0]);
  });

  it("does not inject credentials into another host or redirect target", async () => {
    const compiled = compileNetworkProfile(profile(), { GIT_TOKEN: "real-secret" });
    const request = new Request("https://other.example.test/repo", { headers: { Authorization: "dummy" } });
    await compiled.injectHeaders(request);
    expect(request.headers.get("authorization")).toBe("dummy");
    expect(compiled.secretValues).toEqual(["real-secret"]);
  });

  it("enforces denied exact hosts without denying subdomains", async () => {
    const compiled = compileNetworkProfile(profile({ denied: ["blocked.example.test"] }), { GIT_TOKEN: "secret" });
    expect(await compiled.httpHooks.isRequestAllowed?.(new Request("https://blocked.example.test/"))).toBe(false);
    expect(await compiled.httpHooks.isRequestAllowed?.(new Request("https://sub.blocked.example.test/"))).toBe(true);
  });

  it("applies deny rules before allow path rules with segment boundaries", async () => {
    const compiled = compileNetworkProfile(profile({
      paths: {
        "git.example.test": { allow: ["/team"], deny: ["/team/private"] },
      },
    }), { GIT_TOKEN: "secret" });
    expect(() => compiled.injectHeaders(new Request("https://git.example.test/team/repo"))).not.toThrow();
    expect(() => compiled.injectHeaders(new Request("https://git.example.test/team/private/repo"))).toThrow(/path/i);
    expect(() => compiled.injectHeaders(new Request("https://git.example.test/teamwork/repo"))).toThrow(/path/i);
  });

  it("distinguishes an omitted allowlist from an explicit empty allowlist", () => {
    const open = compileNetworkProfile(profile({ headers: {} }), {});
    const closed = compileNetworkProfile(profile({ allowed: [], headers: {} }), {});
    expect(open.egressAllowlist).toBeNull();
    expect(closed.egressAllowlist).toEqual([]);
  });

  it("resolves the current environment on every compilation for credential rotation", () => {
    const env = { GIT_TOKEN: "old-secret" };
    const oldProfile = compileNetworkProfile(profile(), env);
    env.GIT_TOKEN = "new-secret";
    const newProfile = compileNetworkProfile(profile(), env);
    expect(oldProfile.secretValues).toEqual(["old-secret"]);
    expect(newProfile.secretValues).toEqual(["new-secret"]);
    expect(newProfile.env).not.toEqual(oldProfile.env);
  });

  it("fails before VM creation when any secret is missing", () => {
    expect(() => compileNetworkProfile(profile(), {})).toThrow(/GIT_TOKEN/);
  });
});

describe("authorization recipes", () => {
  it("resolves GitLab, GitHub, Basic Auth and custom headers from host secrets", () => {
    const config = parseConfig({
      "network-profiles": { gitlab: { authorization: [
        { host: "GIT.EXAMPLE.TEST", type: "gitlab", args: ["env:GITLAB_PAT"] },
        { host: "github.com", type: "github", args: ["env:GITHUB_PAT"] },
        { host: "nexus.example.test", type: "basic_auth", args: ["reader", "env:NEXUS_PASSWORD"] },
        { host: "GIT.EXAMPLE.TEST", type: "header", args: ["X-Api-Key", "env:API_KEY"] },
      ] } },
    });
    const resolved = resolveNetworkProfile(config["network-profiles"].gitlab!, {
      GITLAB_PAT: "gitlab-pat", GITHUB_PAT: "github-pat", NEXUS_PASSWORD: "pass", API_KEY: "key",
    });
    const gitlab = Buffer.from("oauth2:gitlab-pat").toString("base64");
    const github = Buffer.from("x-access-token:github-pat").toString("base64");
    const nexus = Buffer.from("reader:pass").toString("base64");
    expect(resolved.headers["git.example.test"]).toEqual({ Authorization: `Basic ${gitlab}`, "X-Api-Key": "key" });
    expect(resolved.headers["github.com"]).toEqual({ Authorization: `Basic ${github}` });
    expect(resolved.headers["nexus.example.test"]).toEqual({ Authorization: `Basic ${nexus}` });
    expect(networkSecretValues(resolved)).toEqual(expect.arrayContaining(["gitlab-pat", "github-pat", gitlab, github, "key"]));
    expect(resolved).not.toHaveProperty("authorization");
  });

  it("requires trust and rejects duplicate Authorization for the same host", () => {
    const authorization = [{ host: "git.example.test", type: "basic_auth", args: ["oauth2", "env:GITLAB_PAT"] }];
    expect(() => parseConfig({
      "network-profiles": { git: { authorization } },
      projects: { app: { repository: "https://git.example.test/app.git", network: "git" } },
    })).toThrow(/trusted/i);
    expect(() => parseConfig({
      "network-profiles": { git: { authorization, headers: { "git.example.test": { authorization: "env:OTHER" } } } },
    })).toThrow(/duplicate/i);
  });

  it("checks custom header names, secret references and case-insensitive conflicts", () => {
    const entry = { host: "git.example.test", type: "header" };
    const profile = (args: string[]) => ({
      "network-profiles": { git: {
        authorization: [{ ...entry, args }], headers: { [entry.host]: { "X-API-KEY": "env:OTHER" } },
      } },
    });
    expect(() => parseConfig(profile(["x-api-key", "env:KEY"]))).toThrow(/duplicate x-api-key/i);
    expect(() => parseConfig(profile(["Invalid Header", "env:KEY"]))).toThrow(/invalid header name/i);
    expect(() => parseConfig(profile(["Other", "literal"]))).toThrow(/env:/i);
  });
});
