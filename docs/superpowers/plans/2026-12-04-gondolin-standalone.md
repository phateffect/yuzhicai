# yuzhicai Gondolin Standalone Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the SPEC v1.0 P1–P2 standalone CLI and real Gondolin adapter, with honest P0 capability evidence and no credential or lifecycle fallback.

**Architecture:** A thin TypeScript Core owns configuration, orchestration, metadata and publication. Gondolin SDK calls are isolated in one driver; network profiles compile to exact-host hooks and placeholder secrets. TOML is the only declarative source of truth, while SQLite stores jobs, snapshots, leases and managed sandboxes.

**Tech Stack:** Node.js 24, pnpm 12, TypeScript 7, Commander 15, Zod 4, smol-toml, Drizzle ORM + better-sqlite3, p-queue, pino, Vitest, Gondolin SDK 0.14.0.

---

**Execution constraints:** Work only in `/home/shiwei/Workspace/yuzhicai`. Do not initialize Git or commit because the user did not request commits. Run tests inline with `executing-plans`; do not dispatch subagents. P3/P4 and SPEC non-goals are excluded. Real krun validation is already environmentally blocked by missing `/dev/kvm`; continue unaffected work and report that blocker.

## File map

- `mise.toml`, `package.json`, `tsconfig.json`, `vitest.config.ts`, `drizzle.config.ts`: reproducible toolchain and test/build commands.
- `src/config/{paths,schema,store}.ts`: XDG paths, validated TOML model, atomic serialized writes.
- `src/network/{secrets,profiles}.ts`: environment-only secret resolution and exact-host/path policy.
- `src/backends/types.ts`, `src/backends/gondolin/{driver,network}.ts`: internal Backend contract and SDK adapter.
- `src/db/{schema,database,migrate}.ts`, `src/db/{snapshots,jobs,leases,sandboxes}.ts`: migrations and focused repositories.
- `src/prepare/{commands,engine}.ts`: safe argv-based Git/mise operations and prepare orchestration.
- `src/snapshots/service.ts`: resolve, publish, pin and retention/GC.
- `src/core/yuzhicai.ts`: public environment-management API and bounded queues.
- `src/cli/{main,program,output}.ts`: `yzc`, stable JSON, stderr logging and exit codes.
- `tests/unit`, `tests/integration`, `tests/contract`: fast tests, SQLite/fake-backend integration, and separately identified real-provider contracts.
- `docs/capability-validation.md`, `docs/adr`, `examples`, `README.md`, `AGENTS.md`: evidence and user-facing behavior.

### Task 1: Toolchain and package skeleton

**Files:** Create `mise.toml`, `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/version.ts`, `tests/unit/version.test.ts`, `.gitignore`.

- [ ] **Step 1: Write the failing smoke test**

```ts
import { expect, test } from "vitest";
import { VERSION } from "../../src/version.js";
test("exposes a semantic package version", () => expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/));
```

- [ ] **Step 2: Run the test and verify the initial failure**

Run: `mise exec -- pnpm vitest run tests/unit/version.test.ts`
Expected: FAIL because `src/version.ts` does not exist.

- [ ] **Step 3: Add the minimal toolchain**

```toml
# mise.toml
[tools]
node = "24.15.0"
pnpm = "12.26.0"
```

```json
{
  "name": "yuzhicai",
  "version": "0.1.0",
  "type": "module",
  "private": true,
  "bin": { "yzc": "./dist/cli/main.js" },
  "exports": { ".": "./dist/core/yuzhicai.js" },
  "engines": { "node": ">=24 <25" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "test": "vitest run tests/unit tests/integration",
    "test:contract": "vitest run tests/contract",
    "test:integration": "vitest run tests/integration",
    "db:generate": "drizzle-kit generate",
    "dev": "tsx src/cli/main.ts"
  }
}
```

Use `module`/`moduleResolution` `NodeNext`, `target` `ES2024`, `rootDir` `.`, `outDir` `dist`, strict TypeScript, and include `src` plus `tests`. Set Vitest to Node environment and 30-second test timeout. `src/version.ts` contains `export const VERSION = "0.1.0";`. Install the exact researched package versions, using Node-24-matched `@types/node` rather than Node 26 types.

- [ ] **Step 4: Verify the slice**

