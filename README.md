# yuzhicai（预制菜）

> No cooking. Just coding. 拒绝现炒，开箱即码。

A mise-native development environment snapshot manager. yuzhicai prepares a Git project with `mise install` and `mise run prepare`, saves the result as a native backend snapshot, and restores independent development environments.

## Status

The standalone P1–P2 implementation is present: project/config management, QEMU and krun driver paths, clean/incremental prepare, SQLite jobs and leases, snapshot publication/retention/GC, resolve, run orchestration, JSON CLI and doctor.

The real QEMU provider, authenticated HTTPS project, and private Maven/npm/PyPI contracts pass. krun requires a host with read/write `/dev/kvm` and is not verified on the current host. External-client reconnection works while the creator is alive, but the direct Gondolin SDK VM stops when its creator exits. Foreground `yzc run` and in-process `launch` support this Embedded lifecycle; `yzc run --detach` fails closed rather than returning an unusable descriptor. See [capability validation](docs/capability-validation.md).

Aliyun E2B is the first cloud adapter. Its public-profile path supports prepare, snapshot restore, foreground commands and GC. The live Aliyun contract is opt-in and remains unverified. HTTP Server Mode and scheduling are outside this implementation.

## Requirements

- An Aliyun E2B Team and a second-generation template with Snapshot enabled, or a Gondolin host with QEMU or krun.
- A guest template with Git, mise, CA certificates and a shell.
- Node.js 24 and pnpm, installed through mise.

## Install and build

```bash
mise install
mise exec -- pnpm install
mise exec -- pnpm build
mise exec -- pnpm test
node dist/cli/main.js --help
```

The examples below use `node dist/cli/main.js` as `yzc`.

## Configure

Defaults follow the XDG Base Directory specification:

- Config: `~/.config/yuzhicai/config.toml`.
- State: `~/.local/share/yuzhicai/`.

Override them with `--config` and `--state`. Start from [examples/config.toml](examples/config.toml) for Aliyun. Set the Team ID and a workspace writable by the template user. For a local VM, use [examples/gondolin.toml](examples/gondolin.toml) and select krun explicitly where supported.

