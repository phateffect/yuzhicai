import type { DeliverySelection } from "./protocol.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { InvalidRequestError, NoHeadError, UnknownProjectError, type DeliveryResult, type ProjectInfo } from "./delivery.js";

const maxBodyBytes = 64 * 1024;

export interface BuilderHttpOptions {
  /** The resolved bearer token; requests must present it as `Authorization: Bearer <token>`. */
  token: string;
  /** `host:port`; port 0 picks a free port. */
  listen: string;
  inspect(name: string): ProjectInfo | null;
  deliver(name: string, options: DeliverySelection, signal: AbortSignal): Promise<DeliveryResult>;
  signal?: AbortSignal;
}

export interface BuilderHttpInstance {
  port: number;
  close(): Promise<void>;
}

/** The builder's HTTP surface: sandbox delivery and project head metadata, behind one bearer token. */
export async function startBuilderHttp(options: BuilderHttpOptions): Promise<BuilderHttpInstance> {
  const [host, portText] = options.listen.split(":");
  if (!options.token.trim()) throw new Error("A builder token is required");
  const tokenDigest = sha256(options.token);

  const pending = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const task = handle(request, response).catch(() => {
      reply(response, 500, { error: "Internal builder error" });
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method ?? "GET";

    if (method === "GET" && path === "/healthz") return reply(response, 200, { ok: true });
    if (!path.startsWith("/projects/") && path !== "/projects") return reply(response, 404, { error: "Not found" });
    if (!authorized(request, tokenDigest)) return reply(response, 401, { error: "Missing or invalid bearer token" });

    const parts = path.split("/").filter(Boolean);
    if (parts[0] !== "projects" || parts.length < 2) return reply(response, 404, { error: "Not found" });
    const name = parts[1]!;

    if (parts.length === 2) {
      if (method !== "GET") return reply(response, 405, { error: "Use GET for project info" });
      const info = options.inspect(name);
      return info ? reply(response, 200, info) : reply(response, 404, { error: `Unknown project: ${name}` });
    }
    if (parts[2] !== "sandboxes" || parts.length !== 3) return reply(response, 404, { error: "Not found" });
    if (method !== "POST") return reply(response, 405, { error: "Use POST to request a sandbox" });

    let body: unknown;
    try {
      body = await readJson(request);
    } catch (error) {
      return reply(response, error instanceof PayloadTooLargeError ? 413 : 400, { error: safeMessage(error) });
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return reply(response, 400, { error: "Expected a JSON object" });
    }
    const entries = Object.entries(body as Record<string, unknown>);
    const unknown = entries.filter(([key]) => key !== "branch" && key !== "newBranch" && key !== "prepared");
    if (unknown.length) return reply(response, 400, { error: `Unknown request fields: ${unknown.map(([key]) => key).join(", ")}` });
    const { branch, newBranch, prepared } = body as Record<string, unknown>;
    if (prepared !== undefined && typeof prepared !== "boolean") return reply(response, 400, { error: "prepared must be a boolean" });
    if (branch !== undefined && typeof branch !== "string") return reply(response, 400, { error: "branch must be a string" });
    if (newBranch !== undefined && typeof newBranch !== "string") return reply(response, 400, { error: "newBranch must be a string" });

    if (response.destroyed) return;
    const disconnected = new AbortController();
    response.once("close", () => { if (!response.writableFinished) disconnected.abort(); });
    const signal = options.signal ? AbortSignal.any([options.signal, disconnected.signal]) : disconnected.signal;
    try {
      const result = await options.deliver(name, {
        ...(prepared ? { prepared } : {}),
        ...(branch !== undefined ? { branch } : {}),
        ...(newBranch !== undefined ? { newBranch } : {}),
      }, signal);
      return reply(response, 200, result);
    } catch (error) {
      if (error instanceof UnknownProjectError) return reply(response, 404, { error: safeMessage(error) });
      if (error instanceof NoHeadError) return reply(response, 409, { error: safeMessage(error), fix: error.fix });
      if (error instanceof InvalidRequestError) return reply(response, 400, { error: safeMessage(error), fix: error.fix });
      return reply(response, 502, { error: "Sandbox delivery failed" });
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(portText), host, resolve);
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : Number(portText);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.allSettled(pending);
  })();
  options.signal?.addEventListener("abort", () => { void close(); }, { once: true });
  return { port: actualPort, close };
}

class PayloadTooLargeError extends Error {}

function readJson(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        // Keep draining so the 413 response reaches the client on this connection.
        if (!settled) {
          settled = true;
          chunks.length = 0;
          reject(new PayloadTooLargeError(`Request body exceeds ${maxBodyBytes} bytes`));
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("Request body is not valid JSON"));
      }
    });
    request.on("error", (error) => { if (!settled) { settled = true; reject(error); } });
  });
}

function authorized(request: IncomingMessage, expectedDigest: Buffer): boolean {
  const header = request.headers.authorization ?? "";
  const presented = /^Bearer (.+)$/.exec(header)?.[1] ?? "";
  return timingSafeEqual(sha256(presented), expectedDigest);
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  if (status === 413) response.setHeader("connection", "close");
  response.end(JSON.stringify(body));
}