Run: `mise install && mise exec -- pnpm install && mise exec -- pnpm test && mise exec -- pnpm build`
Expected: smoke test PASS and `dist/version.js` emitted.

### Task 2: Validated configuration and atomic Config Store

**Files:** Create `src/config/paths.ts`, `src/config/schema.ts`, `src/config/store.ts`, `tests/unit/config.test.ts`, `examples/config.toml`.

- [ ] **Step 1: Write failing parser and atomic-write tests**

```ts
it("rejects credential literals and private profiles on untrusted projects", () => {
  expect(() => parseConfig({ projects: { app: { repository: "https://u:p@example.test/a.git" } } })).toThrow(/HTTPS|credential/i);
  expect(() => validateProjectTrust(configWithHeaders, "app")).toThrow(/trusted/i);
});
it("round-trips TOML without writing secrets to SQLite", async () => {
  const store = new ConfigStore(tempConfigPath);
  await store.update((config) => { config.projects.app = publicProject; });
  expect(parse(await readFile(tempConfigPath, "utf8")).projects.app.repository).toBe(publicProject.repository);
});
```

Also test XDG overrides, exact-host header maps, allow/deny/path rules, positive concurrency/retention, duplicate project IDs, and that `env:` references survive serialization unchanged.

- [ ] **Step 2: Run tests and verify failures**

Run: `pnpm vitest run tests/unit/config.test.ts`
Expected: FAIL on missing config exports.

- [ ] **Step 3: Implement schemas and store**

Define `Config`, `ProjectSpec`, `BackendSpec`, and `NetworkProfile` with Zod. Repository URLs must be `https:` and contain no username/password. Gondolin options are `template`, `vmm: "krun" | "qemu"` (default `krun`), `concurrency`, `memory`, `cpus`, and optional `rootfsSize`. A project has `repository`, optional `branch`, `workspace` (default `/workspace/<id>`), `backends`, optional `network`, `enabled`, `trusted`, and optional schedules retained as configuration only. Network profiles contain exact `allowed`/`denied` hosts, `headers[host][header] = "env:NAME"`, and optional per-host path allow/deny lists. Reject wildcard hosts in this version.

`ConfigStore.update` must use an in-process promise mutex, re-read the current file inside the mutex, write a same-directory temporary file with mode `0600`, `fsync`, rename, and clean the temporary file on failure. Cross-process preparation safety is handled by SQLite leases rather than pretending the TOML mutex is distributed.

- [ ] **Step 4: Verify config behavior**

Run: `pnpm test -- tests/unit/config.test.ts && pnpm typecheck`
Expected: PASS with no resolved secret values in fixtures or snapshots.

### Task 3: Secret resolution and Gondolin network policy

**Files:** Create `src/network/secrets.ts`, `src/network/profiles.ts`, `src/backends/gondolin/network.ts`, `tests/unit/network.test.ts`.

- [ ] **Step 1: Write failing security tests**

```ts
it("only resolves env references and redacts values from errors", () => {
  process.env.READ_TOKEN = "secret-value";
  expect(resolveSecret("env:READ_TOKEN")).toBe("secret-value");
  expect(() => resolveSecret("file:/token")).toThrow(/only env:/i);
  expect(redact("failed with secret-value", ["secret-value"])).toBe("failed with [REDACTED]");
});
it("injects a placeholder only for the exact host and allowed path", async () => {
  const compiled = compileNetworkProfile(profile, resolver);
  await compiled.httpHooks.onRequest!(requestFor("https://git.example.test/team/repo"));
  expect(request.headers.get("authorization")).toBe(compiled.placeholders[0]);
  expect(secretValue).not.toBe(JSON.stringify(compiled.env));
});
```

Test header-name case replacement, cross-host non-injection, denied hosts, path deny/precedence, redirect re-evaluation by invoking each hop independently, missing variables, empty secrets, and redaction of stdout/stderr/errors.

- [ ] **Step 2: Run tests and verify failures**

Run: `pnpm vitest run tests/unit/network.test.ts`
Expected: FAIL because resolver/compiler are absent.

- [ ] **Step 3: Implement the policy**

