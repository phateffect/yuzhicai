# AGENTS.md

## Purpose

yuzhicai is a mise-native development environment snapshot manager. The implementation baseline is `SPEC.md`. The scope is the standalone CLI plus the team-mode builder server ([ADR-0015](docs/adr/0015-team-mode-builder-server.md)) on Aliyun E2B, the only backend. Do not add other cloud providers, a local VM backend, Shogun integration, or non-goals other than the Server Mode one that ADR-0015 supersedes.

## Commands

Use mise and pnpm:

```bash
mise install
mise exec -- pre-commit install
mise exec -- pnpm install
mise exec -- pnpm build
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm test:integration
mise exec -- pnpm test:contract
mise run secrets:scan
```

The pre-commit hook is the official gitleaks `gitleaks-system` hook, pinned to `v8.30.1` in `.pre-commit-config.yaml`, scanning staged changes with the mise-installed binary; commit from a mise-activated shell. `mise run secrets:scan` scans the full Git history. `.gitleaksignore` lists the exact commit fingerprints of the two synthetic AccessKey fixtures in the unit-test history and nothing else.

Run the real Aliyun contracts only when intended. They create billable sandboxes and need `E2B_API_KEY`, `E2B_API_URL`, `E2B_DOMAIN`, `YZC_ALIYUN_TEMPLATE`, and a matching `YZC_ALIYUN_REGION` and `YZC_ALIYUN_TEAM_ID`:

```bash
YZC_RUN_ALIYUN_CONTRACT=1 mise exec -- pnpm exec vitest run tests/contract
```

The team-mode prerequisite contracts (`tests/contract/team-mode.test.ts`, ADR-0015 Phase 0) reuse `E2B_API_KEY` for the member side by default; set `YZC_E2B_MEMBER_API_KEY` to a second key of the same Team for true cross-key evidence, and `YZC_TEAM_CONTRACT_REPO` when the default public repository is unreachable from the sandbox network:

```bash
YZC_RUN_ALIYUN_CONTRACT=1 mise exec -- pnpm exec vitest run tests/contract/team-mode.test.ts
```

Use `HTTPS_PROXY=http://192.168.31.101:2080` only for downloads when needed. Never disable TLS verification.

## Structure

- `src/config`: validated three-file TOML (`config.toml`, `authorizations.toml`, `runtime.toml`) and the Config Store, which serializes cross-process writers and atomically replaces changed files.
- `src/network`: secret resolution and the resolved network profile handed to the backend.
- `src/backends`: internal Backend contract, Aliyun E2B adapter and template builder. One configuration has one `[backend]` with `provider = "aliyun"`.
- `src/images`: builds with the built-in Dockerfile under `images/<provider>` and registry pushes.
- `src/db` and `migrations`: Drizzle schema and migrations.
- `src/jobs`: shared command execution and redacted step logs, sandbox ownership and temporary cleanup ([ADR-0021](docs/adr/0021-sandbox-job-ownership.md)).
- `src/prepare`: Git/mise orchestration.
- `src/snapshots`: resolve, retention and GC.
- `src/core`: public environment-management API and recovery.
- `src/cli`: Commander interface and stable JSON.
- `src/server`: the team-mode builder role — scheduled builds (`scheduler.ts`), sandbox delivery (`delivery.ts`), HTTP surface (`http.ts`) and composition (`serve.ts`).

## Security invariants