Set `E2B_API_KEY`, `E2B_API_URL` and `E2B_DOMAIN` from the Aliyun Team configuration. For example, the Agent Sandbox endpoint pair for Beijing is `https://api.cn-beijing.sandbox.aliyuncs.com` and `cn-beijing.sandbox.aliyuncs.com`. The adapter also accepts the documented FC endpoint suffix `.e2b.fc.aliyuncs.com`. Use a separate backend ID and state for another Team or region. [Aliyun SDK configuration](https://help.aliyun.com/zh/agent-sandbox/e2b-sdk-integration-parameter-description)

```bash
node dist/cli/main.js --config examples/config.toml doctor
node dist/cli/main.js --config examples/config.toml build --backend aliyun
node dist/cli/main.js --config examples/config.toml prepare mise
node dist/cli/main.js --config examples/config.toml run mise --no-pty -- git status
```

Aliyun templates work without a network profile. Agent Sandbox endpoints support exact-host HTTPS header injection. Path filtering, PTY, detached delivery and in-process SDK handles are unavailable through this adapter. Snapshot expiry is recorded conservatively using the documented seven-day default. [Aliyun Snapshot documentation](https://help.aliyun.com/zh/agent-sandbox/snapshots)

### Build an Aliyun template

Configure `[backends.aliyun.build]` with `region`, `teamId` and either `sizes = ["1c1g", "1c2g"]` or a single `cpu` and `memoryGiB` pair. Optional `diskGiB` defaults to 15. `buildTimeoutMs` defaults to `1200000` (20 minutes) and limits both waiting for another template build's lease and waiting for the provider to report `ready`; increase it for slow builds. The builder uses the regional official MicroVM base image by default. It installs Git, curl, CA certificates, the Docker CLI and daemon, iptables and extrepo, then enables the external mise apt repository and installs mise. Set `image` to override the base with a compatible Linux amd64 image. See the [managed template example](examples/config.toml).

If the template needs a VPC, set its ID, vSwitch IDs and security group ID in `[backends.aliyun.build.vpc]`. These settings bind the VPC at sandbox runtime. Build steps need outbound access to the Debian repositories and the external mise apt repository. VPC routes, security group and the template's `internetAccess` setting govern egress. Optional `allowed` and `denied` rules further restrict access on create and restore. Existing profiles can still use `allowedInternal` as the allowlist when `allowed` is omitted. [Aliyun VPC configuration](https://help.aliyun.com/zh/agent-sandbox/vpc-network-configuration-1)

`yzc build` builds a new version of each configured size in order and waits for `ready`. If a matching build is still in progress, it waits for that build. Aliyun names use `yuzhi-<size>-YYYYMMDD-<n>`, for example `yuzhi-2c8g-20261208-1`. The date uses Asia/Shanghai and the sequence starts at 1 for each size and date within a region and Team. Only compact names participate in managed version selection and sequence allocation; older dashed-date names are not reused. The local alias stays `2c8g`. SQLite switches its alias to the new template ID once the build is ready. [Aliyun template name rules](https://help.aliyun.com/zh/agent-sandbox/console-management-custom-templates)

Cold prepare uses the first configured size. It reuses a matching template or builds one on demand, including when the build configuration or VPC changes. Use `prepare --clean` to begin from the current base template when a warm snapshot already exists. You can also supply an existing template ID as `template = "..."` by omitting the build block.

`[backends.aliyun.build.env]` supplies literal environment values to the tool installation step for all sizes. Keep secrets out of this table. The variables are scoped to the build step and are not added to the runtime sandbox environment.

To reuse an image that already contains the common tools, set `prebuilt = true`. This skips all installation RUN steps and retains only the default-user step, so every configured size can consume the same immutable image without reinstalling packages. A custom `image` without `prebuilt` keeps the existing installation behavior. For a private standard OCI registry, configure a non-secret username and an environment-backed password:

```toml
[backends.aliyun.build]
image = "registry-vpc.example.com/team/yuzhicai:1.8.0"
prebuilt = true

[backends.aliyun.build.registryAuth]
username = "reader"
password = "env:REGISTRY_PASSWORD"
```

For a VPC-only private registry, the registry network uses the template VPC, security group and first sorted vSwitch from `build.vpc`. The password is resolved before any template API call, sent only in the authenticated create request, and excluded from the request fingerprint and resource tags. Aliyun encrypts it on the server side. No TLS verification bypass is enabled.

The bundled `images/yuzhicai-pi/Dockerfile` is built through the independent `[base-image]` declaration. This example shows the main fields; optional proxy values must not contain credentials:

```toml
[base-image]
image = "yuzhicai-pi:local"
baseImage = "fc-e2b-registry.cn-beijing.cr.aliyuncs.com/runtime/base:v0.0.52"
miseDefaultTools = ["fd@13.0.0", "rg@15.1.0", "pi@1.8.0"]
proxy = "http://proxy.example.com:1080"
noProxy = "localhost,127.0.0.1"
```

Run `yzc build --base-image` from the repository root. `image` is the output tag, while `baseImage` supplies Dockerfile's `BASE_IMAGE`. When `engine` is omitted, yuzhicai probes `docker info` first and then `podman info`, using the first available engine; set `engine` to force a specific one. The platform is fixed to `linux/amd64` and does not need to be declared. The tool list defaults to `["fd@latest", "rg@latest", "pi@latest"]`. `dockerfile` and `context` default to `images/yuzhicai-pi/Dockerfile` and `images/yuzhicai-pi`; relative values are resolved from the current working directory. The command builds only the local image: it does not push, create an Aliyun template, or change the existing `yzc build --backend …` behavior.

The optional `proxy` value maps to both `BUILD_HTTP_PROXY` and `BUILD_HTTPS_PROXY`, while `noProxy` maps to `BUILD_NO_PROXY`. The Dockerfile explicitly exports them as uppercase and lowercase proxy variables for apt and the user-global mise installation. This works with both Docker BuildKit and Podman/Buildah, including base images that define empty proxy environment variables. Proxy values are not persisted as runtime environment variables; because custom build arguments can appear in build history, the proxy URL must not contain credentials.

Templates add the default user to the `docker` group. If the Docker daemon is not already running, start it with `sudo -n dockerd`. When image pulls require a proxy, pass non-secret `HTTP_PROXY` and `HTTPS_PROXY` values to `dockerd` itself; setting them only for the Docker CLI does not configure the daemon's pull network. Build-step environment values are not runtime daemon configuration.

Template management requires explicit RAM credentials in `ALIBABA_CLOUD_ACCESS_KEY_ID` and `ALIBABA_CLOUD_ACCESS_KEY_SECRET`, plus `ALIBABA_CLOUD_SECURITY_TOKEN` for STS. The RAM identity needs `sandbox:CreateTemplate`, `sandbox:GetTemplate` and `sandbox:ListTemplates`. The existing `E2B_*` variables authenticate sandbox operations. If you keep these locally in `.env`, load it explicitly with `node --env-file=.env`. [Aliyun template OpenAPI](https://help.aliyun.com/zh/agent-sandbox/build-and-manage-custom-templates-with-code)

Every project must provide non-interactive, idempotent commands:

```bash
mise install
mise run prepare
```

yuzhicai does not infer languages or package managers. The project owns those tasks. The Gondolin driver sets `tmpfs: {}` by default so normal scratch paths are captured by disk checkpoints; project state in external VFS mounts is not captured.

Configure static hostname mappings for every project in `[defaults].hosts`. Each IPv4 or IPv6 address maps to a non-empty list of exact hostnames:

```toml
[defaults]
hosts = { "192.168.1.11" = ["bju", "bju-ext-001"] }
```

Clean and incremental prepare update a marked yuzhicai block in the sandbox `/etc/hosts` before Git clone or fetch, producing a line such as `192.168.1.11 bju bju-ext-001`. The update runs directly when its directory is writable and otherwise uses non-interactive `sudo -n`; insufficient privileges fail prepare before Git. Repeated prepares replace that block without duplicates and preserve all unmanaged entries. Removing the configuration clears the block on the next prepare. Only prepare refreshes these mappings; resolve and run use the hosts file captured in the restored snapshot.

Set non-secret process variables for prepare and runtime in `[defaults.env]` for every project or in a project's `env` table for one project.

```toml
[defaults.env]
HTTPS_PROXY = "http://proxy.example.com:1080"

[projects.private-example.env]
MISE_LOG_LEVEL = "info"
```

A selected named authorization can also contribute an `env` table, as shown below. Values merge in this order: `defaults.env`, each selected `authorization.<name>.env` in the project's `authorizations` order, then project `env`. Later values override earlier ones.

Both proxy bypass variables are calculated after this merge and include `localhost`, `127.0.0.1`, the effective header-injection hosts and any extra entries in `NO_PROXY` or `no_proxy`. Clients that honor them use the backend credential-injection path for those hosts. All common, authorization and project environment values must be non-secret literals; `env:` references are rejected. Keep real credentials in network authorization rules.

`yzc run` launches commands through `mise exec`. Prepare also saves shell startup configuration in the project snapshot. A Bash, Zsh or POSIX login shell opened as the prepared user can load the effective variables and mise when started from that snapshot. A shell opened in the user's home starts in the project workspace. A bare provider template supplies the base tools and needs a project snapshot for project-specific setup. When a console starts a snapshot directly, the provider needs its own authorization rules for access to private services. [mise shell setup](https://mise.jdx.dev/shell-setup.html)

## Private repositories and package registries

Define each reusable authorization once and list its name in each project's `authorizations`. Each rule targets one exact host.

```toml
[authorization.gitlab]
host = "git.example.com"
type = "gitlab"
args = ["env:GITLAB_PAT"]

[authorization.gitlab.env]
GIT_TERMINAL_PROMPT = "0"

[authorization.github]
host = "github.com"
type = "github"
args = ["env:GITHUB_PAT"]

[authorization.nexus]
host = "nexus.example.com"
type = "basic_auth"
args = ["reader", "env:NEXUS_PASSWORD"]

[authorization.registry]
host = "registry.example.com"
type = "header"
args = ["X-Api-Key", "env:REGISTRY_API_KEY"]

[projects.private-example]
repository = "https://git.example.com/team/private-example.git"
authorizations = ["gitlab", "github", "nexus", "registry"]
trusted = true
```

The optional `[authorization.<name>.env]` table applies only to projects that select that named authorization. Inline authorization rules in network profiles do not support `env`.

`gitlab` and `github` turn a token reference into Basic authentication for Git over HTTPS. Use a GitLab PAT with `read_repository` or a GitHub token with read access to its target repositories. `basic_auth` takes a username and a password reference. `header` takes a header name and a reference to its complete value. For Bearer authentication, set `args = ["Authorization", "env:API_AUTH"]` and put the full `Bearer …` value in `API_AUTH`. [GitLab PAT documentation](https://docs.gitlab.com/user/profile/personal_access_tokens/) [GitHub PAT documentation](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)

`trusted = true` is required because project commands can make requests using these credentials. Keep real values in the host environment. For a local `.env`, run `node --env-file=.env dist/cli/main.js prepare private-example`.

When a network profile is selected, its headers and inline authorization rules apply alongside the project's references. Use `[network-profiles.company.headers."npm.example.com"]` with `Authorization = "env:NPM_READONLY_AUTH"` to set a header directly on a profile. A project's named or inline rule cannot repeat a header already configured for the same host. Header names are compared case-insensitively.

SOPS can supply the environment without a custom secret manager:

```bash
sops exec-env secrets.enc.yaml 'node dist/cli/main.js prepare --all'
```

Aliyun Agent Sandbox defaults to exact-host HTTPS port 443 rules. If a deployment rejects port-qualified rules, `headerInjection = "host"` under its Aliyun backend selects exact-domain rules that cover both HTTPS 443 and plain HTTP 80. On supported templates, prepare imports the platform CA into a writable project JDK trust store for authenticated Java requests. The adapter clears header rules before taking a snapshot and reapplies current values on restore. [Aliyun credential injection](https://help.aliyun.com/zh/agent-sandbox/credential-injection/) [Aliyun certificate trust](https://help.aliyun.com/zh/agent-sandbox/credential-usage-limits)

Gondolin requires an exact entry in `allowedInternal` if the destination resolves internally. Omit `allowed` to allow public destinations, or set `allowed = []` to deny all mediated HTTP(S) traffic.

## CLI

Project management:

```bash
node dist/cli/main.js add https://github.com/jdx/mise.git --backend local
node dist/cli/main.js ls
node dist/cli/main.js inspect mise
node dist/cli/main.js rm mise
```

Clean and incremental prepare:

```bash
node dist/cli/main.js prepare mise --clean
node dist/cli/main.js prepare mise
node dist/cli/main.js prepare --all --concurrency 2
```

Prepare gives new Aliyun provider snapshots a project-qualified display name, `<project>-<snapshot-id>` such as `kt-mixer-0d4f1f93-864e-428d-935d-b1f22f5b03ab`. The project prefix is normalized to lowercase letters, digits and hyphens, and the full name is capped at 63 characters. Internal UUIDs, provider references and restore behavior are unchanged; existing snapshots are not renamed. Gondolin checkpoint filenames continue to use the internal UUID.

Snapshots and native consumption:

```bash
node dist/cli/main.js snapshots mise
node dist/cli/main.js resolve mise --json
node dist/cli/main.js pin <snapshot-id>
node dist/cli/main.js unpin <snapshot-id>
node dist/cli/main.js gc --dry-run
node dist/cli/main.js gc
```

A resolve descriptor contains the native checkpoint path and no credentials. A consumer can load it with Gondolin and must apply its own current network policy:

```ts
import { VmCheckpoint } from "@earendil-works/gondolin";

const checkpoint = VmCheckpoint.load(descriptor.snapshotRef);
const vm = await checkpoint.resume({
  sandbox: { vmm: "qemu" },
  // Supply current httpHooks/env here; do not reuse an old policy.
});
await vm.start();
// Use the native SDK, then call vm.close().
```

Foreground prepared environments:

```bash
node dist/cli/main.js run mise -- bash
node dist/cli/main.js run mise --ref main -- ./gradlew check
node dist/cli/main.js run mise -- sh -c 'exit 23'
```

The CLI restores the snapshot, applies the current network profile, checks out the requested ref, runs `mise install` and `mise run prepare`, then executes the command. stdout and stderr are forwarded, the host stays alive until completion, and the sandbox is destroyed before the CLI returns the command's exit code. Interactive commands use Gondolin's native PTY when all standard streams are TTYs. Foreground run rejects `--json` so command output is not mixed with descriptor JSON.

TypeScript consumers can hold the provider-native environment in their own process:

```ts
import { VM } from "@earendil-works/gondolin";

const environment = await yuzhicai.launch<VM>({
  project: "mise",
  backend: "local",
  ref: "main",
});
try {
  await environment.native.exec(["/usr/bin/env", "git", "status"], {
    cwd: environment.descriptor.workspace,
  });
} finally {
  await environment.dispose();
}
```

The caller owns the native VM and must dispose it. No resolved credentials are exposed through the handle.

Detached delivery is a separate optional capability:

```bash
node dist/cli/main.js run mise --detach --json
```

The current Gondolin SDK VM does not outlive its creator, so this command returns `UnsupportedCapabilityError`. yuzhicai does not add a daemon, supervisor or process proxy to simulate detached lifetime.

Diagnostics:

```bash
node dist/cli/main.js backends
node dist/cli/main.js jobs
node dist/cli/main.js logs <job-id>
node dist/cli/main.js doctor
```

Use `--json` on any data command for stable stdout JSON. Logs go to stderr. Use `--config /path/config.toml` and `--state /path/state` for isolated invocations.

## Tests

```bash
mise exec -- pnpm build
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm test:integration
mise exec -- pnpm test:contract
```

The default contract command reports real tests as not requested. It is not evidence of Provider support. Run the real matrix explicitly:

```bash
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://192.168.31.101:2080 \
YZC_RUN_GONDOLIN_CONTRACT=1 \
mise exec -- pnpm exec vitest run tests/contract -t "qemu:"
```

Replace `-t "qemu:"` with `-t "krun:"` on a host with read/write `/dev/kvm`. Do not silently switch VMMs. The contract uses a host-local HTTP service and non-secret canaries to verify header replacement, checkpoint isolation, credential rotation and cleanup.

## Security and lifecycle

- Only complete prepares can publish a snapshot; failed or older results cannot replace a newer head.
- TOML is the declarative source of truth. SQLite stores runtime metadata only.
- SQLite transactions and renewable leases coordinate independent CLI processes. Publication verifies the prepare lease inside the transaction.
- GC claims snapshots in SQLite after rechecking heads, pins, live leases and delivered sandboxes. A claimed snapshot is unavailable for pinning or restore, and a later GC can retry failed deletion.
- Prepare, resolve and run reuse snapshots whose recorded source matches the current project and backend configuration. Snapshots created before source tracking was added remain listed and pinnable. Run `yzc prepare <project>` once to replace an older head.
- Project trust applies to the effective network profile, including a run-time `--network` override.
- Snapshot files are sensitive artifacts even when the runtime network profile is public.
- No Git push, SSH private keys, plaintext guest tokens, TLS-verification bypass, Shogun dependency or resident server is used.

See `SPEC.md`, `AGENTS.md`, `docs/adr/` and `docs/capability-validation.md` for design decisions and current verification limits.
