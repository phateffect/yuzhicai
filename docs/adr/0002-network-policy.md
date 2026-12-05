# ADR 0002: Placeholder-based exact-host network policy

## Decision

Compile every Network Profile header into a unique high-entropy Gondolin placeholder and a control-plane secret. An exact-host `onRequest` hook writes the placeholder; Gondolin substitutes the real value only for the secret's allowed host. Compile a fresh policy for every create and restore.

## Rationale

Real values never need to enter the guest environment, filesystem, Git configuration or checkpoint. Exact matching and per-redirect policy evaluation prevent accidental cross-domain forwarding. Header rules do not expand the network allowlist. Explicit `allowedInternal` entries are required for internal addresses.

## Consequences

Secrets can be rotated without rebuilding a snapshot. Checkpoints are always loaded from disk before resume, preventing old in-memory VM options from supplying stale policy. Hooks never log requests because later phases may contain substituted values. Unverified client-independent lifetime and reconnection remain disabled rather than assumed.
