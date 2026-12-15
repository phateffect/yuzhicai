import { parseIntervalMs } from "../config/schema.js";

export interface BuildSchedulerOptions {
  /** Project declarations; only `enabled` projects are built. */
  projects: Record<string, { enabled?: boolean | undefined; schedule?: string | undefined }>;
  build(name: string): Promise<unknown>;
  /** Applied when a project declares no `schedule`. Default: 24h. */
  defaultIntervalMs?: number;
  /** How often `tick` runs when started with a timer. Default: 60s. */
  tickMs?: number;
  now?: () => number;
  /** Build times the scheduler resumes from, in epoch milliseconds (usually the stored head times). */
  lastRun?: Record<string, number>;
  onError?: (name: string, error: unknown) => void;
}

/**
 * Builds every enabled project once per its interval. One in-flight build per project;
 * ticks never overlap a running build and failures never stop the loop.
 */
export class BuildScheduler {
  readonly #projects: BuildSchedulerOptions["projects"];
  readonly #build: BuildSchedulerOptions["build"];
  readonly #defaultIntervalMs: number;
  readonly #now: () => number;
  readonly #onError?: BuildSchedulerOptions["onError"];
  #lastRun: Record<string, number>;
  #inFlight = new Map<string, Promise<unknown>>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  constructor(private readonly options: BuildSchedulerOptions) {
    this.#projects = options.projects;
    this.#build = options.build;
    this.#defaultIntervalMs = options.defaultIntervalMs ?? 24 * 60 * 60_000;
    this.#now = options.now ?? (() => Date.now());
    this.#lastRun = { ...options.lastRun };
    this.#onError = options.onError;
  }

  /** Names of the builds currently running. */
  get running(): string[] {
    return [...this.#inFlight.keys()];
  }

  /** Start builds for every enabled project whose interval has elapsed. Returns the names started. */
  async tick(): Promise<string[]> {
    const now = this.#now();
    const started: string[] = [];
    for (const [name, project] of Object.entries(this.#projects)) {
      if (this.#stopped || project.enabled === false || this.#inFlight.has(name)) continue;
      const interval = project.schedule ? parseIntervalMs(project.schedule) : this.#defaultIntervalMs;
      const last = this.#lastRun[name];
      if (last !== undefined && now - last < interval) continue;
      this.#lastRun[name] = now;
      const running = Promise.resolve()
        .then(() => this.#build(name))
        .catch((error: unknown) => {
          // A failed build keeps its old head; the next interval retries.
          this.#onError?.(name, error);
        })
        .finally(() => { this.#inFlight.delete(name); });
      this.#inFlight.set(name, running);
      started.push(name);
    }
    return started;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => { void this.tick(); }, this.options.tickMs ?? 60_000);
    this.#timer.unref?.();
  }

  /** Stop the timer and wait for in-flight builds. Further ticks start nothing. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await Promise.allSettled([...this.#inFlight.values()]);
  }
}
