import type { Backend } from "../backends/types.js";
import { snapshotLifetimeMs } from "../backends/e2b/aliyun.js";
import { authorizationSecretReference, parseIntervalMs, serverRole, type Config } from "../config/schema.js";
import type { AppDatabase } from "../db/database.js";
import { listAllSnapshots } from "../db/snapshots.js";
import { resolveSecret, safeErrorMessage, type SecretEnvironment } from "../network/secrets.js";
import { BuilderClient } from "../server/client.js";

export interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
}

export async function runDoctor(options: {
  config: Config;
  db: AppDatabase;
  backend: (id: string) => Backend;
  env?: SecretEnvironment;
}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "runtime.node",
    status: major === 24 ? "pass" : "fail",
    message: `Node.js ${process.versions.node}; Node.js 24 is required`,
  });

  function checkSecret(name: string, reference: string, status: "pass" | "warn" | "fail" = "fail") {
    try {
      resolveSecret(reference, options.env);
      checks.push({ name, status: "pass", message: `${reference} is resolvable` });
    } catch (error) {
      checks.push({ name, status, message: safeErrorMessage(error) });
    }
  }

  const role = serverRole(options.config);
  const member = role === "member";
  const spec = options.config.backend;
  if (!spec) {
    checks.push({ name: "backend", status: "fail", message: "No [backend] is configured in config.toml" });
  } else {
    // Credentials only reach a sandbox through header injection, so it is required once a project selects any.
    const authenticated = Object.values(options.config.projects).some(
      (project) => project.snapshot.authorizations.length > 0 || project.runtime.authorizations.length > 0,
    );
    try {
      const backend = options.backend(spec.provider);
      const capabilities = backend.capabilities();
      const required = member
        ? [capabilities.sandboxReconnection, ...(authenticated ? [capabilities.nativeHttpEgressHeaderReplacement] : [])]
        : [capabilities.nativeSnapshot, capabilities.snapshotDeletion, ...(authenticated ? [capabilities.nativeHttpEgressHeaderReplacement] : [])];
      const ready = required.every(Boolean);
      checks.push({
        name: "backend.capabilities",
        status: ready ? "pass" : "fail",
        message: ready
          ? member
            ? "The backend declares sandbox reconnection for member delivery"
            : `e2b/${spec.region} declares the required snapshot operations${authenticated ? " and credential injection" : ""}`
          : member
            ? "Member mode needs verified sandbox reconnection; it fails closed until the prerequisite contracts pass"
            : "Required backend capability is missing. Credential injection needs an Agent Sandbox endpoint.",
      });
      if (backend.doctor) checks.push(...await backend.doctor());
      if (capabilities.detachedSandbox !== true || capabilities.sandboxLifetimeIndependentOfClient !== true) {
        checks.push({
          name: "backend.detached-sandbox",
          status: "warn",
          message: "Detached run is unavailable; use foreground run",
        });
      }
    } catch (error) {
      checks.push({ name: "backend", status: "fail", message: safeErrorMessage(error) });
    }
    checkSecret("backend.apiKey", spec.apiKey);
    if (!member) {
      // Only the builder manages templates and image registries.
      if (spec.aliyunAccessKeyId.startsWith("env:")) checkSecret("backend.aliyunAccessKeyId", spec.aliyunAccessKeyId);
      const templates = typeof spec.template === "object" ? "fail" as const : "warn" as const;
      checkSecret("backend.aliyunAccessKeySecret", spec.aliyunAccessKeySecret, templates);
      if (spec.imageRegistry?.auth) checkSecret("backend.imageRegistry.password", spec.imageRegistry.auth.password);
    }
  }

  if (role === "member") {
    checkSecret("server.token", options.config.server!.token);
    let reachable = false;
    try {
      reachable = await new BuilderClient({
        url: options.config.server!.url!,
        tokenReference: options.config.server!.token,
        ...(options.env ? { env: options.env } : {}),
        timeoutMs: 10_000,
      }).healthz();
    } catch {
      reachable = false;
    }
    checks.push({
      name: "server.reachable",
      status: reachable ? "pass" : "fail",
      message: reachable
        ? `Builder server responded at ${options.config.server!.url}`
        : `Builder server did not respond at ${options.config.server!.url}`,
    });
  }
  if (role === "builder") {
    const overdue = Object.entries(options.config.projects)
      .filter(([, project]) => project.enabled)
      .filter(([, project]) => (project.schedule ? parseIntervalMs(project.schedule) : 24 * 60 * 60_000) >= snapshotLifetimeMs)
      .map(([name]) => name);
    checks.push({
      name: "builder.schedule",
      status: overdue.length > 0 ? "warn" : "pass",
      message: overdue.length > 0
        ? `Scheduled interval must stay inside the ${Math.round(snapshotLifetimeMs / 60_000)}-minute provider snapshot lifetime; affected: ${overdue.join(", ")}`
        : `Every build interval stays inside the provider snapshot lifetime (${Math.round(snapshotLifetimeMs / 60_000)} minutes)`,
    });
  }

  for (const [id, authorization] of Object.entries(options.config.authorizations)) {
    checkSecret(`authorization.${id}`, authorizationSecretReference(authorization));
  }

  if (!member) {
    const now = Date.now();
    const expired = listAllSnapshots(options.db).filter((snapshot) => snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= now);
    checks.push({
      name: "snapshots.expiration",
      status: expired.length > 0 ? "warn" : "pass",
      message: expired.length > 0 ? `${expired.length} snapshot(s) are expired` : "No expired snapshots",
    });
  }
  return checks;
}
