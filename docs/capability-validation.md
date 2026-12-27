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

Local tests with two SQLite connections cover competing recovery processes, a new job starting during recovery, and a late cleanup result after lease loss. Fake backend tests cover foreground cleanup, cancellation during the final Git check and rejection of a mismatched sandbox ID before applying member credentials. These checks provide no additional evidence of Aliyun reconnection or independent lifetime.

The opt-in team-mode suite now includes a separate restoring Node process. It records the sandbox ID, applies a synthetic runtime header and exits. The parent reconnects, checks the header at an HTTPS echo service and verifies removal. Both injection probes use `https://httpbin.org/headers` with a fresh control header to detect cached responses. Client-side curl traces cannot establish downstream injection. The new checks have no live result yet. Same-key runs cannot establish cross-key control.

## Team mode prerequisites (ADR-0015)

`tests/contract/team-mode.test.ts` (gated by `YZC_RUN_ALIYUN_CONTRACT=1`) verifies the three facts member mode rests on, with `YZC_E2B_MEMBER_API_KEY` as a second key of the same Team; without it the member steps reuse `E2B_API_KEY`, which exercises the mechanics but is not cross-key evidence:

1. A member key connects to (`Sandbox.connect`) and executes in a sandbox the builder key created, and controls its egress through static `Sandbox.updateNetwork` (internet cut and restored, and a header-injection transform rule observed in a response).
2. A member key restores a snapshot the builder key took.
3. The scheduled build cycle completes end to end — clean prepare from the template, snapshot, restore of the head, incremental `git fetch` + `mise install` + two prepare passes, second snapshot, member restore with workspace verification — printing wall-clock timings for each stage.

Status: **PARTIALLY VERIFIED against template `3u6fq84k2jdl8il1ebqz` (2026-12-14, same-key mode)**:

- PASS: member-key `Sandbox.connect` + exec on a builder-created sandbox; static `updateNetwork` `allowInternetAccess` cut/restore observed from inside the sandbox (curl exit 28 ↔ HTTP 200, repeated across runs); member-key restore of a builder snapshot with marker verification; the full scheduled build cycle in 33.4 s (clean prepare → snapshot → restore head → incremental fetch + `mise install` + `mise run prepare` → snapshot → member restore with workspace checks). Cleanup order fixed to destroy-sandboxes-then-delete-snapshots (a snapshot stays `in use` while a restored sandbox lives).
- FAIL (Provider limitation): runtime `updateNetwork` transform-header injection does not take effect — attach-instance method, static method, and a 10 s settle wait all leave no injected header, for both a VPC-routed intranet host (`nexus.leyantech.com`) and a public host (`example.com`). Create-time rules worked once and then failed 4/4 times (2 s/5 s/10 s settle waits), so create-time injection is also unreliable. The `allowInternetAccess` switch works while the transform rules do not, and `getInfo` reports `egressProxy: null` (traffic leaves directly, so header rewriting has no tunnel to act on).

Consequences until injection is reliable (requires Aliyun-side clarification of the intended egress-proxy mechanism):

- The Aliyun adapter keeps `sandboxReconnection: null`; member `yzc run` fails closed with `UnsupportedCapabilityError` and `doctor` reports it.
- Delivered sandboxes cannot be provably stripped of a restore-time injection, and member runtime authorizations cannot be provably applied — both the credential boundary and the runtime feature are blocked on this limitation.

Unit and integration doubles cover the full member flow against the fake backend (deliver → connect → apply runtime phase → command → destroy), the builder delivery endpoint (credential clearing before hand-over, failure destroying only the delivered sandbox), the scheduler (intervals, in-flight coalescing, resume from stored heads), the HTTP surface (auth, status mapping, body limits) and the role-split doctor. Regression tests also cover concurrent delivery requests, cancellation before handover, retention of host rules, and cleanup after connection or initialization failure. These doubles are not new Provider contract evidence.

## GitLab Custom Executor — real Aliyun driver, GitLab pipeline pending

On 2026-12-20, the Beijing 4c16g template produced a kt-mixer CI snapshot at
`c4a6bc0256c4b8728b44276001b0c6780f64e456`. The sandbox used the Linux amd64
GitLab Runner 18.9.0 helper, a configured Docker daemon proxy and a separate
Compose file pointing to the workspace migrations and seeds. The project's
PostgREST v14.15 image was arm64. The trial used v14.15-1 for amd64, imported
through the control plane without guest registry login. Quarkus rejected
two files defining the same service. A single CI file worked. These steps
were specific to the trial and are not part of default template provisioning.

