import { describe, expect, it, vi } from "vitest";
import { BuilderClient } from "../../src/server/client.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const options = {
  url: "https://builder.example.com",
  tokenReference: "env:YZC_SERVER_TOKEN",
  env: { YZC_SERVER_TOKEN: "t" },
};

describe("BuilderClient", () => {
  it("sends the bearer token and returns delivered sandboxes", async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("https://builder.example.com/projects/app/sandboxes");
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer t");
      expect(JSON.parse(String(init?.body))).toEqual({ branch: "main" });
      return jsonResponse(200, { jobId: "j1", sandboxId: "vm-9", project: "app", workspace: "/w", branch: "main", commit: "c", snapshotRef: "s" });
    }) as unknown as typeof fetch;
    const client = new BuilderClient({ ...options, fetchFn });
    const result = await client.deliver("app", { branch: "main" });
    expect(result.sandboxId).toBe("vm-9");
  });

  it("maps the no-head conflict to an actionable error", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(409, { error: "No ready snapshot for app on aliyun", fix: "Wait for the builder." })) as unknown as typeof fetch;
    const client = new BuilderClient({ ...options, fetchFn });
    await expect(client.deliver("app")).rejects.toThrow(/No ready snapshot/);
  });

  it("checks branch selection before contacting the builder", async () => {
    const fetchFn = vi.fn();
    const client = new BuilderClient({ ...options, fetchFn });
    await expect(client.deliver("app", { prepared: true, branch: "main" })).rejects.toThrow(/cannot change branches/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("maps auth failures and unknown projects", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResponse(401, { error: "Missing or invalid bearer token" }))
      .mockResolvedValueOnce(jsonResponse(404, { error: "Unknown project: nope" })) as unknown as typeof fetch;
    const client = new BuilderClient({ ...options, fetchFn });
    await expect(client.deliver("app")).rejects.toThrow(/rejected the bearer token/);
    await expect(client.info("nope")).resolves.toBeNull();
  });

  it("reports an unreachable builder as a provider error", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    const client = new BuilderClient({ ...options, fetchFn });
    await expect(client.deliver("app")).rejects.toThrow(/unreachable at https:\/\/builder.example.com/);
  });

  it("rejects an empty resolved token before any request", async () => {
    expect(() => new BuilderClient({ ...options, env: {} })).toThrow(/YZC_SERVER_TOKEN/);
  });

  it("healthz reports reachability without throwing", async () => {
    const ok = vi.fn(async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch;
    const down = vi.fn(async () => { throw new Error("no"); }) as unknown as typeof fetch;
    expect(await new BuilderClient({ ...options, fetchFn: ok }).healthz()).toBe(true);
    expect(await new BuilderClient({ ...options, fetchFn: down }).healthz()).toBe(false);
  });
});

it("rejects invalid or mismatched successful builder responses", async () => {
  const fetchFn = vi.fn()
    .mockResolvedValueOnce(jsonResponse(200, { sandboxId: "other", project: "other", workspace: "/w", jobId: "j", branch: "main", commit: "c", snapshotRef: "s" }))
    .mockResolvedValueOnce(jsonResponse(200, null)) as typeof fetch;
  const client = new BuilderClient({ ...options, fetchFn });
  await expect(client.deliver("app")).rejects.toThrow(/invalid/i);
  await expect(client.info("app")).rejects.toThrow(/invalid/i);
});