Use `createHttpHooks({ allowedHosts, secrets, secretPlaceholderMode: "unique", onRequest, isRequestAllowed })`. Give every host/header rule a unique placeholder and secret entry whose `hosts` contains only the exact host. `onRequest` matches `new URL(request.url).hostname.toLowerCase()`, enforces path rules, and calls `request.headers.set(header, placeholder)`; it never logs requests. Denied hosts return false from `isRequestAllowed`. Pass both returned `httpHooks` and `env` to VM creation. Keep resolved values in a private compilation result used only for redaction, never in descriptors, config, SQLite, or job logs.

- [ ] **Step 4: Verify policy tests**

Run: `pnpm test -- tests/unit/network.test.ts && pnpm typecheck`
Expected: PASS, including proof that no real header is present in `env`.

### Task 4: SQLite migrations and repositories

**Files:** Create `drizzle.config.ts`, `src/db/schema.ts`, `src/db/database.ts`, `src/db/migrate.ts`, `src/db/snapshots.ts`, `src/db/jobs.ts`, `src/db/leases.ts`, `src/db/sandboxes.ts`, `migrations/0000_initial.sql`, `tests/integration/database.test.ts`.

- [ ] **Step 1: Write failing persistence tests**

```ts
it("migrates and atomically publishes only a newer head", () => {
  const db = createTestDatabase();
  insertSnapshot(db, olderReady);
  insertSnapshot(db, newerReady);
  publishSnapshot(db, newerReady.id);
  expect(() => publishSnapshot(db, olderReady.id)).toThrow(/older/i);
  expect(headFor(db, pair).snapshotId).toBe(newerReady.id);
});
it("enforces an unexpired prepare lease across two connections", () => {
  expect(acquireLease(db1, prepareLease)).toBe(true);
  expect(acquireLease(db2, { ...prepareLease, owner: "other" })).toBe(false);
});
```

Test all SPEC columns, snapshot pin/unpin, active/expired lease handling, job transitions and redacted error/result JSON, managed-sandbox states, latest-head uniqueness, and restart discovery of unfinished jobs.

- [ ] **Step 2: Run tests and verify failures**

Run: `pnpm vitest run tests/integration/database.test.ts`
Expected: FAIL because schema/migrations do not exist.

- [ ] **Step 3: Implement schema and transaction methods**

Use the SPEC tables plus `snapshots.pinned_at` and `managed_sandboxes.metadata`. IDs are UUID strings and timestamps are ISO UTC strings. Add unique indexes on `snapshot_heads(project_id, backend_id)` and active lease ownership keys. `publishSnapshot` runs `BEGIN IMMEDIATE`, marks a pending snapshot ready, rejects a head whose snapshot `created_at` is newer, updates the head, and commits atomically. Lease acquisition deletes expired rows before inserting and never deletes an unexpired row owned by another job. Provide lease renewal/release and job log paths under the XDG state directory.

- [ ] **Step 4: Verify persistence**

Run: `pnpm test:integration -- tests/integration/database.test.ts && pnpm build`
Expected: PASS; migration reruns are idempotent.

### Task 5: Backend contract and real Gondolin krun/QEMU adapter

**Files:** Create `src/backends/types.ts`, `src/backends/gondolin/driver.ts`, `src/backends/registry.ts`, `tests/unit/gondolin-driver.test.ts`, `tests/contract/gondolin.test.ts`.

- [ ] **Step 1: Write failing adapter tests**

```ts
it("restores from a fresh disk checkpoint with current options", async () => {
  const driver = new GondolinDriver(config, sdkDouble);
  await driver.restore(snapshotRef, sandboxOptions);
  expect(sdkDouble.calls).toEqual(["load", "resume"]);
  expect(sdkDouble.resumeOptions.httpHooks).toBe(sandboxOptions.network.httpHooks);
});
it("does not claim unknown client-independent lifetime", () => {
  expect(driver.capabilities().sandboxLifetimeIndependentOfClient).toBeNull();
});
```

Unit-test SDK argument mapping, absolute checkpoint paths, create/exec/snapshot/close/delete/describe, checkpoint-terminated source semantics, unsupported path/capability errors, and cleanup idempotency. SDK doubles must be labeled unit tests, never real contract evidence.

- [ ] **Step 2: Run tests and verify failures**

Run: `pnpm vitest run tests/unit/gondolin-driver.test.ts`
Expected: FAIL because driver types are absent.

- [ ] **Step 3: Implement the thin SDK adapter**

