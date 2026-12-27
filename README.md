# yuzhicai（预制菜）

> No cooking. Just coding. 拒绝现炒，开箱即码。

A mise-native development environment snapshot manager. yuzhicai prepares a Git project with `mise install` and two consecutive runs of `mise run prepare`, saves the result as a native Aliyun snapshot, and restores independent development environments.

## Status

The standalone P1–P2 implementation is present: project/config management, clean/incremental prepare, SQLite jobs and leases, snapshot publication/retention/GC, resolve, run orchestration, JSON CLI and doctor. A configuration is three TOML files: `config.toml` for the backend and prepare behaviour, `authorizations.toml` for credential references and `runtime.toml` for projects.

Aliyun E2B is the only backend. It supports prepare, snapshot restore, foreground commands and GC, and replaces a sandbox's credentials on delivery. The adapter requests exact-host HTTPS header injection on Agent Sandbox endpoints. Live probes found unreliable injection. PTY and detached delivery are unavailable through this adapter. Both `yzc create` and `yzc run --detach` fail closed. See [capability validation](docs/capability-validation.md).

Team mode is implemented ([ADR-0015](docs/adr/0015-team-mode-builder-server.md), [ADR-0016](docs/adr/0016-drop-snapshot-source-fingerprint.md), [ADR-0017](docs/adr/0017-always-trusted-projects.md)): `yzc serve` builds snapshots on a schedule and delivers prepared, credential-free sandboxes over HTTP; a member configuration's `yzc run` requests a sandbox from the builder, connects with the member's own team key and applies the member's runtime phase. The Aliyun adapter keeps `sandboxReconnection` disabled pending verified cross-key evidence and an explicit capability update. Running the contracts does not change the adapter. Snapshot reuse no longer compares a source fingerprint ([ADR-0016](docs/adr/0016-drop-snapshot-source-fingerprint.md)), and projects no longer carry a `trusted` flag ([ADR-0017](docs/adr/0017-always-trusted-projects.md)).

## Requirements

- An Aliyun E2B Team and a second-generation template with Snapshot enabled.
- Docker or Podman on the host to build images with `yzc build`.
- Node.js 24 or newer (mise tracks LTS), pnpm, pre-commit and gitleaks, installed through mise.

## Install and build

```bash
mise install
mise exec -- pre-commit install
mise exec -- pnpm install
mise exec -- pnpm build
mise exec -- pnpm test
node dist/cli/main.js --help
```

The examples below use `node dist/cli/main.js` as `yzc`.

## Configure

A configuration is a directory of three TOML files. `--config` names the first one; the other two are read from the same directory and may be absent.

| File | Declares |
|---|---|
| `config.toml` | The backend, image and template builds, shared defaults and host rules |
| `authorizations.toml` | Credential references, one recipe per exact host |
| `runtime.toml` | Projects, and what each project phase may access |

Defaults follow the XDG Base Directory specification:

- Config: `~/.config/yuzhicai/` holding the three files.
- State: `~/.local/share/yuzhicai/`.

Override them with `--config` and `--state`. Start from [examples/aliyun](examples/aliyun).

### Backend

One configuration has one backend, and its snapshots are recorded under the provider name.

```toml
[backend]
provider = "aliyun"
region = "cn-beijing"
teamId = "replace-with-team-id"
apiKey = "env:E2B_API_KEY"
aliyunAccessKeyId = "env:ALIBABA_CLOUD_ACCESS_KEY_ID"
aliyunAccessKeySecret = "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET"
concurrency = 3
timeoutMs = 1800000
```

