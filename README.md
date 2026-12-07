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

Override them with `--config` and `--state`. Start from [examples/config.toml](examples/config.toml) for Aliyun. Set the Team template name and a workspace writable by the template user. For a local VM, use [examples/gondolin.toml](examples/gondolin.toml) and select krun explicitly where supported.

Set `E2B_API_KEY`, `E2B_API_URL` and `E2B_DOMAIN` from the Aliyun Team configuration. For example, the Agent Sandbox endpoint pair for Beijing is `https://api.cn-beijing.sandbox.aliyuncs.com` and `cn-beijing.sandbox.aliyuncs.com`. The adapter also accepts the documented FC endpoint suffix `.e2b.fc.aliyuncs.com`. Use a separate backend ID and state for another Team or region. [Aliyun SDK configuration](https://help.aliyun.com/zh/agent-sandbox/e2b-sdk-integration-parameter-description)

```bash
node dist/cli/main.js --config examples/config.toml doctor
node dist/cli/main.js --config examples/config.toml prepare mise
node dist/cli/main.js --config examples/config.toml run mise --no-pty -- git status
```

The Aliyun adapter requires an empty public network profile. Private-resource profiles, host/path rules, PTY, detached delivery and in-process SDK handles are unavailable through this adapter. Snapshot expiry is recorded conservatively using the documented seven-day default. [Aliyun Snapshot documentation](https://help.aliyun.com/zh/agent-sandbox/snapshots)

Every project must provide non-interactive, idempotent commands:

```bash
mise install
mise run prepare
```

yuzhicai does not infer languages or package managers. The project owns those tasks. The Gondolin driver sets `tmpfs: {}` by default so normal scratch paths are captured by disk checkpoints; project state in external VFS mounts is not captured.

## Private resources on Gondolin

Use read-only, least-privilege credentials. Real values are resolved only from host environment variables and replaced by the Gondolin host-side egress layer:

```toml
[network-profiles.company]
allowed = ["git.example.com", "nexus.example.com"]
# allowedInternal = ["git.example.com"] # only when the host resolves internally

[network-profiles.company.headers."git.example.com"]
Authorization = "env:GIT_READONLY_AUTH"

[network-profiles.company.headers."nexus.example.com"]
Authorization = "env:NEXUS_READONLY_AUTH"

[projects.private-example]
repository = "https://git.example.com/team/private-example.git"
backends = ["local"]
network = "company"
trusted = true
```

`trusted = true` is mandatory for a credentialed profile because mise tasks execute project code. Environment values contain the complete header, for example `Bearer token` or a Basic value. Secrets never belong in TOML, Git URLs, guest env/files, logs or snapshots.

SOPS can supply the environment without a custom secret manager:

```bash
sops exec-env secrets.enc.yaml 'node dist/cli/main.js prepare --all'
```

Omit `allowed` to allow public destinations. Set `allowed = []` to deny all mediated HTTP(S). Header rules do not expand network access. Internal ranges remain blocked unless an exact host appears in `allowedInternal`.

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