Map the SPEC internal interface to `VM.create`, `vm.exec`, `vm.checkpoint`, `vm.close`, `VmCheckpoint.load`, `checkpoint.resume`, and `checkpoint.delete`. Always call `VmCheckpoint.load(ref)` before restore so previous in-memory VM options cannot be inherited. Use argv execution with `/usr/bin/env` as the executable, never concatenate repository URLs or refs into shell scripts. Snapshot refs are absolute `.qcow2` paths under the configured yuzhicai state directory. Set `tmpfs: {}` by default so `/root`, `/tmp`, `/var/tmp`, `/var/cache`, and `/var/log` are checkpointable, while documenting that external VFS mounts remain excluded. Advertise snapshot support, deletion, concurrent restore, exact host/path policy, and source termination from SDK documentation; keep reconnection/client-independent lifetime `null` until real tests prove them.

- [ ] **Step 4: Add real contract entry points**

The contract suite must run as a krun/QEMU matrix: create, exec, checkpoint, restore two isolated VMs, verify writes do not cross-contaminate, apply rotated network profiles, inspect guest env/files for configured canaries, delete snapshots and clean resources. If `YZC_RUN_GONDOLIN_CONTRACT=1` is absent, print `BLOCKED: real Gondolin contract not requested` and skip; if present and the explicitly selected VMM prerequisite fails, FAIL that matrix entry rather than skip or silently switch VMM. Record each VMM result separately in `docs/capability-validation.md`.

- [ ] **Step 5: Verify the adapter**

Run: `pnpm test -- tests/unit/gondolin-driver.test.ts && pnpm test:contract`
Expected: unit tests PASS; contract output explicitly reports BLOCKED on this host, not PASS.

### Task 6: Prepare commands and initial/clean/incremental engine

**Files:** Create `src/prepare/commands.ts`, `src/prepare/engine.ts`, `src/jobs/logger.ts`, `tests/unit/prepare-commands.test.ts`, `tests/integration/prepare-engine.test.ts`.

- [ ] **Step 1: Write failing orchestration tests**

```ts
it("does not publish or replace the head when prepare fails", async () => {
  fakeBackend.execResults.push({ exitCode: 1, stdout: "", stderr: "prepare failed" });
  await expect(engine.prepare("app", "local", {})).rejects.toThrow(/prepare failed/);
  expect(snapshotRepository.head(pair)).toBe(previousHead);
  expect(fakeBackend.destroyed).toContain(temporarySandboxId);
});
it("restores latest for incremental and creates from template for clean", async () => {
  await engine.prepare("app", "local", { clean: false });
  await engine.prepare("app", "local", { clean: true });
  expect(fakeBackend.operations).toEqual(["restore", "create"]);
});
```

Test clone, default-branch discovery, fetch/reset, `mise trust` only for trusted projects, `mise install`, `mise run prepare`, `sync`, nonzero exits, step renewal, current network application before project code, and redacted job logs.

- [ ] **Step 2: Run tests and verify failures**

Run: `pnpm vitest run tests/unit/prepare-commands.test.ts tests/integration/prepare-engine.test.ts`
Expected: FAIL because engine is absent.

- [ ] **Step 3: Implement safe commands and the state machine**

Commands use argument arrays such as `["git", "clone", "--", repository, workspace]`, `["git", "fetch", "--prune", "origin"]`, `["git", "reset", "--hard", "origin/HEAD"]`, and `["mise", "run", "prepare"]`; the driver prefixes `/usr/bin/env`. Use `git -C <workspace>` for existing repositories. Never implement push. The engine acquires a prepare lease, creates a persistent job, registers a managed sandbox, runs every step with log redaction, checkpoints to a unique pending path, publishes in one transaction, marks the job succeeded, and destroys/closes the temporary VM in `finally`. Incremental falls back to clean only for a missing/expired head, not for arbitrary prepare failures.

- [ ] **Step 4: Verify the state machine**

Run: `pnpm test -- tests/unit/prepare-commands.test.ts && pnpm test:integration -- tests/integration/prepare-engine.test.ts`
Expected: PASS, including cleanup and old-head preservation after injected failures.

### Task 7: Snapshot resolve, retention, pin/lease and GC

**Files:** Create `src/snapshots/service.ts`, `tests/integration/snapshot-service.test.ts`.

- [ ] **Step 1: Write failing lifecycle tests**

