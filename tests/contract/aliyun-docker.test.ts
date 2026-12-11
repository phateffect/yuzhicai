import { describe, expect, it } from "vitest";
import { AliyunE2BDriver } from "../../src/backends/e2b/aliyun.js";
import type { SandboxRef } from "../../src/backends/types.js";

const marker = "yzc-dind-ok";
const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

describe.skipIf(process.env.YZC_RUN_ALIYUN_CONTRACT !== "1")("real Aliyun E2B Docker-in-Docker contract", () => {
  it("starts Docker, pulls an image and runs a container", async () => {
    const template = process.env.YZC_ALIYUN_TEMPLATE;
    if (!template) throw new Error("Set YZC_ALIYUN_TEMPLATE to the newly built Docker-enabled Gen2 template.");
    const proxy = process.env.YZC_DOCKER_PROXY?.trim();
    if (proxy) {
      const url = new URL(proxy);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("YZC_DOCKER_PROXY must be an HTTP(S) URL without embedded credentials.");
      }
    }
    const primaryImage = process.env.YZC_DOCKER_IMAGE ?? "alpine:3.22";
    const fallbackImage = process.env.YZC_DOCKER_FALLBACK_IMAGE?.trim();
    const driver = new AliyunE2BDriver({
      provider: "aliyun",
      region: process.env.YZC_ALIYUN_REGION ?? "cn-beijing",
      teamId: process.env.YZC_ALIYUN_TEAM_ID ?? "unspecified",
      apiKey: "env:E2B_API_KEY",
      aliyunAccessKeyId: "env:ALIBABA_CLOUD_ACCESS_KEY_ID",
      aliyunAccessKeySecret: "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET",
      concurrency: 1,
      timeoutMs: 300_000,
      template,
    });
    const options = { network: { denied: [], headers: {}, paths: {} } };
    let sandbox: SandboxRef | undefined;
    try {
      sandbox = await driver.create(template, options);
      const started = await driver.exec(sandbox, {
        argv: ["sh", "-c", proxy
          ? `sudo -n mkdir -p /etc/systemd/system/docker.service.d &&
            printf '%s\\n' '[Service]' ${quote(`Environment=HTTP_PROXY=${proxy}`)} ${quote(`Environment=HTTPS_PROXY=${proxy}`)} "Environment=NO_PROXY=127.0.0.1,localhost" |
              sudo -n tee /etc/systemd/system/docker.service.d/yzc-proxy.conf >/dev/null &&
            sudo -n systemctl daemon-reload &&
            sudo -n systemctl restart docker.service`
          : "if ! sudo -n docker info >/dev/null 2>&1; then sudo -n nohup dockerd >/tmp/yzc-dockerd.log 2>&1 </dev/null & fi"],
      });
      expect(started.exitCode, started.stderr).toBe(0);
      if (proxy) {
        const daemonProxy = await driver.exec(sandbox, {
          argv: ["sh", "-c", `environment=$(sudo -n systemctl show docker.service --property=Environment --value)
            expected=${quote(`HTTPS_PROXY=${proxy}`)}
            case " $environment " in *" $expected "*) exit 0 ;; *) exit 1 ;; esac`],
        });
        expect(daemonProxy.exitCode, "The running Docker daemon did not receive the configured HTTPS proxy.").toBe(0);
      }

      const info = await driver.exec(sandbox, {
        argv: ["sh", "-c", `for attempt in $(seq 1 45); do
          if docker info >/tmp/yzc-docker-info 2>/tmp/yzc-docker-info-error; then
            cat /tmp/yzc-docker-info
            exit 0
          fi
          sleep 1
        done
        cat /tmp/yzc-docker-info-error >&2
        sudo -n cat /tmp/yzc-dockerd.log >&2
        exit 1`],
      });
      expect(info.exitCode, info.stderr).toBe(0);
      expect(info.stdout).toContain("Server Version:");

      let image = primaryImage;
      let pulled = await driver.exec(sandbox, {
        argv: ["sh", "-c", `timeout 120 docker pull ${quote(image)}`],
      });
      if (pulled.exitCode !== 0 && fallbackImage && fallbackImage !== primaryImage) {
        const reason = pulled.stderr.trim().split("\n").at(-1) ?? "unknown error";
        console.info(`Primary Docker pull failed (${pulled.exitCode}): ${reason}. Trying the company artifact image.`);
        image = fallbackImage;
        pulled = await driver.exec(sandbox, {
          argv: ["sh", "-c", `timeout 120 docker pull ${quote(image)}`],
        });
      }
      expect(pulled.exitCode, pulled.stderr).toBe(0);

      const run = await driver.exec(sandbox, {
        argv: ["timeout", "60", "docker", "run", "--rm", image, "sh", "-c", `printf '%s' ${quote(marker)}`],
      });
      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe(marker);
      console.info(`Docker-in-Docker passed with image ${image}${proxy ? " after configuring the Docker daemon proxy" : ""}.`);
    } finally {
      if (sandbox) await driver.destroy(sandbox);
    }
  }, 300_000);
});