The trusted prepare ran Gradle check in 5m36s. After removing project build
outputs and confirming no running containers, the snapshot was published.
The opt-in runner contract passed with E2B 2.50.0 and synthetic Manager input.
Two sandboxes coexisted, kept separate files and supported non-PTY streaming,
exit 42, a subsequent stage in another process and cleanup.

A separate restore took 773 ms plus 1450 ms for readiness. It retained 1.1 GiB
of Gradle cache and images for Kafka Native 4.2.0, Redis 7, PostgREST and
Ryuk 0.14.0. The prepared commit was clean. With no runtime authorizations,
Gradle check took 11s, with 14 of 20 tasks from cache. Its 26 XML files
reported 187 tests. This includes cached results and excludes GitLab checkout,
queuing and artifact handling. It is not an A/B/C performance measurement.

Two further restores forced both Gradle test tasks with `--rerun`. The first
reported one failure among 187 tests, a MeterNotFoundException at
KafkaProcessorTest.kt:53, and stopped before the integration task. On a fresh
restore with `--continue`, both tasks ran and all 187 tests plus two Quarkus
integration tests passed in 2m58s (13 other tasks from cache). The cause of
the intermittent failure remains unresolved.

No live GitLab Manager was registered. CI checkout, cancellation, TTL
enforcement, artifact and JUnit uploads, distributed cache and the actual
performance comparison require [real acceptance runs](../examples/gitlab-runner/README.md).

### kt-mixer 4c16g workspace retention trial (2026-12-20)

Each run restored an independent sandbox at the commit above with a synthetic
Manager response. The baseline requested `check test quarkusIntTest simpleCoverage`.
The retained workspace requested `check quarkusIntTest` with the same
`--no-daemon --console=plain` flags. Conventions finalized test with
simpleCoverage. Both graphs had 26 actionable tasks. These measurements
exclude GitLab checkout, upload and queuing.

| Workspace | Gradle seconds, five runs | Driver wall seconds, five runs |
| --- | --- | --- |
| Gradle user cache only, project outputs removed | 57.99, 57.89, 57.59, 57.94, 56.87 | 64.17, 63.43, 64.00, 64.50, 62.89 |
| Retained build and .gradle, repaired test inputs | 63.21, 59.45, 58.48, 58.05, 58.30 | 120.76, 114.16*, 71.64, 79.40, 76.65 |

The second retained-workspace run (*) ended with cleanup_pending. The time
includes failed cleanup attempts and excludes the later successful GC.
Preparation ranged from 2.7 to 46.9 seconds. Timing variability prevents
attributing the wall time difference to workspace size.

A cache-only prepare restored JUnit results but lacked jacoco-report/jacoco.xml.
A forced test run first reproduced the Kafka timer failure, then passed in a
new trusted prepare. Keeping the output tree unchanged led to two failed
test runs. Gradle reported an added test-classes.idx and a removed
classic-blacklist.json on the test classpath. In a minimal Gradle 9.7.1 Java
project without Quarkus or WireMock, adding only test-classes.idx to the
test classes directory reproduced both messages. The JSON remained present
with an identical checksum. The classpath diagnostic does not establish
file deletion. Quarkus 4.0.2 writes the index and has a cleanup path. Why
the index survived this run is unresolved. For the separate trusted prepare
we copied the fixture from source and removed the index before rerunning
check. It reused test results and printed 79.30% instruction coverage.
All five measured restores reported the same 187 reused unit tests and two
executed integration tests, with zero failures or skips. Coverage reflects
the prepared run. These results do not establish test stability.

In an isolated negative control, adding a deliberately failing Java test
invalidated test via candidateClassFiles. Guest logs showed the expected
failure. The driver reported a system error, leaving exit propagation for
that run unverified. All trial sandboxes were reclaimed.

### Two-pass snapshot preparation (ADR-0020)

In a single restored kt-mixer sandbox, three consecutive Gradle checks left
the same SHA-256 for test-classes.idx and the JSON fixture. The first check
failed with MeterNotFoundException. The second succeeded, and the third
reported test UP-TO-DATE. This observation motivates a second successful
pass but does not guarantee cache hits. The snapshot builder stops on the
first failure.