```ts
it("retains newest N ready snapshots and protects heads, pins and active leases", async () => {
  const result = await service.gc({ retention: 3 });
  expect(result.deleted).toEqual([unprotectedOldId]);
  expect(result.skipped).toEqual(expect.arrayContaining([headId, pinnedId, leasedId]));
});
it("dry-run reports identical candidates without provider deletion", async () => {
  await service.gc({ dryRun: true });
  expect(fakeBackend.deletedSnapshots).toEqual([]);
});
```

Test expired snapshots, pending/orphan cleanup, failed snapshots, pin/unpin idempotency, provider-missing metadata reconciliation, and descriptor omission of credentials.

- [ ] **Step 2: Run tests and verify failures**

Run: `pnpm vitest run tests/integration/snapshot-service.test.ts`
Expected: FAIL because service is absent.

- [ ] **Step 3: Implement lifecycle service**

Resolve only ready, unexpired snapshots for the requested `Project × Backend`. Return project, backend, driver, provider ref, commit, workspace, preparedAt and expiresAt. GC calculates candidates before any deletion; dry-run returns that list with no side effects. Real GC deletes provider artifacts first and database rows second, records individual failures, and always preserves heads, pins, active leases and delivered sandboxes. Remove untracked checkpoint files only after a conservative grace period and only inside yuzhicai’s snapshot directory.

- [ ] **Step 4: Verify lifecycle behavior**

Run: `pnpm test:integration -- tests/integration/snapshot-service.test.ts`
Expected: PASS.

### Task 8: Public Core, bounded concurrency and recovery

**Files:** Create `src/core/yuzhicai.ts`, `src/core/errors.ts`, `src/core/recovery.ts`, `tests/integration/core.test.ts`.

- [ ] **Step 1: Write failing public API tests**

```ts
it("runs one prepare per project/backend across competing callers", async () => {
  const results = await Promise.allSettled([core.prepare("app"), core.prepare("app")]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(fakeBackend.maxConcurrentForPair).toBe(1);
});
it("recovers expired jobs and never destroys delivered sandboxes", async () => {
  await core.recover();
  expect(expiredJob.status).toBe("interrupted");
  expect(fakeBackend.destroyed).not.toContain(deliveredSandboxId);
});
```

Test per-backend `p-queue` limits, `--all` global limits, disabled projects, backend selection, stable unsupported-capability errors, and no cross-backend snapshot substitution.

- [ ] **Step 2: Run tests and verify failures**

Run: `pnpm vitest run tests/integration/core.test.ts`
Expected: FAIL because public Core is absent.

- [ ] **Step 3: Implement the API**

Implement `register`, `prepare`, `resolve`, `run`, `listSnapshots`, and `gc` exactly at the environment-management boundary. Maintain one `p-queue` per backend and one queue for `prepareAll`; rely on SQLite leases for cross-process exclusion. `run` restores with a restore lease, applies the selected current profile, fetches/checks out the requested ref using argv, reruns mise, marks the sandbox delivered, and releases only the restore lease. If independent lifetime is not proven, throw `UnsupportedCapabilityError` before returning a descriptor. Recovery marks expired running jobs interrupted, cleans only resources with a supported reconnection/destroy capability, and leaves delivered sandboxes untouched.

- [ ] **Step 4: Verify Core**

Run: `pnpm test:integration -- tests/integration/core.test.ts && pnpm typecheck`
Expected: PASS; no public exec/spawn/file/port/PTY API added.

### Task 9: Complete CLI and stable JSON

**Files:** Create `src/cli/main.ts`, `src/cli/program.ts`, `src/cli/output.ts`, `tests/integration/cli.test.ts`.

- [ ] **Step 1: Write failing CLI tests**

```ts
it("writes only the descriptor to stdout in JSON mode", async () => {
  const result = await runCli(["resolve", "app", "--json"]);
  expect(result.stderr).toContain("resolving");
  expect(JSON.parse(result.stdout).snapshotRef).toBe(snapshotRef);
});
it("uses actionable nonzero failures without secret leakage", async () => {
  const result = await runCli(["prepare", "app"]);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Fix:");
  expect(result.stdout + result.stderr).not.toContain(secretCanary);
});
```

Cover add/rm/ls/inspect, prepare one/all/clean/backend/concurrency, snapshots/resolve/pin/unpin/gc/dry-run, run/ref/network/json, backends/jobs/logs/doctor, help, invalid usage, SIGINT cleanup, and human output.

