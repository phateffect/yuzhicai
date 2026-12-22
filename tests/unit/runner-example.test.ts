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

test("GitLab runner container drains jobs and persists its system ID", () => {
  const compose = text("compose.yaml");
  expect(compose).toContain("stop_signal: SIGQUIT");
  expect(compose).toContain("stop_grace_period: 24h");
  expect(compose).toContain("./gitlab-runner/.runner_system_id:/etc/gitlab-runner/.runner_system_id:rw");
  expect(text("README.md")).toContain(
    "test -e gitlab-runner/.runner_system_id || install -m 600 /dev/null gitlab-runner/.runner_system_id",
  );
});

test("GitLab runner examples pass the private-repository token by environment name", () => {
  const readme = text("README.md");
  for (const contents of [readme, text(".env.example")]) {
    expect(contents).not.toContain("-e GITLAB_PAT=");
    expect(contents).toContain("-e GITLAB_PAT");
  }
  expect(readme).toContain('read -rsp "GitLab PAT: " GITLAB_PAT');
});

test("Runner maintenance schedules both execution and snapshot cleanup", () => {
  const readme = text("README.md");
  const cron = readme.split("```cron\n")[1]?.split("```")[0] ?? "";
  for (const cli of ["yzc-runner", "yzc"]) {
    expect(readme).toContain(`docker compose run --rm runner ${cli} gc --dry-run`);
    expect(cron).toContain(`docker compose run --rm -T runner ${cli} gc >>`);
  }
});

test("Runner credentials and backups stay out of builds and Git", () => {
  const docker = text("../../.dockerignore").split(/\r?\n/);
  const git = text("../../.gitignore").split(/\r?\n/);
  expect(docker).toContain("**/.env");
  expect(git).toContain(".env");
  for (const rules of [docker, git]) {
    expect(rules).toContain("examples/gitlab-runner/yzc-state.tgz");
  }
});
