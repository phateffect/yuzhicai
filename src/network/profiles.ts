import type { NetworkProfile } from "../config/schema.js";
import { resolveSecret, type SecretEnvironment } from "./secrets.js";

export function resolveNetworkProfile(profile: NetworkProfile, env?: SecretEnvironment): NetworkProfile {
  const headers = Object.fromEntries(Object.entries(profile.headers).map(([host, headers]) => [
    host,
    Object.fromEntries(Object.entries(headers).map(([header, reference]) => [header, resolveSecret(reference, env)])),
  ]));
  return { ...profile, headers };
}

export function networkSecretValues(profile: NetworkProfile): string[] {
  return Object.values(profile.headers).flatMap((headers) => Object.values(headers));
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
