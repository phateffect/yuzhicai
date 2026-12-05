import { randomBytes } from "node:crypto";
import {
  createHttpHooks,
  HttpRequestBlockedError,
  type CreateHttpHooksOptions,
  type HttpHooks,
  type SecretDefinition,
} from "@earendil-works/gondolin";
import type { NetworkProfile } from "../../config/schema.js";
import { isDestinationAllowed, isPathAllowed, requestHost } from "../../network/profiles.js";
import { resolveSecret, type SecretEnvironment } from "../../network/secrets.js";

export interface CompiledNetworkProfile {
  httpHooks: HttpHooks;
  env: Record<string, string>;
  placeholders: string[];
  secretValues: string[];
  egressAllowlist: string[] | null;
  injectHeaders(request: Request): void;
}

export function compileNetworkProfile(
  profile: NetworkProfile,
  env: SecretEnvironment = process.env,
): CompiledNetworkProfile {
  const secrets: Record<string, SecretDefinition> = {};
  const placeholders = new Map<string, string>();
  const secretValues: string[] = [];
  let index = 0;

  for (const [host, headers] of Object.entries(profile.headers)) {
    for (const [header, reference] of Object.entries(headers)) {
      const name = `YZC_HEADER_${index++}`;
      const placeholder = `YZC_${randomBytes(24).toString("base64url")}`;
      const value = resolveSecret(reference, env);
      secrets[name] = { hosts: [host], value, placeholder };
      placeholders.set(`${host}\0${header}`, placeholder);
      secretValues.push(value);
    }
  }

  const injectHeaders = (request: Request): void => {
    const host = requestHost(request);
    if (profile.denied.includes(host)) throw new HttpRequestBlockedError("Network host denied");
    if (!isPathAllowed(profile, host, new URL(request.url).pathname)) {
      throw new HttpRequestBlockedError("Network path denied");
    }
    for (const header of Object.keys(profile.headers[host] ?? {})) {
      const placeholder = placeholders.get(`${host}\0${header}`);
      if (placeholder) request.headers.set(header, placeholder);
    }
  };
  const options: CreateHttpHooksOptions = {
    secrets,
    secretPlaceholderMode: "unique",
    onRequest: injectHeaders,
    isRequestAllowed: (request) => isDestinationAllowed(profile, request),
  };
  if (profile.allowed) options.allowedHosts = [...profile.allowed];
  if (profile.allowedInternal) options.allowedInternalHosts = [...profile.allowedInternal];
  const compiled = createHttpHooks(options);
  return {
    httpHooks: compiled.httpHooks,
    env: compiled.env,
    placeholders: [...placeholders.values()],
    secretValues,
    egressAllowlist: profile.allowed ? [...profile.allowed] : null,
    injectHeaders,
  };
}
