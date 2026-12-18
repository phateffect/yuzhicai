import { YuzhicaiError, ProviderError } from "../core/errors.js";
import { resolveSecret, type SecretEnvironment } from "../network/secrets.js";
import { deliverySchema, projectInfoSchema, type DeliveryResult, type DeliverySelection, type ProjectInfo } from "./protocol.js";

export interface BuilderClientOptions {
  /** The builder's base URL: `[server].url` from a member configuration. */
  url: string;
  /** `[server].token`, an `env:` reference resolved against `env`. */
  tokenReference: string;
  env?: SecretEnvironment;
  /** Test seam; defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Whole-request budget; deliveries can take minutes when the builder builds. Default: 30 min. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

function messageFrom(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const text = (body as { error?: unknown }).error;
    if (typeof text === "string" && text) return text;
  }
  return fallback;
}

/** HTTP client for a team-mode member talking to the builder server. */
export class BuilderClient {
  readonly #url: string;
  readonly #token: string;
  readonly #fetchFn: typeof fetch;
  readonly #timeoutMs: number;
  readonly #signal: AbortSignal | undefined;

  constructor(options: BuilderClientOptions) {
    this.#url = options.url.replace(/\/+$/, "");
    this.#token = resolveSecret(options.tokenReference, options.env).trim();
    if (!this.#token) {
      throw new YuzhicaiError(
        `The [server] token resolved to an empty value: ${options.tokenReference}`,
        2,
        "Set the environment variable the token references.",
      );
    }
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 30 * 60_000;
    this.#signal = options.signal;
  }

  async healthz(): Promise<boolean> {
    try {
      const response = await this.#request("GET", "/healthz");
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Project head metadata; null when the builder does not know the project. */
  async info(name: string): Promise<ProjectInfo | null> {
    const response = await this.#request("GET", `/projects/${encodeURIComponent(name)}`);
    if (response.status === 404) return null;
    const body = await this.#json(response);
    if (!response.ok) throw this.#error(response.status, messageFrom(body, `Project request failed: ${response.status}`));
    const parsed = projectInfoSchema.safeParse(body);
    if (!parsed.success || parsed.data.name !== name) throw new ProviderError("Invalid builder ProjectInfo response");
    return parsed.data;
  }

  async deliver(name: string, options: DeliverySelection = {}): Promise<DeliveryResult> {
    const response = await this.#request("POST", `/projects/${encodeURIComponent(name)}/sandboxes`, {
      ...(options.prepared ? { prepared: true } : {}),
      ...(options.branch !== undefined ? { branch: options.branch } : {}),
      ...(options.newBranch !== undefined ? { newBranch: options.newBranch } : {}),
    });
    const body = await this.#json(response);
    if (response.status === 409) {
      const fix = body && typeof body === "object" && "fix" in body && typeof body.fix === "string"
        ? body.fix : "Wait for the builder's scheduled build.";
      throw new YuzhicaiError(messageFrom(body, "No ready snapshot"), 4, fix);
    }
    if (!response.ok) throw this.#error(response.status, messageFrom(body, `Delivery failed: ${response.status}`));
    const parsed = deliverySchema.safeParse(body);
    if (!parsed.success || parsed.data.project !== name) throw new ProviderError("Invalid builder DeliveryResult response");
    return parsed.data;
  }

  #error(status: number, message: string): YuzhicaiError {
    if (status === 401) {
      return new YuzhicaiError("The builder rejected the bearer token", 2, "Check [server] token and the environment variable it references.");
    }
    if (status === 404) return new YuzhicaiError(message, 2, "Check the project name against the builder configuration.");
    if (status === 400 || status === 413) return new YuzhicaiError(message, 2);
    return new ProviderError(message, "Inspect the builder server logs for the failing job.");
  }

  async #request(method: string, path: string, body?: unknown): Promise<Response> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.#fetchFn(`${this.#url}${path}`, {
        method, redirect: "error",
        headers: {
          authorization: `Bearer ${this.#token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal,
      });
    } catch (error) {
      throw new ProviderError(
        `Builder server unreachable at ${this.#url}${this.#url.endsWith("/") ? "" : "/"}: ${error instanceof Error ? error.message : String(error)}`,
        "Check [server] url and connectivity to the builder.",
      );
    }
    return response;
  }

  async #json(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { error: text.slice(0, 500) };
    }
  }
}
