# ADR 0008: Common and authorization-scoped environment composition

## Decision

Use `[defaults.env]` for non-secret literals shared by every project and `[authorization.<name>.env]` for non-secret literals required by a selected named authorization. Inline Network Profile authorization rules do not accept `env`. Merge common values, selected authorization values in declaration order, and project `env`, with later values taking precedence. Calculate `NO_PROXY` and `no_proxy` after merging. There is no separate prepare-only environment configuration.

Use the resulting environment for prepare and runtime sandbox creation or restoration where supported, command execution, and shell initialization. Template build environment declarations remain separate.

## Rationale

Common proxy settings and authorization-specific non-secret settings should not need duplication across projects. Restricting every value to a literal keeps real credentials in the control plane and backend egress proxy rather than exposing them to guests or snapshots. A single composition function keeps prepare, run, launch, and detach consistent while retaining project-level overrides.

Amended by ADR 0010: a project has a `snapshot` phase and a `runtime` phase, each selecting authorizations and literal `envs`. There is now separate prepare-time and runtime environment selection; the merge order and the literal-only rule are unchanged within each phase.