Local tests cover command order, failure of either pass and single-pass
delivery refreshes. The earlier team-cycle timing predates ADR-0020.
The updated two-pass Aliyun contract has not been run.

On 2026-12-21, a separate Aliyun 4c16g benchmark started from the trusted
kt-mixer snapshot with the unmodified test index at c4a6bc02. To keep the
commit fixed, it skipped Git refresh and used the compiled workspace command
generator's mise steps in a dedicated preparation sandbox. It did not exercise
the full CLI prepare or team-mode contract. Install took 0.46 s. The two
prepare passes took 179.37 s and 11.85 s. The second reused test results.
Snapshot creation and confirmation took 130.51 s.

Five independent restores ran `mise exec -- ./gradlew check quarkusIntTest
--no-daemon --console=plain` with synthetic Manager inputs.

| Run | Restore + readiness (s) | Gradle command (s) | Config through cleanup (s) |
| --- | ---: | ---: | ---: |
| 1 | 4.62 | 61.29 | 69.11 |
| 2 | 2.29 | 65.99 | 73.05 |
| 3 | 2.39 | 56.93 | 62.89 |
| 4 | 1.99 | 58.08 | 63.78 |
| 5 | 2.11 | 59.87 | 65.03 |

All runs reused 187 unit test results, executed two integration tests, and
printed 79.30% instruction coverage. Test names matched the baseline. Each
run executed seven tasks with 19 up-to-date. No trial sandbox remained.
Measurements exclude GitLab queueing, checkout and artifact transfer.

On 2026-12-21, the 8c32g comparison used the same commit, command and
synthetic Manager inputs. The private image pull failed, so this run used
the official Aliyun base and a clean checkout. Install took 39.29 s.
Both prepare passes executed test (354.25 s and 138.00 s). Snapshot creation
and confirmation took 75.94 s. The different bases and initial cache states
limit attribution of the timing difference to hardware alone.

| Run | Restore + readiness (s) | Gradle command (s) | Config through cleanup (s) |
| --- | ---: | ---: | ---: |
| 1 | 15.55 | 54.42 | 73.98 |
| 2 | 2.78 | 51.95 | 57.90 |
| 3 | 2.59 | 51.53 | 57.72 |
| 4 | 2.23 | 51.18 | 56.98 |
| 5 | 2.28 | 50.79 | 56.62 |

Each fresh restore reused the same 187 unit test results, ran both integration
tests and reported 79.30% instruction coverage. All five runs passed with
seven tasks executed and 19 up-to-date. Median elapsed time including cleanup
fell from 65.03 s to 57.72 s (11.2%). No benchmark sandbox or lease remained.

### CPU and GC follow-up (2026-12-21)

Five alternating pairs used fresh restores of the same two snapshots and
the command above. The original image difference still applies. During Gradle,
a sampler read /proc/stat and /proc/meminfo every 0.5 s. Busy cores exclude
idle and I/O wait. Near capacity counts samples at or above 90% CPU.
Peak used memory is the highest observed MemTotal minus MemAvailable.
JVM logging used `-Xlog:gc:file=/tmp/yzc-gc-%p.log:uptime`. Pause sums span
six JVM logs per run and may overlap. Wall time includes instrumentation
and runner cleanup.

| Pair | Cores | Gradle s | Mean busy cores | P95 cores | Near capacity % | Peak GiB | Pause sum ms | Longest pause ms | Wall s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 4 | 59.903 | 2.37 | 3.98 | 25.83 | 3.18 | 1801.5 | 151.8 | 65.914 |
| 1 | 8 | 52.242 | 2.85 | 7.18 | 4.76 | 3.51 | 1068.2 | 87.3 | 58.476 |
| 2 | 4 | 62.432 | 2.38 | 3.98 | 26.4 | 3.16 | 1899.7 | 115.2 | 68.421 |
| 2 | 8 | 51.14 | 2.96 | 7.16 | 4.9 | 3.45 | 1016 | 76.4 | 57.181 |
| 3 | 4 | 61.926 | 2.42 | 3.98 | 28.23 | 3.22 | 1870.7 | 103.1 | 67.96 |
| 3 | 8 | 52.651 | 2.94 | 7.34 | 5.71 | 3.48 | 1109.5 | 103.5 | 58.317 |
| 4 | 4 | 64.87 | 2.35 | 3.98 | 27.69 | 3.18 | 2033.2 | 189.7 | 71.163 |
| 4 | 8 | 53.469 | 2.89 | 7.28 | 6.54 | 3.51 | 1122.6 | 77 | 59.694 |
| 5 | 4 | 64.2 | 2.32 | 3.98 | 26.36 | 3.2 | 1937.5 | 123.1 | 70.537 |
| 5 | 8 | 52.062 | 2.94 | 7.2 | 5.77 | 3.47 | 1095.9 | 68.2 | 58.734 |

