import { describe, expect, it } from "vitest";
import { BuildScheduler } from "../../src/server/scheduler.js";

function manualClock(start = 0) {
  let time = start;
  return { now: () => time, advance: (ms: number) => { time += ms; } };
}

describe("BuildScheduler", () => {
  it("starts due builds once per interval and skips disabled projects", async () => {
    const clock = manualClock();
    const built: string[] = [];
    const scheduler = new BuildScheduler({
      projects: { a: { enabled: true, schedule: "1h" }, b: { enabled: false } },
      build: async (name) => { built.push(name); },
      now: clock.now,
    });
    await expect(scheduler.tick()).resolves.toEqual(["a"]);
    await expect(scheduler.tick()).resolves.toEqual([]);
    clock.advance(59 * 60_000);
    await expect(scheduler.tick()).resolves.toEqual([]);
    clock.advance(60_000);
    await expect(scheduler.tick()).resolves.toEqual(["a"]);
    expect(built).toEqual(["a", "a"]);
  });

  it("uses the default interval for projects without a schedule", async () => {
    const clock = manualClock();
    const built: string[] = [];
    const scheduler = new BuildScheduler({
      projects: { a: {} },
      build: async (name) => { built.push(name); },
      defaultIntervalMs: 2 * 60 * 60_000,
      now: clock.now,
    });
    await expect(scheduler.tick()).resolves.toEqual(["a"]);
    clock.advance(60 * 60_000);
    await expect(scheduler.tick()).resolves.toEqual([]);
    clock.advance(60 * 60_000);
    await expect(scheduler.tick()).resolves.toEqual(["a"]);
  });

  it("does not start a second build while one is in flight", async () => {
    const clock = manualClock();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const scheduler = new BuildScheduler({
      projects: { a: { schedule: "1h" } },
      build: () => gate,
      now: clock.now,
    });
    await expect(scheduler.tick()).resolves.toEqual(["a"]);
    expect(scheduler.running).toEqual(["a"]);
    clock.advance(2 * 60 * 60_000);
    await expect(scheduler.tick()).resolves.toEqual([]);
    release();
    await scheduler.stop();
    expect(scheduler.running).toEqual([]);
  });

  it("keeps other builds running when one fails and reports the error", async () => {
    const clock = manualClock();
    const failures: Array<{ name: string; error: unknown }> = [];
    const scheduler = new BuildScheduler({
      projects: { a: { schedule: "1h" }, b: { schedule: "1h" } },
      build: async (name) => { if (name === "a") throw new Error("build failed"); },
      now: clock.now,
      onError: (name, error) => { failures.push({ name, error }); },
    });
    await expect(scheduler.tick()).resolves.toEqual(["a", "b"]);
    await scheduler.stop();
    expect(failures).toEqual([{ name: "a", error: expect.any(Error) }]);
  });

  it("resumes from initial last-run timestamps instead of rebuilding at once", async () => {
    const clock = manualClock(59 * 60_000);
    const built: string[] = [];
    const scheduler = new BuildScheduler({
      projects: { a: { schedule: "1h" } },
      build: async (name) => { built.push(name); },
      lastRun: { a: 0 },
      now: clock.now,
    });
    await expect(scheduler.tick()).resolves.toEqual([]);
    clock.advance(60_000 + 1);
    await expect(scheduler.tick()).resolves.toEqual(["a"]);
    expect(built).toEqual(["a"]);
  });

  it("stop waits for in-flight builds and prevents further starts", async () => {
    const clock = manualClock();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const scheduler = new BuildScheduler({
      projects: { a: { schedule: "1h" } },
      build: () => gate,
      now: clock.now,
    });
    await scheduler.tick();
    const stopping = scheduler.stop();
    await expect(scheduler.tick()).resolves.toEqual([]);
    release();
    await stopping;
    expect(scheduler.running).toEqual([]);
  });
});
