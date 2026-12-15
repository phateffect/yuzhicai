# yuzhicai Team Mode Implementation Plan (Builder Server + HTTP Delivery)

> Decisions: `docs/adr/0015` (builder server, HTTP delivery), `docs/adr/0016` (no source fingerprint), `docs/adr/0017` (always trusted). This plan turns them into code in the order below. Work test-first per `AGENTS.md`: write the focused test, then the change, and run the relevant suite after each task.

**Goal:** One codebase, two roles. A builder server produces project head snapshots on a schedule and delivers prepared sandboxes over HTTP; the member CLI restores, applies its own runtime phase and hands over a shell. Aliyun E2B stays the only backend.

**Constraints:** Aliyun only; no other cloud providers; no Shogun; no local VM backend. Real credentials only in control planes (builder config, member config) and the backend egress proxy. The server never receives member credentials and never pushes to Git. Standalone mode keeps working: this plan adds roles, it does not remove the single-host flow except where an ADR says so (fingerprint, trust flag, refresh step).

---

## Phase 0 — Contract verification (billable, opt-in)

Purpose: prove the three facts the whole design rests on before any server code exists. The tests are written in `tests/contract/team-mode.test.ts`; they stay skipped until run with credentials:

```bash
YZC_RUN_ALIYUN_CONTRACT=1 mise exec -- pnpm exec vitest run tests/contract/team-mode.test.ts
```

Without `YZC_E2B_MEMBER_API_KEY` the member steps reuse `E2B_API_KEY`: the mechanics are exercised, but the run is labeled same-key mode and is not cross-key evidence.

- [x] **0.1 Connect + network switch.** Member-key (same-key mode) `Sandbox.connect` + exec on a builder-created sandbox PASS; static `updateNetwork` internet cut/restore observed from inside the sandbox across repeated runs. Cross-key variant still needs `YZC_E2B_MEMBER_API_KEY`.
- [x] **0.2 Foreign applyNetwork.** PARTIAL FAIL: `allowInternetAccess` switching works, but runtime transform-header injection does not take effect at all (attach-instance method, static method, 10 s settle wait; intranet and public hosts alike), and create-time injection proved unreliable (1 pass / 4 failures across settle waits). Recorded with the full probe matrix in `docs/capability-validation.md`.
- [x] **0.3 Scheduled cycle.** PASS end to end in 33.4 s on template `3u6fq84k2jdl8il1ebqz`: clean prepare → snapshot → restore head → incremental fetch + `mise install` + `mise run prepare` → snapshot → member restore with workspace verification.
- [x] **0.4 Results recorded** in `docs/capability-validation.md` ("Team mode prerequisites"). The injection failure is a blocker for member `run`: `sandboxReconnection` stays `null`, member `run` stays fail-closed, and Aliyun-side clarification of the egress-proxy mechanism is required before the capability can be flipped.

## Phase 1 — Builder server skeleton

Files: `src/server/{http,scheduler,build}.ts`, `src/server/routes/projects.ts`, `tests/unit/server-*.test.ts`, `tests/integration/server.test.ts`.

- [x] **1.1 Config role.** Extend the three-file model with the builder role: project `schedule` (default `1d`, minimum `1h`); builder-only settings (`[server] listen`, `token` env reference — an `env:` reference, never a literal). Members get `[server] url` + `token` reference in a later task. Validation errors name the file and key.
- [x] **1.2 Head store.** Provenance (preparedBy, branch, plus the existing commit/templateRef/createdAt) lives in the snapshot metadata JSON — no schema migration needed (deviation from the original plan). `PrepareEngine` records `preparedBy` (default `standalone`, builder passes `builder`).
- [x] **1.3 Build job.** The scheduled build reuses `PrepareEngine.prepare` (lease, restore-or-clean, publish in the `IMMEDIATE` transaction, failure keeps the old head); the server passes `preparedBy: "builder"` and resumes schedule state from stored head timestamps.
- [x] **1.4 Scheduler.** `src/server/scheduler.ts`: interval-driven (default 1d, tick 60s), one in-flight build per project (plus the SQLite prepare lease), missed ticks coalesce, failures reported via `onError`. Unit-tested with a manual clock.
- [x] **1.5 HTTP.** `src/server/http.ts` (node:http, no new dependencies): `POST /projects/{name}/sandboxes {branch?, newBranch?}` → `{sandboxId, workspace, branch, commit, snapshotRef}`; `GET /projects/{name}` head metadata; `GET /healthz`. Bearer token (timing-safe compare), JSON body limit 64 KiB, error mapping 400/401/404/405/409/413/502. Delivery restores the head, fetches, checks out (or creates a sandbox-local branch), runs `mise install` + `mise run prepare`, clears every credential via `applyNetwork`, marks the managed sandbox `delivered` and returns — success keeps the sandbox running for the member; failure destroys it and returns the error.
- [x] **1.6 Stable JSON + logs.** HTTP responses are stable JSON; delivery logs through `JobLogger` (redacted); scheduled-build failures go to stderr via the CLI.

