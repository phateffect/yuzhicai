# AGENTS.md

## Purpose

yuzhicai is a standalone mise-native development environment snapshot manager. The implementation baseline is `SPEC.md`. The current scope is standalone prepare and snapshot management with Aliyun E2B prioritized and explicit Gondolin krun/QEMU support. Do not add other cloud providers, Server Mode, Shogun integration or SPEC non-goals.

## Commands

Use mise and pnpm:

```bash
mise install
mise exec -- pnpm install
mise exec -- pnpm build
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm test:integration
mise exec -- pnpm test:contract
```

Run the real QEMU contract only when intended:

```bash
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://192.168.31.101:2080 \
YZC_RUN_GONDOLIN_CONTRACT=1 \
mise exec -- pnpm exec vitest run tests/contract -t "qemu:"
```

Use the proxy only for downloads when needed. Never disable TLS verification.

## Structure

- `src/config`: validated TOML and atomic Config Store.
- `src/network` and `src/backends/gondolin/network.ts`: secret resolution and policy compilation.
- `src/backends`: internal Backend contract, Aliyun E2B adapter and template builder, and Gondolin adapter.
- `src/images`: local Docker/Podman base-image builds.
- `src/db` and `migrations`: Drizzle schema and migrations.
- `src/prepare`: Git/mise orchestration.
- `src/snapshots`: resolve, retention and GC.
- `src/core`: public environment-management API and recovery.
- `src/cli`: Commander interface and stable JSON.

## Security invariants

- Real credentials may exist only in the control plane and backend egress proxy.
- Never inject real secrets into guest env/files, Git config, snapshots, logs or API output.
- Keep `defaults.env`, named authorization `env`, and project `env` limited to non-secret literal values. Inline profile authorizations do not support `env`. Prepare and run merge loopback and effective credential-injection hosts into `NO_PROXY` and `no_proxy`.
- Keep the `[base-image]` proxy URL free of embedded credentials. Local image builds pass arguments directly to Docker/Podman and never push implicitly.
- Use HTTPS repository URLs without embedded credentials.
- Require explicit project trust for named authorizations and credentialed profiles, including run-time overrides.
- Use exact hosts in project network rules. Gondolin requires `allowedInternal` for internal addresses. With no network profile configured, managed Aliyun VPC templates rely on provider routing and security groups. Optional host rules apply on create and restore.
- Use explicit environment credentials for template management. Reject missing credentials before calling Alibaba Cloud OpenAPI. Keep them out of template build steps and guest config.
- Recompile network policy on every create/restore and load checkpoints from disk.
- Fail closed on unverified capabilities. Do not silently switch VMM or enable detached Run without independent-lifetime, external-access and persistent-authentication proof. Foreground Run and in-process launch use the Embedded lifecycle.
- Unit doubles and fake backends are not real Provider contract evidence.

## Reliability

- Only publish after every prepare step succeeds.
- Keep old heads on failure and verify snapshot ordering and prepare lease ownership in the publication `IMMEDIATE` transaction.
- Use SQLite leases for cross-process exclusion; p-queue alone is insufficient.
- Reuse snapshots with verified project and backend source metadata.
- Recheck pins, active leases and delivered sandboxes when claiming a snapshot for GC.
- Do not destroy delivered sandboxes during recovery.

## Changes

- Write focused tests before implementation and run the relevant suite after each change.
- Generate migrations with `mise exec -- pnpm db:generate`; do not create a second hand-maintained schema.
- Keep `README.md`, `SPEC.md`, `AGENTS.md` and `docs/capability-validation.md` consistent with actual behavior.
- Record important decisions as short ADRs in `docs/adr`.
- Do not initialize Git, commit, push or create unrelated artifacts unless the user asks.
