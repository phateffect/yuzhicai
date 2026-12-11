import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultMiseTools } from "../../src/config/schema.js";
import { imageBuildPlan } from "../../src/images/base.js";
import { parseConfig, type AliyunBackendSpec } from "../../src/config/schema.js";

const dockerfile = readFileSync(new URL("../../images/aliyun/Dockerfile", import.meta.url), "utf8");

describe("built-in Aliyun image", () => {
  it("is the Dockerfile that an image build uses", () => {
    const plan = imageBuildPlan(parseConfig({
      backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "tmpl-existing", image: { tag: "yuzhicai:test" } },
    }).backend as AliyunBackendSpec);
    expect(readFileSync(plan.dockerfile, "utf8")).toBe(dockerfile);
    expect(plan.context).toBe(new URL("../../images/aliyun", import.meta.url).pathname);
  });

  it("passes proxy values explicitly for both Docker and Podman", () => {
    for (const name of ["BUILD_HTTP_PROXY", "BUILD_HTTPS_PROXY", "BUILD_NO_PROXY"]) {
      expect(dockerfile).toContain(`ARG ${name}\n`);
      expect(dockerfile).toContain(`\${${name}:-}`);
    }
    expect(dockerfile).not.toMatch(/^ARG PROXY\b/m);
    expect(dockerfile).toContain("sudo -u user -H env");
  });

  it("installs the tools the build passes, defaulting to the common defaults", () => {
    expect(dockerfile).toContain(`ARG MISE_DEFAULT_TOOLS="${defaultMiseTools.join(" ")}"`);
    expect(dockerfile).toContain("/usr/bin/mise use -g ${MISE_DEFAULT_TOOLS}");
    expect(dockerfile).toContain("ARG BASE_IMAGE=");
    expect(dockerfile).toContain("FROM ${BASE_IMAGE}");
  });
});
