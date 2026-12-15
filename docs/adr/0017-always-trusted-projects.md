# ADR 0017: Projects are always trusted; explicit authorization attachment is the gate

## Decision

Remove the project `trusted` flag and its checks. Projects are always trusted: `mise --yes trust` always runs during prepare, and no trust condition guards phase authorization selection. The TOML key is accepted but ignored while existing configurations migrate, then rejected in a later cleanup.

The security gate becomes exactly one: authorizations enter a project only by explicit attachment to one of its phases by the configuration author. A repository therefore has access to precisely the credentials the operator attached to it, and nothing else.

## Rationale

Trust existed to force a human decision between "I added a repo" and "this repo's build scripts can use credentials". With a single configuration authority per host — the operator for standalone mode, the builder for [team mode](0015-team-mode-builder-server.md) — the explicit per-phase attachment is already that decision, recorded in TOML. A second boolean adds ceremony without adding isolation, and it was one more field that team conventions had to keep in sync.

## Consequences

The `AGENTS.md` invariant "Require explicit project trust for any phase that selects an authorization" is replaced by the attachment rule above. Schema, validation errors, CLI help and `doctor` lose the trust checks; tests that exercise untrusted projects are removed with them. Adding an authorization to a project phase is from now on the documented act of granting that repository access to those credentials.
