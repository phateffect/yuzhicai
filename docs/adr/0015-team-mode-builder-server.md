# ADR 0014: Team mode — a builder server and HTTP delivery

## Decision

One codebase serves two roles on the same Aliyun E2B backend:

**Builder server** (the only snapshot producer). A small resident service with an HTTP interface and an internal scheduler.

- Scheduled build, default once per day: restore the project head snapshot (or the template when none exists), fetch and check out the default branch, run `mise install` and `mise run prepare`, take a new snapshot, and update the head. Failure keeps the old head. The schedule must stay well inside the provider's snapshot lifetime.
- HTTP interface, HTTPS only with a deployment bearer token:
  - `POST /projects/{name}/sandboxes` with `{branch?, newBranch?}` → `{sandboxId, workspace, branch, commit}`; on failure the sandbox is destroyed and the error is returned with a log reference. No stale fallback, no dedup, no freshness fast path: every request yields an independent personal sandbox.
  - `GET /projects/{name}` → head metadata (commit, branch, builtAt, snapshot expiry).
- Project identity is the builder configuration's `name`. The server never receives member credentials; every response carries only sandbox or snapshot references. It performs `git fetch` only, never push.

**Member CLI** (consumer). Restores and delivers sandboxes; runs no prepare, no retention, no GC.

- `run` asks the server for a sandbox, connects to it with the member's own team-scoped key, applies the member's own `runtime` phase through `backend.applyNetwork`, then delivers the shell. Member credentials never reach the server, and a delivered sandbox holds only the member's runtime credentials.
- Build-grade credentials exist only in the builder configuration's `snapshot` phase and are cleared from every sandbox before it is handed over.

## Rationale

Native Team snapshots are already the shared medium, so no new storage or protocol is needed beyond a thin orchestrator. Building a shared snapshot per request would cost a restore, a snapshot creation and a second restore on every run; delivering a personal sandbox costs one restore plus incremental prepare, which cached dependencies make fast. Scheduled builds exist to keep heads fresh and inside the provider snapshot lifetime, not to serve requests.

## Consequences

Supersedes the Server Mode non-goal in `SPEC.md` and "Do not add Server Mode" in `AGENTS.md`; both documents are revised with the implementation. The refresh step of [ADR 0012](0012-two-phase-sandbox-delivery.md) becomes a builder-side build step; standalone mode keeps the four-step delivery. [ADR 0016](0016-drop-snapshot-source-fingerprint.md) removes the source fingerprint this mode obsoletes. Before implementation, contract tests must verify: a member key connects to a server-created sandbox, the member key applies `applyNetwork` on it, and the scheduled build cycle restores, prepares and snapshots cleanly.