`apiKey`, `aliyunAccessKeyId` and `aliyunAccessKeySecret` are environment references; the values shown are the defaults. An Aliyun AccessKey ID is an identifier and may also be written as a literal. Template management needs the RAM pair with `sandbox:CreateTemplate`, `sandbox:GetTemplate` and `sandbox:ListTemplates`; an optional `ALIBABA_CLOUD_SECURITY_TOKEN` supplies STS. Missing values are rejected before any Alibaba Cloud OpenAPI call and never enter build steps or guest configuration. [Aliyun template OpenAPI](https://help.aliyun.com/zh/agent-sandbox/build-and-manage-custom-templates-with-code)

Set `E2B_API_KEY`, `E2B_API_URL` and `E2B_DOMAIN` from the Aliyun Team configuration. For example, the Agent Sandbox endpoint pair for Beijing is `https://api.cn-beijing.sandbox.aliyuncs.com` and `cn-beijing.sandbox.aliyuncs.com`. The adapter also accepts the documented FC endpoint suffix `.e2b.fc.aliyuncs.com`, which cannot inject credentials, and rejects any endpoint that does not belong to the configured region before transmitting the API key. Use a separate configuration and state for another Team or region. [Aliyun SDK configuration](https://help.aliyun.com/zh/agent-sandbox/e2b-sdk-integration-parameter-description)

```bash
node dist/cli/main.js --config examples/aliyun/config.toml doctor
node dist/cli/main.js --config examples/aliyun/config.toml build
node dist/cli/main.js --config examples/aliyun/config.toml prepare mise
node dist/cli/main.js --config examples/aliyun/config.toml run mise --no-pty -- git status
```

Aliyun templates work without host rules. Path filtering is unavailable through this adapter. Snapshot expiry is recorded conservatively using the documented seven-day default. [Aliyun Snapshot documentation](https://help.aliyun.com/zh/agent-sandbox/snapshots)

### Server role

`[server]` in `config.toml` selects the team-mode role. A builder listens; a member points at one.

```toml
# builder: config.toml
[server]
listen = "127.0.0.1:7080"
token = "env:YZC_SERVER_TOKEN"
```

```toml
# member: config.toml
[server]
url = "https://builder.example.com"
token = "env:YZC_SERVER_TOKEN"
```

`token` is always an `env:` reference — both sides read the same deployment secret. Plain `http://` is accepted only for loopback hosts. `yzc serve` runs the builder: it builds every enabled project on its `schedule` (default `1d`, minimum `1h`, the interval must stay inside the provider snapshot lifetime) and answers the delivery API. Members use `resolve` and `run`. The core rejects local build, prepare, snapshot listing, pinning and garbage collection in member mode.

The delivery API, behind the bearer token:

| Method | Path | Behavior |
|---|---|---|
| GET | `/healthz` | Liveness probe, no authentication |
| GET | `/projects/{name}` | Project info and head metadata (commit, branch, builtAt, expiry, preparedBy) |
| POST | `/projects/{name}/sandboxes` | Deliver a prepared sandbox: `{branch?, newBranch?, prepared?}` → `{sandboxId, workspace, branch, commit, snapshotRef}` |

With `prepared: true`, delivery keeps the prepared commit and skips fetch and mise tasks. This excludes both branch fields. By default delivery restores the builder's head, fetches, checks out `branch` (or creates `newBranch` sandbox-locally from it — it is never pushed), runs `mise install` and the project's `prepare` task with build-grade access, clears every credential and returns the running sandbox. The builder queues builds and deliveries per project. Total concurrency follows the lower of the global and backend limits. Each request gets a separate sandbox. Before handover, a failure or disconnect triggers cleanup. Internal errors stay in the builder job records. Handover preserves host restrictions while removing credentials. The member takes ownership on success.

### Build an image and templates

`yzc build` turns `[backend]` into ready templates in two steps.

```toml
# 1. Optional. Build one image with the built-in images/aliyun/Dockerfile, then push it.
[backend.image]
tag = "leyan-aipaas-registry-vpc.cn-beijing.cr.aliyuncs.com/aipaas/yuzhicai:1.8.0"
extraMiseTools = ["pi@latest"]
# push = true          # default
# baseImage = "..."    # defaults to the official image of the region
# engine = "docker"    # auto-detects Docker then Podman when omitted
# proxy = "http://proxy.example.com:1080"
# noProxy = "localhost,127.0.0.1"

# 2. Managed templates. yzc build creates one version per spec; prepare uses the first.
[backend.template]
specs = ["2c8g", "1c2g"]
diskGiB = 15
# buildTimeoutMs = 1200000
# internetAccess = true
# vpcId = "vpc-..."
# vSwitchIds = ["vsw-..."]
# securityGroupId = "sg-..."

# The provider's builder uses these credentials to pull the image while a template is built.
[backend.imageRegistry.auth]
username = "reader"
password = "env:REGISTRY_PASSWORD"
```

**Image.** The Dockerfile is selected by the provider and is not configurable. It installs Debian Docker and Compose packages, extrepo and mise, then installs `fd@latest rg@latest` plus `extraMiseTools` user-globally with mise. The platform is fixed to `linux/amd64`. The optional `proxy` maps to both `BUILD_HTTP_PROXY` and `BUILD_HTTPS_PROXY`, and `noProxy` maps to `BUILD_NO_PROXY`; the Dockerfile exports them for apt and mise so the values work with Docker BuildKit and Podman/Buildah. Proxy values are not persisted as runtime variables, and must not contain credentials because custom build arguments can appear in build history. Arguments are passed to the engine directly, without a shell.

**Push.** With `push = true` (the default) the image is pushed to the registry named by `tag`. yuzhicai never logs in or handles a registry password for the local engine. Before building it confirms that the engine is already logged in to that registry, using `jq` and the configured credential helper for Docker, or `podman login --get-login` for Podman, and otherwise stops with the `docker login` or `podman login` command to run. For Docker pushes, install `jq` and use a helper that supports `list` if a helper is configured. The same login lets the build pull a private `baseImage`. No registry credential becomes a build argument or an image layer. `yzc build --image --no-push` builds locally without pushing.

**Templates.** When `[backend.image]` is declared, every spec is built from `image.tag`: installation steps are skipped and only the default-user step remains. The provider's builder pulls that image itself, so `[backend.imageRegistry.auth]` is passed to the template API as registry authentication. The password is resolved on the host before any API call and excluded from fingerprints and resource tags. Set `template.image` to use an image built elsewhere instead. Without an image, each template is built from the regional official MicroVM base image: the builder installs Git, curl, CA certificates, the Docker CLI and daemon, iptables and extrepo, then enables the external mise apt repository and installs mise. `[backend.template.env]` supplies literal, non-secret values to that installation step only.

Both the built-in Dockerfile and the official-base template install `gcc`, `libc6-dev`, `zlib1g-dev` and `binutils`. Projects select their own JDK through mise. To update existing snapshots, rebuild the template (and the image if applicable) and prepare a clean snapshot. Externally supplied images must provide their own tools.

Build steps need outbound access to the Debian repositories and the external mise apt repository. VPC routes, security group and the template's `internetAccess` setting govern egress. Optional `allowed` and `denied` host rules further restrict access on create, restore and delivery. [Aliyun VPC configuration](https://help.aliyun.com/zh/agent-sandbox/vpc-network-configuration-1)

`yzc build` creates a new version of each spec in order and waits for `ready`. Aliyun names use `yuzhi-<size>-YYYYMMDD-<n>`, for example `yuzhi-2c8g-20261208-1`. The date uses Asia/Shanghai and the sequence starts at 1 for each spec, date, region and Team. Only compact names participate in managed version selection; older dashed-date names are not reused. The local alias stays `2c8g`. SQLite switches its alias to the new template ID once the build is ready. `buildTimeoutMs` defaults to `1200000` (20 minutes) and limits both waiting for another build's lease and waiting for the provider. [Aliyun template name rules](https://help.aliyun.com/zh/agent-sandbox/console-management-custom-templates)

Cold prepare uses the first spec. It reuses a template whose request matches the current configuration, or builds one on demand, including when the build configuration or VPC changes. A mutable image tag under changed content is not detected: version your image tags. Use `prepare --clean` to begin from the current base template when a warm snapshot already exists. To consume an existing template instead, remove `[backend.template]` and set `template = "<template-id>"` under `[backend]`.

Templates add the default user to the `docker` group. If the Docker daemon is not already running, start it with `sudo -n dockerd`. When image pulls require a proxy, pass non-secret `HTTP_PROXY` and `HTTPS_PROXY` values to `dockerd` itself; setting them only for the Docker CLI does not configure the daemon's pull network.

### Defaults and host rules

```toml
[defaults]
retention = 3
concurrency = 4
hosts = { "192.168.1.11" = ["bju", "bju-ext-001"] }

[defaults.env]
HTTPS_PROXY = "http://proxy.example.com:1080"

[network-profiles.company]
allowed = ["git.example.com", "nexus.example.com"]

[network-profiles.company.paths."nexus.example.com"]
allow = ["/repository/"]
```

`retention` is the number of successful snapshots GC keeps per project and `concurrency` bounds `prepare --all`. `hosts` maps IPv4 or IPv6 addresses to exact hostnames. Clean and incremental prepare update a marked yuzhicai block in the sandbox `/etc/hosts` before Git clone or fetch. The update runs directly when the directory is writable and otherwise uses non-interactive `sudo -n`; insufficient privileges fail prepare before Git. Repeated prepares replace that block without duplicates and preserve unmanaged entries. Resolve and run use the hosts file captured in the snapshot.

A network profile holds host rules only: exact `allowed` and `denied` hosts and `paths` restrictions. It never declares a credential. A project selects one with `network`, `defaults.network` applies to every project, and `yzc run --network` replaces the host rules of a delivered sandbox. Managed Aliyun VPC templates can use no profile and rely on VPC routing and security groups; `allowed` and `denied` need such a template.

## Authorizations

`authorizations.toml` declares each credential once as a reference to a host environment variable. Every recipe targets one exact host.

```toml
[authorizations.gitlab]
host = "git.leyantech.com"
type = "gitlab"
args = { token = "env:GITLAB_PAT" }

[authorizations.gitlab.env]
GIT_TERMINAL_PROMPT = "0"

[authorizations.nexus]
host = "nexus.leyantech.com"
type = "basic_auth"
args = { userName = "readonlyUser", password = "env:NEXUS_PASSWORD" }
availableInRuntime = true

[authorizations.nexus.env]
ORG_GRADLE_PROJECT_nexusUsername = "fakeUser"
ORG_GRADLE_PROJECT_nexusPassword = "fakePassword"

[authorizations.registry]
host = "registry.example.com"
type = "header"
args = { header = "X-Api-Key", value = "env:REGISTRY_API_KEY" }
```

`gitlab` and `github` turn `token` into Basic authentication for Git over HTTPS. Use a GitLab PAT with `read_repository` or a GitHub token with read access to its target repositories. `basic_auth` takes a literal `userName` and a `password` reference. `header` takes any valid header name and a reference to its complete value; for Bearer authentication use `header = "Authorization"` and put the full `Bearer …` value in the variable. [GitLab PAT documentation](https://docs.gitlab.com/user/profile/personal_access_tokens/) [GitHub PAT documentation](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)

`availableInRuntime` defaults to `false`: an authorization can be used while preparing a snapshot, and a delivered sandbox can receive it only when it is `true`.

The optional `env` table holds non-secret variables for each project phase that selects the authorization. Clients that need a local name use dummy values here, as in the Gradle example above; the real credential is added by the backend's egress proxy and never enters the sandbox.

## Projects and phases

`runtime.toml` declares projects. Each project has two phases that select access independently: `snapshot` is used while preparing, and `runtime` is what a delivered sandbox keeps.

```toml
[projects.kt-mixer]
repository = "https://git.leyantech.com/team/kt-mixer.git"
branch = "main"

[projects.kt-mixer.snapshot]
authorizations = ["gitlab", "nexus"]

[projects.kt-mixer.runtime]
authorizations = ["nexus"]
envs = { MISE_LOG_LEVEL = "info" }
```

Each phase lists `authorizations` by name and may add literal, non-secret `envs`. Authorizations enter a project only by explicit attachment to a phase ([ADR-0017](docs/adr/0017-always-trusted-projects.md)): a project's commands can reach exactly the hosts the operator attached, and nothing else. A legacy `trusted` key in `runtime.toml` is tolerated and ignored. Two selected recipes cannot set the same header for the same host; header names are compared case-insensitively.

Values merge in this order: `[defaults.env]`, each selected `authorization.<name>.env` in the phase's `authorizations` order, then the phase's `envs`, with later values overriding earlier ones. `NO_PROXY` and `no_proxy` are calculated after this merge for each phase and include `localhost`, `127.0.0.1`, the phase's effective header-injection hosts and any extra entries from the merged values. All values must be non-secret literals; `env:` references are rejected. [mise shell setup](https://mise.jdx.dev/shell-setup.html)

A delivered sandbox is refreshed in four steps:

1. It is restored with the snapshot phase's access, and Git is updated to the latest default branch, or to the ref given with `--ref`.
2. `mise install` and `mise run prepare` run again with the same access.
3. Every credential is removed from the sandbox, and only what the runtime phase selects is applied.
4. The sandbox is delivered with the runtime environment: `yzc run` starts the command through `mise exec`, and a Bash, Zsh or POSIX login shell opened in the sandbox loads the runtime variables and starts in the project workspace.

A project can therefore keep Git access for its preparation while the sandboxes it delivers only reach the hosts in `runtime.authorizations`. If `--network` selects another profile, its host rules replace the project's at step 3.

Member mode replaces steps 1–2 with a builder request: the builder restores its head, checks out the requested branch (or creates a sandbox-local branch from it), runs `mise install` and the project's `prepare` task with build-grade access, clears every credential and returns the running sandbox. The member connects with their own team key, applies step 3 from their own configuration, initializes the shell and runs the command. Members need no Git or Nexus credentials at all; pushing code from a sandbox is the member's own choice via their runtime authorizations.

Aliyun Agent Sandbox applies exact-host HTTPS port 443 rules. The adapter clears the rules before taking a snapshot, and clears and reapplies them when a sandbox is delivered, so credentials rotate without rebuilding a snapshot. If a deployment rejects port-qualified rules, `headerInjection = "host"` under `[backend]` selects exact-domain rules that cover HTTPS 443 and plain HTTP 80. On supported templates, prepare imports the platform CA into a writable project JDK trust store for authenticated Java requests. [Aliyun credential injection](https://help.aliyun.com/zh/agent-sandbox/credential-injection/) [Aliyun certificate trust](https://help.aliyun.com/zh/agent-sandbox/credential-usage-limits)

SOPS can supply the environment without a custom secret manager:

```bash
sops exec-env secrets.enc.yaml 'node dist/cli/main.js prepare --all'
```

## CLI

Project management:

```bash
node dist/cli/main.js add https://git.example.com/team/app.git --authorization gitlab --runtime-authorization nexus
node dist/cli/main.js ls
node dist/cli/main.js inspect app
node dist/cli/main.js rm app
```

`add` writes `[projects.<id>]` to `runtime.toml`. `--authorization` selects recipes for the snapshot phase and `--runtime-authorization` for the runtime phase; `--network` selects a host-rule profile.

Clean and incremental prepare:

```bash
node dist/cli/main.js prepare app --clean
node dist/cli/main.js prepare app
node dist/cli/main.js prepare --all --concurrency 2
```

`prepare --all` waits for every enabled project to finish before reporting the first failure. Each project publishes independently. A failed prepare leaves that project's previous head in place.

Prepare gives new Aliyun provider snapshots a project-qualified display name, `<project>-<snapshot-id>` such as `kt-mixer-0d4f1f93-864e-428d-935d-b1f22f5b03ab`. The project prefix is normalized to lowercase letters, digits and hyphens, and the full name is capped at 63 characters.

Builds:

```bash
node dist/cli/main.js build                       # image, push, then every template spec
node dist/cli/main.js build --image --no-push     # local image only
node dist/cli/main.js build --template            # templates only
```

Snapshots and native consumption:

```bash
node dist/cli/main.js snapshots app
node dist/cli/main.js resolve app --json
node dist/cli/main.js pin <snapshot-id>
node dist/cli/main.js unpin <snapshot-id>
node dist/cli/main.js gc --dry-run
node dist/cli/main.js gc
```

A resolve descriptor contains the opaque provider snapshot reference and no credentials. A consumer can restore it with the provider's native SDK and must apply its own current network policy.

Foreground prepared environments:

```bash
node dist/cli/main.js run app -- sh -c './gradlew check'
node dist/cli/main.js run app --ref main --no-pty -- git status
node dist/cli/main.js run app --no-pty -- sh -c 'exit 23'
```

The CLI restores the snapshot, refreshes Git and mise with the snapshot phase's access, replaces the credentials with the runtime phase, then executes the command. stdout and stderr are forwarded, the host stays alive until completion, and the sandbox is destroyed before the CLI returns the command's exit code. The Aliyun adapter has no PTY: when all standard streams are terminals, `yzc run` reports that limitation, and `--no-pty` runs the command without a pseudo-terminal. Foreground run rejects `--json` so command output is not mixed with descriptor JSON.

Independent sandboxes ([ADR-0018](docs/adr/0018-prepared-sandbox-creation.md)) require verified detached support. **Aliyun currently rejects create and run --detach with exit code 3 before provisioning.**

```bash
yzc create app --json
yzc create app --branch main --new-branch feature/demo --json
yzc sandboxes --json
yzc destroy <sandbox-id> --json
```

Plain create uses the prepared commit, skips fetch and mise preparation, then initializes runtime access and the shell. Standalone mode prepares a missing head once unless `--fail-if-missing` is given. Members require a ready builder head. Selecting a branch refreshes and prepares the requested remote branch. A new branch stays local to that sandbox and starts from the selected or default remote branch. Use `--network` to override runtime host rules.

The list contains detached descriptors recorded in this state directory for the current provider, region and Team. It can include expired instances. Destroy accepts only those IDs, retains the record on failure and returns `{sandboxId, status: "destroyed"}` on success. It does not update a remote builder's database.

The existing detached run keeps its usual Git and mise refresh:

```bash
node dist/cli/main.js run app --detach --json
```

The Aliyun adapter does not document a sandbox lifetime independent of its client, external reconnection or persistent authentication, so both independent delivery commands return `UnsupportedCapabilityError`. yuzhicai does not add a daemon, supervisor or process proxy to simulate detached lifetime.

Member mode (`[server] url` configured) changes the first half of `yzc run`:

```bash
node dist/cli/main.js run app --branch main -- sh
node dist/cli/main.js run app --branch main --new-branch feature/x -- bash
node dist/cli/main.js resolve app --json   # the builder's head metadata
```

The CLI requests a sandbox from the builder, connects to it with the member's own team key, applies the member's runtime phase, initializes the shell and runs the command; the sandbox is destroyed when the command exits. No snapshot-phase credentials are resolved on the member. `--ref` is unavailable in member mode (branch heads only) and `--detach` keeps failing closed. Member `connect` requires the `sandboxReconnection` capability: it fails closed until the [team-mode prerequisite contracts](docs/capability-validation.md) pass.

Diagnostics:

```bash
node dist/cli/main.js backend
node dist/cli/main.js jobs
node dist/cli/main.js logs <job-id>
node dist/cli/main.js doctor
```

`doctor` checks the Node.js version, backend capabilities and connectivity, every declared secret reference and snapshot expiry. It requires credential injection only once a project selects an authorization. It names the missing variable and never prints a value. Use `--json` on any data command for stable stdout JSON. Logs go to stderr. Use `--config /path/config.toml` and `--state /path/state` for isolated invocations.

Every project must provide non-interactive, idempotent commands:

```bash
mise install
mise run prepare
```

For every clean or incremental snapshot build, including scheduled builds, yuzhicai installs tools once and runs `mise run prepare` twice in the same workspace without cleaning between passes. Both passes must succeed. A failure stops the build and preserves the previous head. Budget the sandbox timeout for both passes. A Git refresh for a run or branch delivery still invokes the task once. Plain create skips the refresh.

Keep `mise run prepare` fast on repeat runs. Reuse downloaded dependencies and existing build outputs so the second pass can stabilize incremental build state at little extra cost. The project owns these tasks and chooses its tools.

## Tests

```bash
mise exec -- pnpm build
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm test:integration
mise exec -- pnpm test:contract
```

The default contract command reports real tests as not requested. It is not evidence of Provider support. The real contracts create billable sandbox resources and clean them up:

```bash
# Supply E2B_API_KEY, E2B_API_URL, E2B_DOMAIN and YZC_ALIYUN_TEMPLATE.
# YZC_ALIYUN_REGION and YZC_ALIYUN_TEAM_ID must match that template.
YZC_RUN_ALIYUN_CONTRACT=1 mise exec -- pnpm exec vitest run tests/contract
```

The team-mode prerequisite contracts additionally use `YZC_E2B_MEMBER_API_KEY` when set — a second key of the same Team; otherwise they reuse `E2B_API_KEY`, which exercises the mechanics but is not cross-key evidence.

## Security and lifecycle

- Only complete prepares can publish a snapshot; failed or older results cannot replace a newer head.
- TOML is the declarative source of truth. The Config Store serializes writers with a SQLite lock in the configuration directory and replaces each changed TOML file atomically.
- Real credentials exist only in the control plane and the backend egress proxy. Configuration files hold environment references, and every project or authorization environment value is a non-secret literal.
- A delivered sandbox never keeps the credentials of its preparation: they are cleared and replaced with the runtime phase before delivery.
- yuzhicai never handles the local engine's registry password. Template registry authentication is resolved before API access and excluded from fingerprints and tags.
- SQLite transactions and renewable leases coordinate independent CLI processes. Publication verifies the prepare lease inside the transaction.
- Foreground runs retain ownership until cleanup. Recovery skips active jobs and transferred sandboxes. It can reclaim interrupted runs when the backend supports reconnection. See [ADR-0021](docs/adr/0021-sandbox-job-ownership.md).
- GC claims snapshots in SQLite after rechecking heads, pins, live leases and delivered sandboxes. A claimed snapshot is unavailable for pinning or restore, and a later GC can retry failed deletion.
- Prepare, resolve and run reuse the latest ready, unexpired head per project and backend; provenance metadata is informational only ([ADR-0016](docs/adr/0016-drop-snapshot-source-fingerprint.md)). The builder itself falls back to a clean prepare when its stored `templateIdentity` no longer matches the configured template or image.
- Authorizations enter a project only by explicit attachment to one of its phases ([ADR-0017](docs/adr/0017-always-trusted-projects.md)); the legacy `trusted` key is ignored. A run-time `--network` override replaces host rules only.
- Committing runs the official gitleaks `gitleaks-system` pre-commit hook (pinned `v8.30.1` in `.pre-commit-config.yaml`) against staged changes with the mise-installed binary and redacted output; first install clones the hook repository from GitHub. `mise run secrets:scan` scans the whole Git history, and `.gitleaksignore` holds only the exact commit fingerprints of the two synthetic AccessKey fixtures in the unit-test history. A newly staged secret is always flagged; rewriting historical lines that contain the fixture requires a conscious `gitleaks:allow` comment or a new fingerprint entry.
- Snapshot files are sensitive artifacts even when the runtime network profile is public.
- No Git push, SSH private keys, plaintext guest tokens, TLS-verification bypass, Shogun dependency or resident server is used.

See `SPEC.md`, `AGENTS.md`, `docs/adr/` and `docs/capability-validation.md` for design decisions and current verification limits.

## Experimental GitLab Custom Executor

[Deploy and test yzc-runner](examples/gitlab-runner/README.md) with a dedicated
ci-jvm project and Aliyun snapshot. The example includes a Docker Compose service
that runs the dedicated GitLab Runner and driver in one container without a
Docker socket. GitLab runs all stages in one temporary
sandbox per Job. Real Runner, Docker isolation and performance validation are pending.
