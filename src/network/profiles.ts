import {
  authorizationHeaderName,
  authorizationSecretReference,
  type EffectiveNetworkProfile,
  type NetworkProfile,
} from "../config/schema.js";
import { resolveSecret, type SecretEnvironment } from "./secrets.js";

/** Host rules with every credential resolved on the host. Real values must stay in the control plane and egress proxy. */
export type ResolvedNetworkProfile = Omit<EffectiveNetworkProfile, "authorization"> & {
  headers: Record<string, Record<string, string>>;
  secretValues?: string[];
};

export function resolveNetworkProfile(profile: EffectiveNetworkProfile, env?: SecretEnvironment): ResolvedNetworkProfile {
  const { authorization, ...policy } = profile;
  const headers: Record<string, Record<string, string>> = {};
  const secretValues: string[] = [];

  for (const entry of authorization ?? []) {
    const secret = resolveSecret(authorizationSecretReference(entry), env);
    let value = secret;
    if (entry.type !== "header") {
      const username = entry.type === "basic_auth" ? entry.args.userName : gitTokenUsernames[entry.type];
      const encoded = Buffer.from(`${username}:${secret}`).toString("base64");
      secretValues.push(secret, encoded);
      value = `Basic ${encoded}`;
    }
    headers[entry.host] = { ...headers[entry.host], [authorizationHeaderName(entry)]: value };
  }
  return { ...policy, headers, ...(secretValues.length ? { secretValues } : {}) };
}

export function networkSecretValues(profile: ResolvedNetworkProfile): string[] {
  return [...(profile.secretValues ?? []), ...Object.values(profile.headers).flatMap((headers) => Object.values(headers))];
}

const gitTokenUsernames = { gitlab: "oauth2", github: "x-access-token" };

export function requestHost(request: Request): string {
  return new URL(request.url).hostname.toLowerCase();
}

function pathMatches(rule: string, pathname: string): boolean {
  if (rule.endsWith("/")) return pathname.startsWith(rule);
  return pathname === rule || pathname.startsWith(`${rule}/`);
}

export function isPathAllowed(profile: NetworkProfile, host: string, pathname: string): boolean {
  const rule = profile.paths[host];
  if (!rule) return true;
  if (rule.deny.some((path) => pathMatches(path, pathname))) return false;
  return rule.allow.length === 0 || rule.allow.some((path) => pathMatches(path, pathname));
}

export function isDestinationAllowed(profile: NetworkProfile, request: Request): boolean {
  const host = requestHost(request);
  if (profile.denied.includes(host)) return false;
  if (profile.allowed && !profile.allowed.includes(host)) return false;
  return isPathAllowed(profile, host, new URL(request.url).pathname);
}
