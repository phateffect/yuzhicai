import { describe, expect, it } from "vitest";
import { GondolinDriver } from "../../src/backends/gondolin/driver.js";
import { resolveNetworkProfile } from "../../src/network/profiles.js";
import { createGitHttpsFixture } from "./helpers/git-https-server.js";

const enabled = process.env.YZC_RUN_GONDOLIN_CONTRACT === "1";

describe.skipIf(!enabled)("private package registry contracts", () => {
  it("downloads Maven, npm and PyPI packages with TLS and read-only authentication", async () => {
    const fixture = await createGitHttpsFixture();
    const registry = new URL(fixture.url).origin;
    const template = process.env.YZC_GONDOLIN_TEMPLATE ?? "yuzhicai-coding-base:test";
    const driver = new GondolinDriver({
      driver: "gondolin", template, concurrency: 1, vmm: "qemu", memory: "2G", cpus: 2, rootfsSize: "4G",
    }, fixture.directory);
    let sandbox: { id: string } | undefined;
    try {
      sandbox = await driver.create(template, {
        network: resolveNetworkProfile({
          allowed: [fixture.host], allowedInternal: [fixture.host], denied: [],
          headers: { [fixture.host]: { Authorization: "env:GIT_READONLY_AUTH" } }, paths: {},
        }, { GIT_READONLY_AUTH: fixture.authorization }),
      });

      const gradle = await driver.exec(sandbox, { argv: ["sh", "-lc", `set -eu
export JAVA_HOME=/usr/lib/jvm/java-17-openjdk
export PATH="$JAVA_HOME/bin:$PATH"
mkdir -p /tmp/gradle-project && cd /tmp/gradle-project
printf 'pluginManagement { repositories { mavenCentral() } }\\n' > settings.gradle
cat > build.gradle <<'EOF'
plugins { id 'java' }
repositories { maven { url = uri('${registry}/maven') } }
dependencies { implementation 'com.example:demo:1.0' }
tasks.register('download') { doLast { configurations.runtimeClasspath.files.each { println "Downloaded $it" } } }
EOF
keytool -importcert -noprompt -alias gondolin -file /etc/gondolin/mitm/ca.crt -keystore /tmp/gondolin-trust.p12 -storetype PKCS12 -storepass changeit >/dev/null 2>&1
GRADLE_OPTS='-Djavax.net.ssl.trustStore=/tmp/gondolin-trust.p12 -Djavax.net.ssl.trustStoreType=PKCS12 -Djavax.net.ssl.trustStorePassword=changeit' gradle --no-daemon --console=plain download
`] });
      expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);

      const pnpm = await driver.exec(sandbox, { argv: ["sh", "-lc", `set -eu
mkdir -p /tmp/npm-project && cd /tmp/npm-project
printf '{"name":"contract-project","version":"1.0.0","dependencies":{"demo":"1.0.0"}}\\n' > package.json
printf 'registry=${registry}/npm/\\ncafile=/run/gondolin/ca-certificates.crt\\n' > .npmrc
pnpm install --ignore-scripts
test -f node_modules/demo/package.json
`] });
      expect(pnpm.exitCode, `${pnpm.stdout}\n${pnpm.stderr}`).toBe(0);

      const uv = await driver.exec(sandbox, { argv: ["sh", "-lc", `set -eu
mkdir -p /tmp/uv-project && cd /tmp/uv-project
printf '[project]\\nname = "contract-project"\\nversion = "1.0.0"\\ndependencies = ["demo==1.0.0"]\\n' > pyproject.toml
UV_PYTHON_DOWNLOADS=never UV_KEYRING_PROVIDER=disabled UV_INDEX_URL='${registry}/simple' UV_NATIVE_TLS=true uv pip install --no-deps --target site demo==1.0.0
test -f site/demo/__init__.py
`] });
      expect(uv.exitCode, `${uv.stdout}\n${uv.stderr}`).toBe(0);
      expect(fixture.requests.some((request) => request.path.endsWith("demo-1.0.pom"))).toBe(true);
      expect(fixture.requests.some((request) => request.path.endsWith("demo-1.0.0.tgz"))).toBe(true);
      expect(fixture.requests.some((request) => request.path.endsWith("demo-1.0.0-py3-none-any.whl"))).toBe(true);
      expect(fixture.requests.every((request) => request.authorization === fixture.authorization)).toBe(true);
    } finally {
      if (sandbox) await driver.destroy(sandbox).catch(() => undefined);
      await fixture.close();
    }
  }, 600_000);
});
