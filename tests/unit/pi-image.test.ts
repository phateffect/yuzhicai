import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync(new URL("../../images/yuzhicai-pi/Dockerfile", import.meta.url), "utf8");

describe("yuzhicai Pi image", () => {
  it("passes proxy values explicitly for both Docker and Podman", () => {
    for (const name of ["BUILD_HTTP_PROXY", "BUILD_HTTPS_PROXY", "BUILD_NO_PROXY"]) {
      expect(dockerfile).toContain(`ARG ${name}\n`);
      expect(dockerfile).toContain(`\${${name}:-}`);
    }
    expect(dockerfile).not.toMatch(/^ARG PROXY\b/m);
    expect(dockerfile).toContain("sudo -u user -H env");
  });

  it("allows overriding the default global mise tools", () => {
    expect(dockerfile).toContain('ARG MISE_DEFAULT_TOOLS="fd@latest rg@latest pi@latest"');
    expect(dockerfile).toContain("/usr/bin/mise use -g ${MISE_DEFAULT_TOOLS}");
  });
});