- Real credentials may exist only in the control plane and backend egress proxy.
- Never inject real secrets into guest env/files, Git config, snapshots, logs or API output.
- Keep `defaults.env`, named authorization `env`, and project phase `envs` limited to non-secret literal values. A project has a `snapshot` phase for prepare and a `runtime` phase for run and detach; each selects authorizations by name, and an authorization needs `availableInRuntime = true` to be selected at runtime. Each phase merges loopback and its effective credential-injection hosts into `NO_PROXY` and `no_proxy`.
- Network profiles declare host rules only. Credentials live in `authorizations.toml` as `env:` references.
- Keep the `[backend.image]` proxy URL free of embedded credentials. Local image builds pass arguments directly to Docker/Podman. Push only a declared `[backend.image]` with `push = true` and no `--no-push`, to the registry named by `image.tag`.
- Never handle the local engine's registry password. Confirm that Docker or Podman is already logged in before a build that pushes, and keep registry credentials out of build arguments and image layers. `[backend.imageRegistry].auth` is only for the provider's template builder: resolve it before any OpenAPI call and keep it out of fingerprints and tags.
- Use HTTPS repository URLs without embedded credentials.
- Projects are always trusted. Authorizations enter a project only by explicit attachment to one of its phases (ADR-0017); the `trusted` TOML key is ignored while existing configurations migrate.
- The builder server authenticates members with a deployment bearer token over HTTPS only, never receives member credentials, and its responses carry only sandbox or snapshot references. It fetches from Git and never pushes.
- Use exact hosts in project network rules. With no network profile configured, managed Aliyun VPC templates rely on provider routing and security groups. Optional host rules apply on create, restore and delivery.
- A delivered sandbox keeps only the member's runtime-phase credentials. Plain `create` keeps the prepared commit and restores with host rules only, skipping build credentials and Git/mise refresh in both modes (ADR-0018). For standalone runs and branch requests, restore with the snapshot phase, refresh Git and mise, then clear every credential and apply the runtime phase before delivery (ADR-0012). In team mode, the builder builds with the snapshot phase, clears every credential while preserving host restrictions before handing a sandbox over, and the member applies the runtime phase on connect (ADR-0015).
- Use explicit, environment-referenced credentials for template management (`aliyunAccessKeySecret` must be an `env:` reference). Reject missing credentials before calling Alibaba Cloud OpenAPI. Keep them out of template build steps and guest config.
- Recompile network policy from the current phase on every create, restore and delivery.
- Fail closed on unverified capabilities. Do not enable create or detached Run without independent-lifetime, external-access and persistent-authentication proof. Foreground Run owns the sandbox until the command exits.
- Unit doubles and fake backends are not real Provider contract evidence.

## Reliability

- For clean and incremental snapshot builds, install tools once and run `mise run prepare` twice consecutively in the same workspace (ADR-0020). Stop on either failure. Keep run and branch refreshes single-pass.
- Only publish after every prepare step succeeds.
- Keep old heads on failure and verify snapshot ordering and prepare lease ownership in the publication `IMMEDIATE` transaction.
- Use SQLite leases for cross-process exclusion; p-queue alone is insufficient.
- Reuse the latest ready, unexpired snapshot head per project and backend; provenance metadata is informational only (ADR-0016).
- Recheck pins, active leases and delivered sandboxes when claiming a snapshot for GC.
- Keep foreground sandboxes `ready` under the job lease until cleanup. Reserve `delivered` for ownership transfers. Recovery skips delivered sandboxes. Cleanup of `managed_sandboxes` and explicit destroy share a per-sandbox lease. Explicit destroy is limited to detached records owned by this state directory, provider, region and Team.

## Changes

- Write focused tests before implementation and run the relevant suite after each change.
- Generate migrations with `mise exec -- pnpm db:generate`; do not create a second hand-maintained schema.
- Keep `README.md`, `SPEC.md`, `AGENTS.md` and `docs/capability-validation.md` consistent with actual behavior.
- Record important decisions as short ADRs in `docs/adr`.
- Do not initialize Git, commit, push or create unrelated artifacts unless the user asks.

## Experimental GitLab adapter

- Keep GitLab protocol and lifecycle handling in `src/runner` (ADR-0019). Use the existing Aliyun registry and restore lease. A dedicated ci-jvm project supplies the trusted head.
- Authorize from JOB_RESPONSE_FILE against the Manager mapping. Never persist the response or script, forward Manager credentials, replay ambiguous executions or snapshot Job sandboxes. Only GitLab-generated scripts carry GitLab Job credentials.
- See examples/gitlab-runner for deployment and pending real acceptance checks.
