# Gondolin capability validation

## Environment

- Validation date: 2026-12-05.
- Host: Linux x86_64, Debian 13 kernel 6.12.
- Node.js: 24.15.0 via mise.
- Gondolin SDK: 0.14.0.
- QEMU: 10.0.13 (`qemu-system-x86_64`).
- Contract guest image: `yuzhicai-coding-base:test`, build ID `6ef0096d-6e55-5019-9238-5b7bcdcda7ad`, containing Git 2.52.1, mise 2025.8.20, OpenJDK 17, Gradle 8.14.4, Node.js 24, pnpm 10.33.4, Python 3.12 and uv 0.10.2.
- krun: NOT AVAILABLE because `/dev/kvm` is absent.
- SDK references: [SDK reference](https://earendil-works.github.io/gondolin/sdk/), [VM backends](https://earendil-works.github.io/gondolin/backends/), [network access](https://earendil-works.github.io/gondolin/network-access/), [secrets](https://github.com/earendil-works/gondolin/blob/main/docs/secrets.md).

## Results

| Capability | krun | QEMU | Evidence |
|---|---|---|---|
| Create and exec | NOT VERIFIED | PASS | Real VM created; `env`, `sh`, `curl`, `cat` executed. |
| Native checkpoint creation | NOT VERIFIED | PASS | Real qcow2 checkpoint created. |
| Concurrent restore isolation | NOT VERIFIED | PASS | Two restored VMs initially contained `base`; changing one did not change the other. |
| Snapshot deletion and cleanup | NOT VERIFIED | PASS | VMs destroyed, checkpoint and temporary server removed. |
| Exact-host HTTP header replacement | NOT VERIFIED | PASS | A host-side HTTP service received the configured Authorization value. |
| Guest credential isolation | NOT VERIFIED | PASS | Guest `env` did not contain either canary; checkpoint bytes did not contain either canary. |
| Network profile rotation on restore | NOT VERIFIED | PASS | Restored VM used only the newly compiled profile and upstream received the new value. |
| Internal destination control | NOT VERIFIED | PASS | Only the explicit non-loopback host/IP was allowed through `allowedInternal`. |
| Private Git HTTPS clone | NOT VERIFIED | PASS | Real authenticated smart-HTTP clone succeeded with a read-only Authorization header and a validated test certificate. |
| Gradle private dependencies | NOT VERIFIED | PASS | Real POM and JAR downloaded from the authenticated HTTPS Maven fixture. |
| pnpm private dependencies | NOT VERIFIED | PASS | Real metadata and package tarball downloaded and installed from the authenticated HTTPS npm fixture. |
| uv private dependencies | NOT VERIFIED | PASS | Real wheel downloaded and installed from the authenticated HTTPS PyPI fixture. |
| Java/Node/Python/Git CA compatibility | NOT VERIFIED | PASS | Verified with Java 17 PKCS12 truststore, Node 24 CA file, Python/uv native TLS and Git/OpenSSL. |
| External client reconnection | NOT VERIFIED | PASS (while creator is alive) | A second process successfully ran `gondolin exec --sock <id>` before creator exit. |
| Foreground command execution | NOT VERIFIED | PASS | Real CLI run forwarded output, returned 0 for success and 23 for a command exiting 23, and cleaned up each VM. |
| Native PTY | NOT VERIFIED | PASS | A CLI run wrapped in a real pseudo-terminal reported TTY stdin/stdout in the guest and printed `pty-ok`. |
| In-process native launch/dispose | NOT VERIFIED | PASS | `launch` restored and initialized a VM; the returned native VM executed `cat`, and `dispose` cleaned it up. |
| Detached delivery | NOT VERIFIED | VERIFIED UNSUPPORTED | `yzc run --detach --json` returned the expected capability error instead of an invalid descriptor. |
| Lifetime independent of creator | NOT VERIFIED | VERIFIED UNSUPPORTED | The same session was not alive after creator exit; `yzc run --detach` fails closed, while foreground run and in-process launch keep the creator alive. |

PASS means a real Gondolin execution, not an SDK double. Unit tests and fake-backend integration tests are not counted as Provider evidence.

## Snapshot lifecycle recheck

On 2026-12-07, the focused QEMU provider contract passed on macOS arm64 with Node 24.15.0 and Gondolin 0.14.0. It covered create, checkpoint, concurrent restore, credential rotation and cleanup with the revised adapter boundary. The krun and extended end-to-end contracts were outside this run. Local integration tests separately covered effective profile trust, snapshot source compatibility, lease ownership at publication and GC deletion claims.

## Commands and outcomes

Real QEMU contract:

```bash
NODE_USE_ENV_PROXY=1 \
HTTPS_PROXY=http://192.168.31.101:2080 \
YZC_RUN_GONDOLIN_CONTRACT=1 \
mise exec -- pnpm exec vitest run tests/contract -t "qemu:"
```

Outcome: 1 test passed, krun filtered out. The contract created, authenticated, checkpointed, restored, rotated credentials, verified isolation and cleaned resources.

The registry download requires Node's explicit environment-proxy opt-in. Gondolin's own upstream HTTP egress does not support an upstream HTTP proxy; this is not used as a fallback.

Real doctor check:

```bash
NODE_USE_ENV_PROXY=1 \
HTTPS_PROXY=http://192.168.31.101:2080 \
GIT_READONLY_AUTH=dummy-readonly \
NEXUS_READONLY_AUTH=dummy-readonly \
node dist/cli/main.js doctor --config examples/gondolin.toml --state .yzc/doctor --json
```

Outcome: Node, QEMU, template, capabilities, secret references and expiration checks passed. Detached delivery remained a warning; foreground run and in-process launch do not require independent lifetime. Dummy values were non-secret test fixtures, and the generated state directory was removed.

Real project end-to-end:

```bash
NODE_EXTRA_CA_CERTS=.tools/uvca/certificate.pem \
YZC_FIXTURE_CA_DIR=.tools/uvca \
NODE_USE_ENV_PROXY=1 \
HTTPS_PROXY=http://192.168.31.101:2080 \
YZC_RUN_GONDOLIN_CONTRACT=1 \
mise exec -- pnpm exec vitest run tests/contract/gondolin-e2e.test.ts
```

The fixed test CA is loaded by the Vitest host process as well as CLI children. This is required for in-process `launch`: Gondolin's host-side egress must trust the fixture certificate. Loading it only in CLI children caused the host-side launch fetch to fail with 502.

Outcome: doctor, authenticated HTTPS clean prepare, incremental prepare, resolve, snapshot listing, GC dry-run and native restore all passed. The restored workspace contained the `mise run prepare` output and the expected Git commit, and the checkpoint contained no test credential. Foreground run returned 0 and printed `foreground-ok`; a real PTY run printed `pty-ok`; a command exiting 23 produced CLI exit code 23; detached run returned the expected capability error. In-process `launch` returned a working native VM and `dispose` completed successfully. Final `gondolin list` reported `No running sessions.`

The fixture runs its HTTPS server and CLI processes asynchronously in the same test process. An earlier TLS failure was caused by synchronous process spawning that blocked the fixture's event loop, not by Provider TLS behavior.

Private package registry contract:

```bash
NODE_EXTRA_CA_CERTS=.tools/uvca/certificate.pem \
YZC_FIXTURE_CA_DIR=.tools/uvca \
NODE_USE_ENV_PROXY=1 \
HTTPS_PROXY=http://192.168.31.101:2080 \
YZC_RUN_GONDOLIN_CONTRACT=1 \
mise exec -- pnpm exec vitest run tests/contract/gondolin-packages.test.ts
```

Outcome: Maven POM/JAR, npm metadata/tarball and PyPI wheel all downloaded successfully with the read-only Authorization header and TLS verification. Java 17 used a PKCS12 truststore containing the Gondolin CA; pnpm and uv used the guest CA bundle.

Final local gates: `pnpm build` and `pnpm typecheck` passed; 78 tests passed across unit and integration suites; `pnpm test:integration` passed 40 tests; default `pnpm test:contract` exited 0 with 5 real tests explicitly skipped because they were not requested. Skipped tests are not counted as Provider evidence.

## Disposition

The revised mandatory Gondolin/QEMU consumption acceptance passes: foreground command execution, exit-code propagation, native PTY, in-process native handles and cleanup were all exercised against the real provider. Detached delivery is conditionally not applicable and remains explicitly unsupported because the VM stops with its creator. krun remains unavailable and unverified on this host; no daemon or supervisor was introduced.

## Filesystem facts from SDK source and documentation

- `vm.checkpoint(path)` stops the source VM and writes a disk-only qcow2 checkpoint.
- A resumed VM receives a fresh qcow2 overlay.
- VFS providers and tmpfs mounts are not included in disk checkpoints.
- yuzhicai sets `tmpfs: {}` so the normal scratch paths stay on the root disk and become checkpointable; external VFS mounts remain excluded.
- `VmCheckpoint.load(path)` followed by `resume(currentOptions)` is required so an old in-memory VM configuration cannot supply stale credentials.

## Remaining validation work

1. Run the krun matrix on a host with read/write `/dev/kvm`.
2. Detached delivery remains unsupported on Gondolin. Only enable `yzc run --detach` if a future provider-supported lifecycle proves creator independence, external access, persistent authentication and consumer lifecycle management; do not add a daemon or supervisor.


## Aliyun E2B

The SDK integration uses pinned E2B 2.50.0 and accepts Aliyun regional endpoints. Unit tests exercise the adapter and opaque snapshot references. The real contract is pending a Snapshot-enabled Team and a template with Git and mise. It creates billable sandbox resources and cleans them up.

Adapter tests verify exact-host HTTPS Header rules on create and restore, secret redaction, and rule removal before snapshot creation. If the network update fails, the adapter skips snapshot creation. Private Git HTTPS authentication and the provider's network-rule lifecycle still need real contract evidence. [Aliyun credential updates](https://help.aliyun.com/zh/agent-sandbox/update-credential-configuration)

A live probe with the Beijing managed VPC template returned HTTP 500 for a synthetic rule keyed by `example.com:443` on both creation and update. The same template accepted a host-only synthetic rule on both operations. The documented host-only rule also matches HTTP port 80, so yuzhicai retains the explicit HTTPS port for credentials. The live `kt-mixer` attempt failed during sandbox creation before Git ran. [Aliyun credential rule matching](https://help.aliyun.com/zh/agent-sandbox/bring-your-own-credential-injection)

```bash
# Supply E2B_API_KEY, E2B_API_URL, E2B_DOMAIN and YZC_ALIYUN_TEMPLATE.
YZC_RUN_ALIYUN_CONTRACT=1 mise exec -- pnpm exec vitest run tests/contract/aliyun-e2b.test.ts
```


Managed template tests cover the OpenAPI request shape, date and sequence allocation, ordered multi-size builds, build-only environment quoting, SQLite alias publication after readiness, recovery after interruption, and VPC profiles with and without optional host rules on create and restore. A live template build and VPC reachability test require real Team and VPC configuration plus explicit RAM credentials in environment variables.

### Docker-in-Docker and compact names

On 2026-12-08, the real Beijing managed VPC build produced ready Gen2 template `sgnpgg111fppoox6aoea`, named `yuzhi-4c16g-20261208-7`. Provider inspection confirmed generation 2, the compact date and ready state.

The build-network investigation isolated apt from HTTPS downloads. Debian apt repositories were reachable directly. Direct GitHub downloads of the mise binary repeatedly failed, and a curl explicitly using the configured company proxy timed out after apt had succeeded; the build network could not reach that proxy. Installing mise through `extrepo` and its apt repository succeeded instead. Debian trixie also required the separate `docker-cli` package because `docker.io` contains only the daemon.

A real runtime Docker contract then created a sandbox from the new template, started `dockerd` with the configured non-secret proxy in the daemon environment, and ran `docker info` as the default user. It pulled the public `alpine:3.22` image through that proxy and `docker run --rm` printed `yzc-dind-ok`. The runtime sandbox could use the proxy even though the template build network could not. The company artifact-registry fallback was not needed. One real contract test passed, the sandbox was destroyed, and no temporary snapshot was created.

```bash
# Supply E2B_API_KEY, E2B_API_URL and E2B_DOMAIN.
# Replace the example proxy with a non-secret proxy reachable from the runtime sandbox.
YZC_RUN_ALIYUN_CONTRACT=1 \
YZC_ALIYUN_TEMPLATE=sgnpgg111fppoox6aoea \
YZC_DOCKER_PROXY=http://proxy.example.com:1080 \
mise exec -- pnpm exec vitest run tests/contract/aliyun-docker.test.ts
```

`YZC_DOCKER_IMAGE` overrides the default Alpine image. After a primary pull failure, setting `YZC_DOCKER_FALLBACK_IMAGE` allows one explicit fallback to an Alpine-compatible company artifact image; proxy URLs with embedded credentials are rejected.

### Prebuilt VPC OCI image

On 2026-12-09, the local `linux/amd64` image `yuzhicai-pi:1.8.0` was pushed to the private ACR repository and pulled back with matching config `fcc534272f84648f7f2ff777016c1c4f8cdce3f5e853fd564e626fa5389965c0`. The image installs Debian Docker/Compose packages and extrepo/mise, plus user-global fd 10.5.2, ripgrep 16.0.0 and pi 1.8.0. Its build proxy was supplied only as a one-time build argument and is not persisted in the image or this document.

A real prebuilt build produced ready Gen2 template `ajwmhhvgk01r8rbbf18n`, named `yuzhi-4c16g-20261209-1`, from `leyan-aipaas-registry-vpc.cn-beijing.cr.aliyuncs.com/aipaas/yuzhicai:1.8.0`. Provider inspection confirmed the VPC registry network and only the `USER user` step; no installation RUN was repeated. The private registry password was resolved from the control-plane environment and was not placed in the fingerprint or resource tags.

A real sandbox from this template passed `mise --version`, `mise ls`, `fd --version`, `rg --version`, `pi --version`, `docker --version`, `dockerd --version`, `docker-compose version` and `docker compose version`. The focused DinD contract then passed again with the daemon proxy explicitly verified, pulled Alpine and printed the container marker. All validation sandboxes were removed; the final active-sandbox count for this template was zero.

On 2026-12-09, the compiled `yzc build --base-image --json` path used a temporary `[base-image]` declaration to build `linux/amd64` with Podman and custom `fd@10.5.2 rg@16.0.0`. The local build completed with image ID `a4127767a738664f8d11d947eb9319e647114f46c042d56ec0ee52e32c23194c` and a clean JSON descriptor. Reading the image with `HOME=/home/user /usr/bin/mise ls` confirmed both requested versions in the user-global configuration. Direct amd64 tool execution under the host's QEMU crashed, so this is build and artifact evidence, not new runtime or Provider contract evidence. The temporary image and configuration were removed.

A later minimal Podman probe proved that its Buildah path did not inject undeclared standard proxy build arguments into `RUN`; inherited empty proxy variables also masked standard ARG names. The earlier download therefore did not verify proxy usage. The builder now maps the single `proxy` value to both `BUILD_HTTP_PROXY` and `BUILD_HTTPS_PROXY`, and maps `noProxy` to `BUILD_NO_PROXY`, explicitly exporting them for apt and mise. Both the root and sudo proxy checks passed with this mapping.

The subsequent four-tool rebuild produced `localhost/yuzhicai-pi:local` with image ID `b4626e633dc82d2028ad545166d5e51b6cb570fd9f9b50809152dfc173a23c03`. With the corrected proxy mapping, mise installed fd 10.5.2, ripgrep 16.0.0, pi 1.8.0 and jq 1.8.2 in 12.3 seconds; `HOME=/home/user /usr/bin/mise ls` confirmed all four in the resulting image. The image was retained for local use, and temporary configuration and probe directories were removed.

Base-image engine selection is now automatic when `engine` is omitted: `docker info` is tried first, then `podman info`. The live probe on this host selected Podman. The platform is fixed to `linux/amd64`, and non-amd64 declarations are rejected during config parsing.

A follow-up prebuilt build from `leyan-aipaas-registry-vpc.cn-beijing.cr.aliyuncs.com/aipaas/yuzhicai:1.8.0-1` produced ready `4c16g` template `3u6fq84k2jdl8il1ebqz`. Registry authentication remained an environment-backed secret reference. The real Docker-in-Docker contract then passed against this template in 25.7 seconds: it verified the daemon proxy, pulled `alpine:3.22`, ran a container and checked its marker. The test sandbox was destroyed.

`buildTimeoutMs` now defaults to 20 minutes and bounds both template-build lease acquisition and provider readiness polling. Unit tests cover the default, positive overrides and expiration without changing the template request fingerprint.

Changing the managed `build.image` also changes the snapshot source fingerprint. A regression test confirms that ordinary prepare performs a fresh create rather than restoring the previous head after an image change. A real kt-mixer prepare without `--clean` consequently used template `3u6fq84k2jdl8il1ebqz` and published ready snapshot `0d4f1f93-864e-428d-935d-b1f22f5b03ab` at commit `628a31e4cae46d426db2fbd4715640293c4ab9d0`; its provider snapshot reference is `5c979d1e-d01c-4634-97b4-7e722a6dbb17`.

The new prebuilt image runs commands as its non-root default user. Hosts initialization now updates `/etc/hosts` directly when the containing directory is writable and otherwise uses non-interactive `sudo -n`. The real prepare above passed through this path before Git; insufficient privileges still fail preparation before publication.

Unit and integration tests verify that common, selected named-authorization and project process variables reach prepare/runtime create, restore, exec and shell initialization with the documented precedence, and that both proxy bypass variables include each effective header-injection host. These doubles are not new Provider contract evidence. In the live kt-mixer run, the sandbox's system CA covered curl. Gradle resolved Nexus dependencies after the Agent Sandbox CA was imported into the project's JDK trust store. [Aliyun credential usage limits](https://help.aliyun.com/zh/agent-sandbox/credential-usage-limits)
