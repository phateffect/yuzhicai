import { authorizationHeaderName, type Authorization, type NetworkProfile } from "../config/schema.js";
import { resolveSecret, type SecretEnvironment } from "./secrets.js";

export type ResolvedNetworkProfile = Omit<NetworkProfile, "authorization"> & {
  secretValues?: string[];
};

export function resolveNetworkProfile(profile: NetworkProfile, env?: SecretEnvironment): ResolvedNetworkProfile {
  const { authorization, ...policy } = profile;
  const headers = Object.fromEntries(Object.entries(profile.headers).map(([host, headers]) => [
    host,
    Object.fromEntries(Object.entries(headers).map(([header, reference]) => [header, resolveSecret(reference, env)])),
  ]));
  const secretValues: string[] = [];

  for (const entry of authorization ?? []) {
    const secret = resolveSecret(authorizationSecretReference(entry), env);
    let value = secret;
    if (entry.type !== "header") {
      const username = entry.type === "basic_auth" ? entry.args[0] : gitTokenUsernames[entry.type];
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

export function authorizationSecretReference(authorization: Authorization): string {
  return authorization.type === "basic_auth" || authorization.type === "header" ? authorization.args[1] : authorization.args[0];
}

export function networkSecretReferences(profile: NetworkProfile): Array<{ host: string; header: string; reference: string }> {
  const headers = Object.entries(profile.headers).flatMap(([host, entries]) =>
    Object.entries(entries).map(([header, reference]) => ({ host, header, reference })));
  for (const entry of profile.authorization ?? []) {
    headers.push({ host: entry.host, header: authorizationHeaderName(entry), reference: authorizationSecretReference(entry) });
  }
  return headers;
}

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
