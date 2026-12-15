# ADR 0016: Drop the snapshot source fingerprint

## Decision

Remove `snapshotSource` fingerprint verification and the reuse gate built on it. Snapshot resolution returns the latest ready, unexpired head for a project on the backend; snapshot identity is the builder configuration's project `name` plus recency. Snapshot metadata keeps informational provenance only: branch, commit, builtAt and templateId.

When the builder's own backend or template configuration changes, its stored head metadata `templateId` no longer matches the configured template, and the next build is a clean prepare instead of an incremental one.

## Rationale

The fingerprint verified that two independent configurations agree on what a snapshot was built from. In [team mode](0015-team-mode-builder-server.md) there is only one snapshot producer and its configuration is the single authority; members cannot modify how snapshots are built, so there is no second configuration to protect against. Verification without a second party is dead weight.

## Consequences

Supersedes [ADR 0005](0005-snapshot-source-and-provider-reference.md). Member configuration drift is no longer detectable by comparing fingerprints; server responses are authoritative, and a mismatched request (unknown project, wrong backend) fails with a plain error. Branch and ref selection becomes checkout state of a delivered sandbox, not snapshot selection, so `run --ref` loses its snapshot-phase meaning in team mode. `AGENTS.md` reuse invariant wording changes accordingly.