All ten runs reused 187 unit results, executed two integration tests and
reported 79.30% instruction coverage. Each recorded three Full GCs. Pairs
2–5 captured reasons and all 24 were Metadata GC Threshold. Pair 1 recorded
counts only for Full GC. These measurements cover cache hits on unchanged
code. Memory demand with unit tests executing remains unmeasured.

### 8 GiB sizing comparison (2026-12-21)

All three sizes used the official Aliyun base, 15 GiB disk, c4a6bc02 and
two successful prepare passes per snapshot. The first 4 and 8 core builds
each failed the second pass at KafkaProcessorTest.kt:53 (MeterNotFoundException).
Neither was published. Fresh builds passed. Peak used GiB observed during
successful preparation at roughly three-second intervals were 5.76, 6.11
and 6.10 for 4, 6 and 8 cores respectively.

Five independent restores per size used the instrumented command above.
The 6-core trials ran during the other builds. The 4- and 8-core trial
series ran concurrently. The distributions overlap.

| Cores | Trial | Gradle s | Mean busy cores | P95 cores | Near capacity % | Peak GiB | Pause sum ms | Longest pause ms | Wall s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 | 1 | 61.218 | 2.33 | 3.96 | 24.59 | 3.11 | 2031 | 155.5 | 68.956 |
| 4 | 2 | 58.293 | 2.32 | 3.98 | 26.5 | 3.1 | 2008.1 | 189.8 | 64.511 |
| 4 | 3 | 60.257 | 2.33 | 3.98 | 27.27 | 3.13 | 1956.8 | 109.5 | 65.345 |
| 4 | 4 | 57.831 | 2.32 | 3.98 | 25 | 3.07 | 1928.4 | 97.8 | 63.527 |
| 4 | 5 | 61.322 | 2.37 | 3.98 | 28.46 | 3.11 | 1957.9 | 115.4 | 67.272 |
| 6 | 1 | 58.406 | 2.54 | 5.72 | 9.4 | 3.15 | 1466 | 105.8 | 67.254 |
| 6 | 2 | 56.19 | 2.46 | 5.76 | 11.5 | 3.14 | 1375.5 | 96 | 63.35 |
| 6 | 3 | 52.941 | 2.57 | 5.64 | 12.26 | 3.11 | 1455.4 | 118 | 59.406 |
| 6 | 4 | 52.501 | 2.61 | 5.78 | 13.33 | 3.12 | 1437.4 | 87.8 | 59.219 |
| 6 | 5 | 53.083 | 2.65 | 5.8 | 12.26 | 3.14 | 1528.6 | 83.7 | 60.132 |
| 8 | 1 | 55.562 | 2.89 | 7.24 | 5.41 | 3.28 | 1262.2 | 83 | 65.362 |
| 8 | 2 | 56.099 | 2.9 | 7.48 | 8.04 | 3.33 | 1197.8 | 79 | 62.19 |
| 8 | 3 | 55.834 | 2.9 | 7.24 | 6.25 | 3.3 | 1205 | 70.9 | 62.707 |
| 8 | 4 | 50.218 | 2.95 | 7.18 | 3.96 | 3.26 | 1113.9 | 92.1 | 56.896 |
| 8 | 5 | 52.975 | 2.88 | 7.38 | 6.6 | 3.24 | 1149.9 | 61.5 | 59.284 |

