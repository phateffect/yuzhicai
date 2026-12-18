# Capability validation

Only Aliyun E2B is supported. PASS below means a real Provider execution against it; unit tests and fake-backend integration tests are not counted as Provider evidence. The Gondolin record from before that backend was removed is archived under [archive/2026-12-gondolin-validation.md](archive/2026-12-gondolin-validation.md).

## Aliyun E2B

The SDK integration uses pinned E2B 2.50.0 and accepts Aliyun regional endpoints. Unit tests exercise the adapter and opaque snapshot references. The real contract is pending a Snapshot-enabled Team and a template with Git and mise. It creates billable sandbox resources and cleans them up.

Adapter tests verify exact-host HTTPS Header rules on create and restore, secret redaction, and rule removal before snapshot creation. If the network update fails, the adapter skips snapshot creation. Private Git HTTPS authentication and the provider's network-rule lifecycle still need real contract evidence. [Aliyun credential updates](https://help.aliyun.com/zh/agent-sandbox/update-credential-configuration)

A live probe with the Beijing managed VPC template returned HTTP 500 for a synthetic rule keyed by `example.com:443` on both creation and update. The same template accepted a host-only synthetic rule on both operations. The documented host-only rule also matches HTTP port 80, so yuzhicai retains the explicit HTTPS port for credentials. The live `kt-mixer` attempt failed during sandbox creation before Git ran. [Aliyun credential rule matching](https://help.aliyun.com/zh/agent-sandbox/bring-your-own-credential-injection)

```bash
# Supply E2B_API_KEY, E2B_API_URL, E2B_DOMAIN and YZC_ALIYUN_TEMPLATE.
# YZC_ALIYUN_REGION and YZC_ALIYUN_TEAM_ID must match that template.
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

Unit and integration tests verify that common, selected named-authorization and project process variables reach prepare/runtime create, restore, exec and shell initialization with the documented precedence, and that both proxy bypass variables include each effective header-injection host. Regression tests also cover concurrent delivery requests, cancellation before handover, retention of host rules, and cleanup after connection or initialization failure. These doubles are not new Provider contract evidence. In the live kt-mixer run, the sandbox's system CA covered curl. Gradle resolved Nexus dependencies after the Agent Sandbox CA was imported into the project's JDK trust store. [Aliyun credential usage limits](https://help.aliyun.com/zh/agent-sandbox/credential-usage-limits)

## Configuration reorganization and backend removal

On 2026-12-11 the configuration was split into `config.toml`, `authorizations.toml` and `runtime.toml` ([ADR 0010](adr/0010-configuration-files-and-phases.md)), and Gondolin was removed, leaving Aliyun E2B as the only backend ([ADR 0011](adr/0011-remove-gondolin-support.md)). Earlier entries above that mention `[base-image]` and `backends.<id>.build` refer to what is now `[backend.image]` and `[backend.template]`; the artifacts, template names and outcomes they record are unchanged.

```bash
# Supply E2B_API_KEY, E2B_API_URL, E2B_DOMAIN and YZC_ALIYUN_TEMPLATE.
# YZC_ALIYUN_REGION and YZC_ALIYUN_TEAM_ID must match that template.
YZC_RUN_ALIYUN_CONTRACT=1 mise exec -- pnpm exec vitest run tests/contract
```

The following are covered by unit and integration doubles only and still need real Provider evidence:

- Two-phase delivery ([ADR 0012](adr/0012-two-phase-sandbox-delivery.md)): `applyNetwork` clears the live sandbox's rules with `updateNetwork` and then applies the runtime phase. The E2B SDK documents an atomic replacement and a live probe accepted host-only rules on update, but clearing and re-injecting credentials on a running Aliyun sandbox has not been exercised against the Provider.
- Registry login check ([ADR 0013](adr/0013-engine-owned-registry-login.md)): a `jq` query that returns Docker login metadata and a credential-helper `list` query and `podman login --get-login`. The Podman query was confirmed on the development host with Podman 6.0.2, which exits 125 with `not logged into <registry>` and prints the username with exit 0; the Docker paths ran only against scripted doubles.
- Image push followed by a template build from `[backend.image].tag`.
- RAM credentials referenced from configuration (`aliyunAccessKeyId`, `aliyunAccessKeySecret`) for template OpenAPI calls, including rejection before any call when one is missing.
- Snapshot-phase and runtime-phase authorization selection and `availableInRuntime`.
- The regional endpoint check for configurations that consume an existing Template ID.

Unchanged by the reorganization: the managed template request and name allocation of the default installation path, and the validated images and templates listed above. The default image base is still `runtime/base:v0.0.52` of the configured region and the default template base is still `runtime-v2/base:v0.1.5`.

`yzc doctor --config examples/aliyun/config.toml` on the reorganized example, with dummy values for every declared secret and the Beijing endpoint pair, exited 0: Node.js, backend capabilities (including credential injection), the four backend secret references and both authorization references passed; the endpoint notice and unavailable detached delivery were the expected warnings. No sandbox was created. This is configuration and CLI evidence, not Provider evidence. The same doubles also show that an FC endpoint (`.e2b.fc.aliyuncs.com`) cannot inject credentials, which `doctor` reports as a failure only once a project selects an authorization.

Unit and integration suites verify that a restored sandbox refreshes Git and mise with the snapshot phase, that the credential switch happens after that refresh and before delivery, that a failed switch destroys the sandbox and redacts both phases, and that builds stop before the engine runs when the registry login is missing. Regression tests also cover concurrent delivery requests, cancellation before handover, retention of host rules, and cleanup after connection or initialization failure. These doubles are not new Provider contract evidence.

Local regression tests cover split-chunk output redaction, cancellation during a template API failure, failed sandbox cleanup, and snapshot scope checks using synthetic values and SDK doubles.

## Independent sandbox creation (ADR-0018)

Local doubles exercise creation at the prepared commit without build credentials, missing-head preparation, branch checkout, member requests, scoped listing, concurrent destroy and retry. Aliyun still rejects both independent delivery commands before provisioning.

The opt-in team-mode suite now includes a separate restoring Node process. It records the sandbox ID, applies a synthetic runtime header and exits. The parent reconnects, checks the header at an HTTPS echo service and verifies removal. Both injection probes use `https://httpbin.org/headers` with a fresh control header to detect cached responses. Client-side curl traces cannot establish downstream injection. The new checks have no live result yet. Same-key runs cannot establish cross-key control.

## Team mode prerequisites (ADR-0015)

`tests/contract/team-mode.test.ts` (gated by `YZC_RUN_ALIYUN_CONTRACT=1`) verifies the three facts member mode rests on, with `YZC_E2B_MEMBER_API_KEY` as a second key of the same Team; without it the member steps reuse `E2B_API_KEY`, which exercises the mechanics but is not cross-key evidence:

1. A member key connects to (`Sandbox.connect`) and executes in a sandbox the builder key created, and controls its egress through static `Sandbox.updateNetwork` (internet cut and restored, and a header-injection transform rule observed in a response).
2. A member key restores a snapshot the builder key took.
3. The scheduled build cycle completes end to end — clean prepare from the template, snapshot, restore of the head, incremental `git fetch` + `mise install` + `mise run prepare`, second snapshot, member restore with workspace verification — printing wall-clock timings for each stage.

Status: **PARTIALLY VERIFIED against template `3u6fq84k2jdl8il1ebqz` (2026-12-14, same-key mode)**:

- PASS: member-key `Sandbox.connect` + exec on a builder-created sandbox; static `updateNetwork` `allowInternetAccess` cut/restore observed from inside the sandbox (curl exit 28 ↔ HTTP 200, repeated across runs); member-key restore of a builder snapshot with marker verification; the full scheduled build cycle in 33.4 s (clean prepare → snapshot → restore head → incremental fetch + `mise install` + `mise run prepare` → snapshot → member restore with workspace checks). Cleanup order fixed to destroy-sandboxes-then-delete-snapshots (a snapshot stays `in use` while a restored sandbox lives).
- FAIL (Provider limitation): runtime `updateNetwork` transform-header injection does not take effect — attach-instance method, static method, and a 10 s settle wait all leave no injected header, for both a VPC-routed intranet host (`nexus.leyantech.com`) and a public host (`example.com`). Create-time rules worked once and then failed 4/4 times (2 s/5 s/10 s settle waits), so create-time injection is also unreliable. The `allowInternetAccess` switch works while the transform rules do not, and `getInfo` reports `egressProxy: null` (traffic leaves directly, so header rewriting has no tunnel to act on).

Consequences until injection is reliable (requires Aliyun-side clarification of the intended egress-proxy mechanism):

- The Aliyun adapter keeps `sandboxReconnection: null`; member `yzc run` fails closed with `UnsupportedCapabilityError` and `doctor` reports it.
- Delivered sandboxes cannot be provably stripped of a restore-time injection, and member runtime authorizations cannot be provably applied — both the credential boundary and the runtime feature are blocked on this limitation.

Unit and integration doubles cover the full member flow against the fake backend (deliver → connect → apply runtime phase → command → destroy), the builder delivery endpoint (credential clearing before hand-over, failure destroying only the delivered sandbox), the scheduler (intervals, in-flight coalescing, resume from stored heads), the HTTP surface (auth, status mapping, body limits) and the role-split doctor. Regression tests also cover concurrent delivery requests, cancellation before handover, retention of host rules, and cleanup after connection or initialization failure. These doubles are not new Provider contract evidence.
