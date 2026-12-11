import type { Backend } from "../backends/types.js";
import { authorizationSecretReference, type Config } from "../config/schema.js";
import type { AppDatabase } from "../db/database.js";
import { listAllSnapshots } from "../db/snapshots.js";
import { resolveSecret, safeErrorMessage, type SecretEnvironment } from "../network/secrets.js";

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
      const required = [
        capabilities.nativeSnapshot,
        capabilities.snapshotDeletion,
        ...(authenticated ? [capabilities.nativeHttpEgressHeaderReplacement] : []),
      ];
      const ready = required.every(Boolean);
      checks.push({
        name: "backend.capabilities",
        status: ready ? "pass" : "fail",
        message: ready
          ? `e2b/${spec.region} declares the required snapshot operations${authenticated ? " and credential injection" : ""}`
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
    if (spec.aliyunAccessKeyId.startsWith("env:")) checkSecret("backend.aliyunAccessKeyId", spec.aliyunAccessKeyId);
    // Template management needs the RAM pair: cold prepare builds a declared template, and an existing ID does not.
    const templates = typeof spec.template === "object" ? "fail" as const : "warn" as const;
    checkSecret("backend.aliyunAccessKeySecret", spec.aliyunAccessKeySecret, templates);
    if (spec.imageRegistry?.auth) checkSecret("backend.imageRegistry.password", spec.imageRegistry.auth.password);
  }

  for (const [id, authorization] of Object.entries(options.config.authorizations)) {
    checkSecret(`authorization.${id}`, authorizationSecretReference(authorization));
  }

  const now = Date.now();
  const expired = listAllSnapshots(options.db).filter((snapshot) => snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= now);
  checks.push({
    name: "snapshots.expiration",
    status: expired.length > 0 ? "warn" : "pass",
    message: expired.length > 0 ? `${expired.length} snapshot(s) are expired` : "No expired snapshots",
  });
  return checks;
}