- [ ] **Step 2: Run tests and verify failures**

Run: `pnpm vitest run tests/integration/cli.test.ts`
Expected: FAIL because `yzc` is absent.

- [ ] **Step 3: Implement Commander commands**

Keep stdout exclusively for data in JSON mode; send pino and progress to stderr. Map usage/config errors to 2, unsupported capability to 3, provider/prepare failures to 4, and internal errors to 1. Error messages include a `Fix:` action without environment-variable values. `add` derives a filesystem-safe project ID from the repository basename and permits explicit overrides only if needed by the implementation. `rm` modifies TOML through Config Store and does not delete native snapshots implicitly. `doctor` reports each check as pass/warn/fail and exits nonzero when required capabilities or secrets are unavailable.

- [ ] **Step 4: Verify the actual binary**

Run: `pnpm test:integration -- tests/integration/cli.test.ts && pnpm build && node dist/cli/main.js --help && node dist/cli/main.js doctor --config examples/config.toml`
Expected: tests/help PASS; doctor honestly fails required real-backend checks on this host without printing credentials.

### Task 10: P0 evidence, ADRs and user documentation

**Files:** Create `docs/capability-validation.md`, `docs/adr/0001-gondolin-sdk.md`, `docs/adr/0002-network-policy.md`, `docs/adr/0003-publication-and-leases.md`, `README.md`, `AGENTS.md`, `examples/config.toml`.

- [ ] **Step 1: Record verified evidence and explicit unknowns**

Document SDK 0.14.0 documentation/source URLs, host architecture, Node/mise versions, missing `/dev/kvm`, missing QEMU, and the exact contract command. Mark krun execution, private Git/Gradle/pnpm/uv authentication, checkpoint isolation, credential isolation, reconnection and process-independent lifetime as NOT VERIFIED, never PASS. Document the SDK facts that checkpoints stop the source VM, VFS/tmpfs are excluded by default, and resume options must be refreshed.

- [ ] **Step 2: Write concise ADRs**

Record why the thin SDK adapter was selected, how exact-host placeholder replacement works, why fresh checkpoint loads prevent policy inheritance, and why SQLite transactions plus leases are used instead of memory-only locking.

- [ ] **Step 3: Document installation and all CLI examples**

README must use `mise install`, `mise exec -- pnpm install`, config creation, a trusted public test project, clean/incremental prepare, resolve/run, native SDK consumption, JSON, GC, doctor, SOPS `exec-env`, and the real contract opt-in. AGENTS.md must describe build/test commands, security invariants, migrations and documentation synchronization.

- [ ] **Step 4: Check documentation consistency**

Run: `pnpm build && node dist/cli/main.js --help`
Expected: every documented P1/P2 command exists; unverified provider claims are labeled.

### Task 11: Full verification and honest goal disposition

**Files:** Modify only files required by failures discovered in this task; update `docs/capability-validation.md` with actual results.

- [ ] **Step 1: Run standard local gates**

Run: `mise exec -- pnpm build && mise exec -- pnpm typecheck && mise exec -- pnpm test && mise exec -- pnpm test:integration`
Expected: all exit 0. Fix only failures within P1/P2 scope and rerun the affected gate.

- [ ] **Step 2: Exercise real CLI behavior without a provider**

Run project add/list/inspect/rm against a temporary TOML file, stable JSON against a fake-backend integration fixture, invalid config, missing secret, unsupported run lifetime, and GC dry-run. Expected: real process calls produce documented output and exit codes, not merely import checks.

- [ ] **Step 3: Attempt the real provider gate**

Run: `YZC_RUN_GONDOLIN_CONTRACT=1 mise exec -- pnpm test:contract`
Expected on the current host: FAIL/BLOCKED with missing `/dev/kvm` for krun. Do not switch silently to QEMU, install a different hypervisor, or claim success. If a usable remote Gondolin is explicitly configured, run the same full contract there instead.

- [ ] **Step 4: Check generated files and final disposition**

Run: `git status --short` only if this is a Git repository; otherwise list project files and remove only test-generated artifacts not needed by the deliverable. Keep `node_modules`, `dist`, coverage and temporary databases ignored. Because real P0/P1/P2 provider acceptance cannot pass on this host, mark the goal blocked after all unaffected tasks pass, listing exact missing prerequisites and remaining real tests; do not mark complete.