All 15 trials reused the same 187 unit test results, ran both integration
tests, passed and reported 79.30% instruction coverage. All 45 Full GCs
reported Metadata GC Threshold. No trial sandbox remained. Median wall
times were 65.345, 60.132 and 62.190 seconds respectively. Using wall time
as an approximation of active seconds and [mainland Default pricing](https://help.aliyun.com/zh/agent-sandbox/product-overview/billing-overview)
gives approximately CNY 11.33, 13.04 and 16.18 per thousand runs, excluding
snapshot storage, preparation, discounts and external services.

### Native Image comparison (2026-12-21)

Fresh restores of the official-base snapshots at c4a6bc02 ran in overlapping
series. Each trial installed GCC 14 and development headers before Gradle.
No native runner existed at the start. The measured command was

```sh
QUARKUS_NATIVE_DEBUG_ENABLED=false mise exec -- ./gradlew check quarkusIntTest \
  -Dquarkus.native.enabled=true -Dquarkus.package.jar.enabled=false \
  --no-daemon --console=plain
```

Mandrel 25.0.5.1 reported generation time, CPU load in cores, GC time,
collection count and process peak RSS. The sampler above measured guest
memory and CPU during Gradle. Wall time includes provisioning, toolchain
setup, instrumentation and cleanup. This skips forced unit test reruns,
GitLab queueing, checkout and binary upload.

| Size | Run | Native s | Gradle s | Wall s | Builder CPU | GC s | GC % | GCs | RSS GB | Guest peak GiB | Mean cores | P95 cores | Near capacity % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8c16g | 1 | 242 | 327.926 | 348 | 4.46 | 16.2 | 6.7 | 763 | 7.82 | 9.56 | 3.99 | 7.88 | 27.94 |
| 8c16g | 2 | 253 | 337.115 | 349.077 | 4.93 | 18.3 | 7.2 | 821 | 6.47 | 8.34 | 4.35 | 7.92 | 34.12 |
| 8c16g | 3 | 221 | 301.24 | 313.063 | 4.63 | 15.8 | 7.1 | 786 | 7.41 | 9.15 | 4.09 | 7.9 | 30.23 |
| 8c32g | 1 | 159 | 234.55 | 246.66 | 5.2 | 12.5 | 7.8 | 755 | 7.29 | 9.19 | 4.28 | 7.9 | 31.34 |
| 8c32g | 2 | 157 | 229.302 | 239.713 | 5.37 | 12.9 | 8.1 | 737 | 7.41 | 9.29 | 4.48 | 7.92 | 33.55 |
| 8c32g | 3 | 168 | 239.4 | 250.628 | 5.23 | 13.3 | 7.8 | 788 | 7.49 | 9.6 | 4.42 | 7.9 | 34.24 |
| 16c32g | 1 | 129 | 201.811 | 223.523 | 7.31 | 8.4 | 6.4 | 467 | 8.35 | 10.54 | 5.79 | 15.54 | 18.32 |
| 16c32g | 2 | 127 | 197.822 | 209.599 | 7.44 | 9.2 | 7.2 | 538 | 8.73 | 10.87 | 5.9 | 15.54 | 17.17 |
| 16c32g | 3 | 122 | 191.453 | 203.226 | 7.6 | 8 | 6.5 | 479 | 8.48 | 10.63 | 5.99 | 15.5 | 17.75 |

All nine successes reported type=native, reused the same 187 unit results,
printed 79.30% instruction coverage and passed both integration tests.
The observed difference between the 8-core sizes exceeds the difference in
GC time. The measurements do not isolate the cause.

4c8g, 6c8g and 8c8g each failed twice during image generation with exit
137. The second trial of each measured /proc/vmstat oom_kill increasing
from zero to one. Sampled guest memory peaked at 7.44–7.55 GiB across
those trials. No compiler completion statistics were available for them.
No trial sandbox remained.

### Native Image sizing diagnostics (2026-12-21)

Every row summarizes independent restores at c4a6bc02. Columns list
observations in run order. Compiling methods is step 6 of 8. CPU and GC
come from the Mandrel builder. Sampled runs also measured CPU during each
phase using a short fixed-work floating-point loop.

| Setting | Native s | Compiling methods s | Builder CPU | GC s |
| --- | --- | --- | --- | --- |
| 8c16g default | 243, 244 | 132.2, 103.4 | 4.19, 4.79 | 14.8, 17.4 |
| 8c16g sampled | 284 | 128.5 | 4.98 | 21.1 |
| 8c32g default | 165, 162 | 68.0, 64.7 | 5.14, 5.22 | 13.2, 12.4 |
| 8c32g sampled | 168 | 68.4 | 5.04 | 13.5 |
| 8c32g Xmx12g | 160 | 63.5 | 5.31 | 13.6 |
| 8c16g default later | 177, 191, 177 | 71.2, 86.0, 71.7 | 4.91, 4.82, 5.05 | 13.8, 13.8, 13.9 |
| 8c16g parallelism=8 | 179, 173, 180 | 72.7, 70.5, 75.4 | 5.12, 5.22, 4.98 | 13.9, 14.1, 13.6 |
| 8c16g Xmx10g | 184, 178, 195 | 76.7, 76.1, 92.3 | 5.17, 5.27, 4.71 | 14.2, 14.4, 13.5 |
| 8c16g both | 167, 193, 197 | 70.9, 90.1, 90.7 | 5.06, 5.12, 4.91 | 13.5, 15, 14.6 |
| 8c32g default later | 158, 178 | 58.3, 80.1 | 5.56, 4.95 | 13.4, 13.1 |

The first pair reached the same 157,353 methods. Both identified AMD EPYC
and automatically selected eight threads. The first pair spent 132.2 and
68.0 seconds compiling methods, accounting for 64.2 of 78 seconds of the
generation gap. Guest memory pressure counters stayed at zero. Limiting
8c32g to a 12 GiB heap did not reproduce the slowdown.

The later four 8c16g parameter groups ran concurrently, each from the same
snapshot. The final two rounds included a concurrent 8c32g default control.
Overrides were `-Dquarkus.native.native-image-xmx=10g` and
`-Dquarkus.native.additional-build-args-append=--parallelism=8`.
Builder logs confirmed the overrides. The unchanged default also sped up
in the later window. Neither setting consistently reduced generation time.
These runs do not establish a host or JVM root cause. All 21 diagnostic
runs passed both integration tests and reported 79.30% coverage.

### 16-core native follow-up (2026-12-21)

Three fresh restores per size used the default compiler settings in
overlapping series with the same diagnostics. Earlier attempts to prepare
16c16g encountered transport failures and intermittent KafkaProcessorTest
failures. A preparation-only CPU affinity experiment also failed. The
published snapshot used full CPU availability and passed both prepare steps.

| Size | Run | Native s | Gradle s | Wall s | Builder CPU | GC s | GC % | GCs | RSS GB | Guest peak GiB | Mean cores | P95 cores | Near capacity % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 16c16g | 1 | 134 | 206.139 | 228.247 | 7.32 | 9.2 | 6.8 | 394 | 8.17 | 10.23 | 5.87 | 15.6 | 17.96 |
| 16c16g | 2 | 145 | 217.775 | 230.14 | 6.92 | 8.6 | 5.9 | 306 | 7.97 | 9.98 | 5.63 | 15.68 | 17.43 |
| 16c16g | 3 | 147 | 218.883 | 231.84 | 6.86 | 8.6 | 5.8 | 298 | 8.28 | 10.41 | 5.6 | 15.64 | 16.21 |
| 16c32g | 1 | 137 | 208.263 | 221.499 | 7.4 | 8.9 | 6.5 | 543 | 8.51 | 10.68 | 5.91 | 15.54 | 18.23 |
| 16c32g | 2 | 127 | 200.548 | 213.191 | 7.3 | 7.3 | 5.7 | 271 | 8.07 | 10.25 | 5.79 | 15.68 | 15.96 |
| 16c32g | 3 | 131 | 201.467 | 213.981 | 7.31 | 8.5 | 6.4 | 370 | 7.95 | 10.21 | 5.86 | 15.58 | 15.63 |

All six builds produced native runners, reused the 187 unit results and
passed both integration tests with 79.30% reported coverage. The 16c16g
median wall time was 230.14 s versus 213.981 s on 16c32g. No trial sandbox
remained.

### Native prebuild experiment (2026-12-22)

Two isolated 16c16g preparation sandboxes started from the same trusted
kt-mixer snapshot at c4a6bc02. Both installed GCC and headers, ran mise
install once and ran mise run prepare twice. B also ran quarkusBuild with
the native flags below (169 s, including 140 s of image generation).
The build directory measured 14 MiB on A and 829 MiB on B. Both snapshots
were confirmed Available by provider ID and source sandbox after the initial
wait timed out. The original project head was unchanged.

Each measurement restored a fresh sandbox. Edits were confined to that
sandbox. Both native commands used CI=true and QUARKUS_NATIVE_DEBUG_ENABLED=false.
The times below cover only the Gradle invocation, excluding restore,
checkout, and artifact transfer.

```sh
mise exec -- ./gradlew quarkusIntTest -Dquarkus.native.enabled=true \
  -Dquarkus.package.jar.enabled=false --no-daemon --console=plain --info
```

| Input | A seconds | B seconds | B image generation |
| --- | --- | --- | --- |
| Unchanged | 209.03 | 48.96 | Skipped |
| DispatchMetricsTest timestamp edit | 217.46 | 48.98 | Skipped |
| IllegalArgumentExceptionMapper log message edit | 220.15, 188.55, 177.51 | 189.14, 179.93, 181.51 | Ran all three times |
| Add opentest4j 1.3.0 to runtimeOnly | 252.10 | 180.94 | Ran |
| Force jctools-core 4.0.5 to 4.0.7 | 201.07 | 190.80 | Ran |

All 14 timed trials and a B dependency verification run passed the same
two native integration tests. The unit suite was outside the timed command.
On both skips, quarkusAppPartsBuild was UP-TO-DATE despite Gradle build
cache storage being disabled for that task. The executable SHA-256 matched
the restored binary. A changed application class or runtime classpath
invalidated the task. During the version check the active native-image
source directory and runner manifest used 4.0.7. Older staging files under
quarkus-build still included 4.0.5. Concurrent builds and small samples
limit timing comparisons. No benchmark sandbox remained.

### Native toolchain in new templates (2026-12-22)

Unit tests check the Debian package lists in the managed template request
and the built-in Dockerfile. In a disposable linux/amd64 Podman container
using the Beijing runtime/base:v0.0.52 image, installing gcc, libc6-dev,
zlib1g-dev and binutils with --no-install-recommends allowed a C program
to include stdio.h and zlib.h, link with -lz and print zlib version 1.3.1.
GNU ld reported 2.44. This local check did not rebuild a cloud template.

### Aliyun 16c16g toolchain rebuild (2026-12-22)

The managed official-base template build took 56 s. A clean, dedicated CI
workspace at kt-mixer c4a6bc02 verified all four packages before preparation.
The two prepare passes took 362 and 171 s. The old snapshot already had
GCC, binutils and libc6-dev. Its missing zlib header triggered apt installation.

Five paired fresh restores ran check and quarkusIntTest with CI=true, native
enabled, JAR packaging disabled and no Gradle daemon. Wall time includes
restore through destruction via the backend, excluding GitLab and the Manager.
CPU and memory cover Gradle. GC is the Native Image builder's reported time.

| Snapshot | Run | Restore ms | Tool check and install ms | Native s | Gradle s | Wall s | Mean cores | Peak GiB | GC s |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| old | 1 | 976 | 6847 | 141 | 191.242 | 203.496 | 5.98 | 10.69 | 8.2 |
| old | 2 | 1061 | 3904 | 121 | 168.329 | 177.069 | 6.53 | 10.63 | 8.2 |
| old | 3 | 719 | 3799 | 120 | 169.161 | 176.998 | 6.45 | 10.79 | 7.8 |
| old | 4 | 1054 | 4004 | 118 | 166.586 | 175.223 | 6.61 | 10.51 | 7.7 |
| old | 5 | 648 | 3970 | 114 | 162.475 | 170.623 | 6.75 | 10.23 | 8.1 |
| new | 1 | 2573 | 7 | 119 | 182.46 | 203.366 | 5.61 | 11.53 | 10.8 |
| new | 2 | 1195 | 6 | 120 | 182.758 | 189.315 | 5.53 | 11.44 | 10.7 |
| new | 3 | 1295 | 5 | 115 | 178.522 | 184.84 | 5.62 | 11.49 | 10.5 |
| new | 4 | 1020 | 5 | 118 | 181.564 | 187.703 | 5.73 | 11.54 | 11.1 |
| new | 5 | 580 | 5 | 119 | 181.396 | 187.834 | 5.61 | 11.42 | 11.0 |

Median tool setup fell from 3970 to 5 ms. Median wall time rose from
177.069 to 187.834 s. Runs 4 and 5 recorded AMD EPYC on the old snapshot
and Intel Xeon on the new one, with matching Docker image IDs. The comparison
does not isolate the effect of the template change. All ten runs reused
187 unit results, passed both native integration tests and reported 79.30%
instruction coverage. No benchmark sandbox remained.