## Phase 2 — Member CLI

Files: `src/core/yuzhicai.ts` (run path), `src/cli/program.ts`, `src/config/schema.ts`, `tests/unit/*.test.ts`, `tests/integration/*.test.ts`.

- [x] **2.1 Drop the fingerprint.** `snapshotSource` removed; `resolve`/`reusableHead` return the latest ready, unexpired head per project+backend (ADR-0016). The builder's own template/image identity survives as `templateIdentity` metadata: a mismatch falls back to a clean prepare. Scope/legacy/repository-change tests rewritten to the reuse semantics.
- [x] **2.2 Always trusted.** `trusted` gate removed; the TOML key is tolerated and ignored (ADR-0017); `mise --yes trust` always runs; `yzc add` loses `--trusted`; untrusted-path tests removed.
- [x] **2.3 Member run path.** `Backend.connect` added (Aliyun: `Sandbox.connect` with the member key; fail-closed behind `sandboxReconnection === true` until the Phase 0 contracts pass). `BuilderClient` (fetch, bearer, status mapping). `yzc run --branch/--new-branch` requests a sandbox from the builder, connects, applies the member's runtime phase, runs shell initialization, executes the command and destroys the sandbox on exit; `--ref` and `--detach` fail closed. `yzc resolve` in member mode reports the builder's head metadata.
- [x] **2.4 Role guards.** `prepare`, `gc` and `build` reject member configurations with an actionable message; standalone behavior unchanged.
- [x] **2.5 Doctor split.** Member: server token + reachability, reconnection capability, no template-credential or local-expiration checks. Builder: existing checks plus a schedule-inside-lifetime warning (provider lifetime 7d).

## Phase 3 — Documentation and examples

- [x] **3.1 SPEC.md.** Server Mode chapter replaced by Team Mode (roles, actual API table, delivery semantics, credential boundaries, member capability gating); §9.4/§10.4 trust rewritten per ADR-0017; §12.3 reuse per ADR-0016 with the `templateIdentity` clean-prepare rule; run flow gains the member-mode paragraph and `--branch/--new-branch`; §17.2 documents the implemented scheduler.
- [x] **3.2 README.md.** Status reports team mode as implemented with the fail-closed capability note; `[server]` role subsection with both examples and the delivery API table; member run/resolve usage; trust, reuse and delivery paragraphs updated.
- [x] **3.3 AGENTS.md.** Structure gains `src/server`; scope paragraph points at ADR-0015; commands include the team-mode contract run.
- [x] **3.4 examples/aliyun/**. `team/builder/` and `team/member/` three-file configurations; both parse and resolve to the intended role. The standalone example is unchanged except for the legacy `trusted` key.
- [ ] **3.5 capability-validation.md.** Team-mode prerequisites section added with the contract list and an explicit NOT VERIFIED status. Fold the executed Phase 0 evidence into this section after running the contracts.

## Sequencing notes

- Phases 1–2 are unit/integration work with fakes and need no billable resources; Phase 0 gates only the real-provider claims, not the code.
- ADR-0016 (2.1) and ADR-0017 (2.2) are independent of the server and can land earlier if standalone behavior should simplify first.
- The daily schedule default (1d) exists to stay inside the provider snapshot lifetime (7d) with margin; do not make it configurable below 1h in v1.
