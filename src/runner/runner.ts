import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Backend } from "../backends/types.js";
import { phaseNetworkProfile, type Config } from "../config/schema.js";
import type { AppDatabase } from "../db/database.js";
import { createLease, releaseLease } from "../db/leases.js";
import { executions as jobs } from "../db/schema.js";
import { acquireSnapshotRestore, getSnapshot } from "../db/snapshots.js";
import { reusableHead } from "../snapshots/source.js";

const id = z.number().int().positive();
export const policySchema = z.strictObject({
  instance: z.url().refine(value => new URL(value).origin === value && value.startsWith("https://")),
  namespace: z.string().regex(/^[\w-]+$/),
  runnerVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  projects: z.record(z.string().regex(/^[1-9]\d*$/), z.string().min(1)),
  historyDays: id.default(7),
});
type Policy = z.output<typeof policySchema>;
// Go serializes nested zero-value executor options even without an image.
function emptyImage(value: unknown): boolean {
  if (value == null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "object" && Object.values(value).every(emptyImage);
}

const responseSchema = z.object({
  id, job_info: z.object({ project_id: id }),
  git_info: z.object({ sha: z.string().regex(/^(?:[a-f\d]{40}|[a-f\d]{64})$/i), repo_url: z.url() }),
  runner_info: z.object({ timeout: id }),
  image: z.unknown().refine(emptyImage).optional(),
  services: z.array(z.never()).length(0).nullish(),
});

export function authorize(input: unknown, config: Config, policy: Policy, profile = "ci-jvm") {
  const { id: jobId, job_info, git_info, runner_info } = responseSchema.parse(input);
  const projectId = job_info.project_id;
  const project = policy.projects[projectId];
  const spec = project && config.projects[project];
  const repo = new URL(git_info.repo_url);
  const ttl = (runner_info.timeout + 120) * 1000;
  if (!project || !spec || !spec.enabled || spec.workspace !== "/builds/workspace"
    || profile !== "ci-jvm" || repo.origin !== policy.instance || repo.search || repo.hash
    || (repo.origin + repo.pathname).replace(/\.git$/, "") !== spec.repository.replace(/\.git$/, "")
    || !config.backend || ttl > config.backend.timeoutMs || ttl > 86_400_000) throw Error("policy");
  return { jobId, projectId, project, sha: git_info.sha, ttl };
}

type Job = ReturnType<typeof authorize>;
type Row = typeof jobs.$inferSelect;

const probe = `set -euo pipefail
test "$(id -un)" = user
test "$HOME" = /home/user
for tool in git bash mise docker gitlab-runner curl; do command -v "$tool"; done
gitlab-runner --version | grep -E '^Version:' | awk '{print $2}' | grep -Fx "$1"
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) exit 1 ;;
esac
gitlab-runner --version | grep -F "linux/$arch"
docker info >/dev/null
curl --silent --show-error --max-time 10 -o /dev/null "$2"
mkdir -p /builds /cache/gitlab
for dir in /builds /cache/gitlab /builds/workspace; do
  test "$(realpath "$dir")" = "$dir"
  test -w "$dir"
done
cd /builds/workspace
test -d .git && test ! -L .git || exit 1
test "$(git remote)" = origin
test "$(git config --get-all remote.origin.url)" = "$3"
if git config --get-regexp '^(credential\\.|http\\..*extraheader|core\\.hookspath|url\\.|remote\\..*pushurl)'; then exit 1; fi
if test -d .git/hooks; then
  hooks=$(find .git/hooks ! -type d ! -name '*.sample' -print -quit)
  test -z "$hooks"
fi
status=$(git status --porcelain)
test -z "$status"`;

export class Runner {
  private scope: string;
  constructor(private db: AppDatabase, private config: Config, private policy: Policy,
    private backend: (ttl: number) => Backend, private signal = new AbortController().signal) {
    const { region, teamId } = config.backend!;
    this.scope = JSON.stringify([policy.namespace, policy.instance, "aliyun", region, teamId]);
  }

  private match(key: string) {
    return and(eq(jobs.scope, this.scope), eq(jobs.key, key));
  }

  lookup(key: string, expected?: Job) {
    const row = this.db.select().from(jobs).where(this.match(key)).get();
    if (!row || (expected && (row.jobId !== expected.jobId || row.projectId !== expected.projectId
      || row.sha !== expected.sha || row.project !== expected.project))) throw Error("identity");
    return row;
  }

  configure(job: Job) {
    return this.db.$client.transaction(() => {
      const old = this.db.select().from(jobs).where(and(eq(jobs.scope, this.scope), eq(jobs.jobId, job.jobId))).get();
      if (old) return this.lookup(old.key, job).key;
      const now = Date.now();
      const snapshot = reusableHead(this.db, job.project, "aliyun", now);
      if (!snapshot) throw Error("no_snapshot");
      const key = randomUUID();
      const { ttl, ...identity } = job;
      this.db.insert(jobs).values({ ...identity, key, scope: this.scope, snapshotId: snapshot.id,
        created: now, updated: now, deadline: now + ttl, state: "configured" }).run();
      return key;
    }).immediate();
  }

  private transition(row: Row, state: Row["state"], sandboxId = row.sandboxId) {
    const next = this.db.update(jobs).set({ state, sandboxId, updated: Math.max(Date.now(), row.updated + 1),
      attempts: row.attempts + Number(state === "cleaning") })
      .where(and(this.match(row.key), eq(jobs.state, row.state), eq(jobs.updated, row.updated))).returning().get();
    if (!next) throw Error("conflict");
    return next;
  }

  private attach(row: Row) {
    this.signal.throwIfAborted();
    const ttl = row.deadline - Date.now();
    if (ttl <= 0 || ttl > this.config.backend!.timeoutMs) throw Error("deadline");
    return this.backend(ttl);
  }

  async prepare(key: string, metrics: Record<string, unknown> = {}) {
    let row = this.lookup(key);
    if (row.deadline <= Date.now()) throw Error("deadline");
    if (row.state === "ready") return;
    if (row.state !== "configured") throw Error("busy");
    const snapshot = getSnapshot(this.db, row.snapshotId);
    if (!snapshot || snapshot.projectId !== row.project || snapshot.backendId !== "aliyun") throw Error("snapshot");
    const { authorization: _, ...hosts } = phaseNetworkProfile(this.config, row.project, "runtime");
    const lease = createLease("restore", snapshot.id, randomUUID());
    for (let attempt = 0; !acquireSnapshotRestore(this.db, lease); attempt++) {
      if (attempt >= 80 || snapshot.status !== "ready" || (snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= Date.now()))
        throw Error("restore_unavailable");
      await delay(250, undefined, { signal: this.signal });
    }
    let held = true;
    try {
      const backend = this.attach(row);
      row = this.transition(row, "provisioning");
      const started = Date.now();
      const ref = await backend.restore({ ref: snapshot.providerSnapshotRef }, {
        network: { ...hosts, headers: {} }, sessionLabel: key, signal: this.signal,
      });
      try {
        row = this.transition(row, "provisioning", ref.id);
      } catch (error) {
        await backend.destroy(ref);
        throw error;
      }
      metrics.restore_ms = Date.now() - started;
      metrics.sandbox_id = ref.id;
      releaseLease(this.db, lease);
      held = false;
      const probeStart = Date.now();
      const result = await backend.exec(ref, {
        user: "user", argv: ["bash", "-c", probe, "probe", this.policy.runnerVersion, this.policy.instance,
          this.config.projects[row.project]!.repository], signal: this.signal,
      });
      metrics.readiness_ms = Date.now() - probeStart;
      if (result.exitCode !== 0) throw Error("readiness");
      this.transition(row, "ready");
    } catch (error) {
      if (row.state === "provisioning") await this.cleanup(key);
      throw error;
    } finally {
      if (held) releaseLease(this.db, lease);
    }
  }

  async run(key: string, stdin: NodeJS.ReadableStream, stage: string) {
    const row = this.lookup(key);
    if (row.state !== "ready" || !row.sandboxId) throw Error("not_ready");
    const backend = this.attach(row);
    const running = this.transition(row, "running");
    const ref = await backend.connect({ id: row.sandboxId });
    if (ref.id !== row.sandboxId) throw Error("unexpected_sandbox");
    this.signal.throwIfAborted();
    const result = await backend.exec(ref, {
      user: "user", argv: ["bash", "--noprofile", "--norc", "-s"], cwd: "/home/user", label: stage,
      stdin, stdout: process.stdout, stderr: process.stderr, signal: this.signal,
    });
    this.signal.throwIfAborted();
    const code = z.number().int().min(0).max(255).parse(result.exitCode);
    this.transition(running, "ready");
    return code;
  }

  async cleanup(key: string) {
    const row = this.lookup(key);
    if (row.state === "destroyed") return;
    if (row.state === "cleaning" && row.updated > Date.now() - 120000) throw Error("busy");
    const claim = this.transition(row, "cleaning");
    if (row.sandboxId) {
      for (let i = 0; i < 2; i++) {
        try {
          await this.backend(this.config.backend!.timeoutMs).destroy({ id: row.sandboxId });
          break;
        } catch {
          if (i === 1) {
            this.transition(claim, "cleanup_pending");
            throw Error("cleanup_pending");
          }
          await delay(250);
        }
      }
    }
    this.transition(claim, "destroyed");
  }

  async gc(dry: boolean) {
    const now = Date.now();
    const scope = eq(jobs.scope, this.scope);
    const rows = this.db.select().from(jobs).where(and(scope, or(
      eq(jobs.state, "cleanup_pending"),
      and(eq(jobs.state, "cleaning"), lt(jobs.updated, now - 120000)),
      and(sql`${jobs.state} not in ('cleaning','destroyed')`, lte(jobs.deadline, now)),
    ))).all();
    if (!dry) {
      let failed = false;
      for (const row of rows) {
        try { await this.cleanup(row.key); } catch { failed = true; }
      }
      this.db.delete(jobs).where(and(scope, eq(jobs.state, "destroyed"),
        lt(jobs.updated, now - this.policy.historyDays * 86400000))).run();
      if (failed) throw Error("gc_failed");
    }
    return rows.map(row => row.key);
  }
}
