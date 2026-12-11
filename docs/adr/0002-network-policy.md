# ADR 0002: Placeholder-based exact-host network policy

## Decision

Compile every Network Profile header into a unique high-entropy Gondolin placeholder and a control-plane secret. An exact-host `onRequest` hook writes the placeholder; Gondolin substitutes the real value only for the secret's allowed host. Compile a fresh policy for every create and restore.

## Rationale

Real values never need to enter the guest environment, filesystem, Git configuration or checkpoint. Exact matching and per-redirect policy evaluation prevent accidental cross-domain forwarding. Header rules do not expand the network allowlist. Explicit `allowedInternal` entries are required for internal addresses.

## Consequences

Secrets can be rotated without rebuilding a snapshot. Checkpoints are always loaded from disk before resume, preventing old in-memory VM options from supplying stale policy. Hooks never log requests because later phases may contain substituted values. Unverified client-independent lifetime and reconnection remain disabled rather than assumed.

## Aliyun Agent Sandbox

Network profiles accept raw environment-backed headers and GitLab, GitHub, Basic Auth and custom header recipes. Resolve recipes before calling the backend. Aliyun Agent Sandbox sends rules for exact destinations on HTTPS port 443 to its egress gateway. Clear the rules before snapshotting and preserve the configured outbound selectors. Resolve the current profile again on restore. A VPC can use the template's network access with no project-level allowlist.

Define reusable recipes under `[authorization.<name>]` and attach them with project `authorizations`. Merge them with the selected network profile when creating or restoring a sandbox. Require project trust and reject recipe headers that repeat an existing header at the same destination, comparing names case-insensitively. A project can reference credentials without declaring a network profile.

Amended by ADR 0010: Network profiles declare host rules only. Credential recipes live in `authorizations.toml` as `[authorizations.<name>]` and are attached per project phase; inline profile authorizations and raw profile headers were removed.

Amended by ADR 0011: the Gondolin placeholder compiler and `allowedInternal` were removed. Authorizations are resolved on the host and applied as Aliyun exact-host rules; ADR 0012 replaces them on a live sandbox at delivery.