import { afterEach, describe, expect, it, vi } from "vitest";
import { NoHeadError, UnknownProjectError, type DeliveryResult, type ProjectInfo } from "../../src/server/delivery.js";
import { startBuilderHttp } from "../../src/server/http.js";

const token = "secret-token";
const instances: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

async function start(deps: Partial<Parameters<typeof startBuilderHttp>[0]> = {}) {
  const instance = await startBuilderHttp({
    token,
    listen: "127.0.0.1:0",
    inspect: (name: string): ProjectInfo | null => (name === "app" ? {
      name: "app", enabled: true, branch: "main", workspace: "/workspace/app", schedule: null,
      head: { snapshotId: "s1", snapshotRef: "snap-1", commit: "a82f9c1", branch: "main", builtAt: "2026-12-12T00:00:00Z", expiresAt: null, preparedBy: "builder" },
    } : null),
    deliver: (name: string): Promise<DeliveryResult> => Promise.resolve({
      jobId: "job-1", sandboxId: "vm-9", project: name, workspace: "/workspace/app", branch: "main",
      commit: "a82f9c1", snapshotRef: "snap-1",
    }),
    ...deps,
  });
  instances.push(instance);
  return instance;
}

const auth = { authorization: `Bearer ${token}` };

describe("startBuilderHttp", () => {
  it("answers health checks without authentication", async () => {
    const instance = await start();
    const response = await fetch(`http://127.0.0.1:${instance.port}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("requires the bearer token on project routes", async () => {
    const instance = await start();
    const base = `http://127.0.0.1:${instance.port}`;
    expect((await fetch(`${base}/projects/app`)).status).toBe(401);
    expect((await fetch(`${base}/projects/app`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/projects/app`, { headers: auth })).status).toBe(200);
  });

  it("serves project info and 404s unknown projects", async () => {
    const instance = await start();
    const base = `http://127.0.0.1:${instance.port}`;
    const info = await (await fetch(`${base}/projects/app`, { headers: auth })).json();
    expect(info).toMatchObject({ name: "app", head: { commit: "a82f9c1", preparedBy: "builder" } });
    expect((await fetch(`${base}/projects/missing`, { headers: auth })).status).toBe(404);
  });

  it("delivers sandboxes over POST and reports the result", async () => {
    const deliver = vi.fn(async (name: string, options: { branch?: string }) => {
      expect(name).toBe("app");
      expect(options).toEqual({ branch: "main" });
      return {
        jobId: "job-1", sandboxId: "vm-9", project: name, workspace: "/workspace/app",
        branch: "main", commit: "a82f9c1", snapshotRef: "snap-1",
      };
    });
    const instance = await start({ deliver });
    const response = await fetch(`http://127.0.0.1:${instance.port}/projects/app/sandboxes`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ branch: "main" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sandboxId: "vm-9", branch: "main" });
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("maps delivery errors to status codes", async () => {
    const instance = await start({
      deliver: (_name: string, options: { branch?: string }) => {
        if (options.branch === "nohead") throw new NoHeadError("app", "aliyun");
        if (options.branch === "unknown") throw new UnknownProjectError("app");
        if (options.branch === "invalid") throw new (class extends Error {})("surprise");
        return Promise.resolve({
          jobId: "job-1", sandboxId: "vm-9", project: "app", workspace: "/workspace/app",
          branch: "main", commit: "a82f9c1", snapshotRef: "snap-1",
        });
      },
    });
    const base = `http://127.0.0.1:${instance.port}`;
    const post = (branch: string) => fetch(`${base}/projects/app/sandboxes`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ branch }),
    });
    expect((await post("nohead")).status).toBe(409);
    expect((await post("unknown")).status).toBe(404);
    const surprise = await post("invalid");
    expect(surprise.status).toBe(502);
    expect(await surprise.text()).not.toContain("surprise");
  });

  it("rejects malformed bodies with 400 and oversized bodies with 413", async () => {
    const instance = await start();
    const base = `http://127.0.0.1:${instance.port}`;
    const post = (body: string) => fetch(`${base}/projects/app/sandboxes`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body,
    });
    expect((await post("not-json")).status).toBe(400);
    expect((await post(JSON.stringify({ branch: "main", extra: 1 }))).status).toBe(400);
    expect((await post(JSON.stringify({ branch: "a".repeat(70_000) }))).status).toBe(413);
  });

  it("rejects conflicting or invalid branch selections before queuing a delivery", async () => {
    const deliver = vi.fn();
    const instance = await start({ deliver });
    for (const body of [{ prepared: true, branch: "main" }, { newBranch: "a..b" }, { branch: "-option" }]) {
      const response = await fetch(`http://127.0.0.1:${instance.port}/projects/app/sandboxes`, {
        method: "POST", headers: auth, body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect(deliver).not.toHaveBeenCalled();
  });

  it("404s unknown routes and 405s wrong methods", async () => {
    const instance = await start();
    const base = `http://127.0.0.1:${instance.port}`;
    expect((await fetch(`${base}/nope`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/projects/app/sandboxes`, { headers: auth })).status).toBe(405);
  });
});

it("cancels pending delivery when the member disconnects", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const instance = await start({
    deliver: async (_name, _request, signal) => {
      started.resolve(signal);
      throw await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${instance.port}/projects/app/sandboxes`, {
    method: "POST", headers: auth, signal: controller.signal,
  });
  const signal = await started.promise;
  controller.abort();
  await expect(request).rejects.toThrow();
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
});
