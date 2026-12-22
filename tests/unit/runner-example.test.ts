import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { expect, test } from "vitest";
import { parseConfigSources } from "../../src/config/schema.js";
import { policySchema } from "../../src/runner/runner.js";

const directory = fileURLToPath(new URL("../../examples/gitlab-runner/", import.meta.url));
const read = (name: string) => parse(readFileSync(`${directory}${name}`, "utf8"));
const text = (name: string) => readFileSync(`${directory}${name}`, "utf8");

test("GitLab runner deployment examples stay parseable and version-aligned", () => {
  const config = parseConfigSources({
    config: read("yuzhicai-config.toml.example"),
    authorizations: read("authorizations.toml.example"),
    runtime: read("runtime.toml.example"),
  });
  expect(config.backend?.provider).toBe("aliyun");
  expect(config.backend?.template).toBe("replace-ci-template-id");
  expect(config.projects["message-service-ci"]?.workspace).toBe("/builds/workspace");
  expect(config.authorizations.gitlab?.host).toBe("gitlab.example.com");

  const policy = policySchema.parse(read("runner.toml.example"));
  expect(policy.projects["1234"]).toBe("message-service-ci");
  expect(text("Dockerfile")).toContain(`ARG GITLAB_RUNNER_VERSION=${policy.runnerVersion}`);
  expect(text("compose.yaml")).toContain(`\${YZC_GITLAB_RUNNER_VERSION:-${policy.runnerVersion}}`);
  expect(text(".env.example")).toContain("E2B_API_KEY=");
});
