import type { Backend } from "../backends/types.js";
import type { Config } from "../config/schema.js";
import type { AppDatabase } from "../db/database.js";
import { listAllSnapshots } from "../db/snapshots.js";
import { authorizationSecretReference, networkSecretReferences } from "../network/profiles.js";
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

  for (const [id, spec] of Object.entries(options.config.backends)) {
    try {
      const backend = options.backend(id);
      const capabilities = backend.capabilities();
      const required = [
        capabilities.nativeSnapshot,
        capabilities.snapshotDeletion,
        ...(spec.driver === "gondolin" ? [capabilities.nativeHttpEgressHeaderReplacement, capabilities.hostNetworkPolicy] : []),
      ];
      checks.push({
        name: `backend.${id}.capabilities`,
        status: required.every(Boolean) ? "pass" : "fail",
        message: required.every(Boolean) ? `${spec.driver}/${spec.driver === "gondolin" ? spec.vmm : spec.provider} declares the required snapshot operations` : "Required backend capability is missing",
      });
      if (backend.doctor) checks.push(...await backend.doctor());
      if (capabilities.detachedSandbox !== true || capabilities.sandboxLifetimeIndependentOfClient !== true) {
        checks.push({
          name: `backend.${id}.detached-sandbox`,
          status: "warn",
          message: backend.native
            ? "Detached run is unavailable; foreground run and in-process launch remain supported"
            : "Detached run is unavailable; use foreground run",
        });
      }
    } catch (error) {
      checks.push({ name: `backend.${id}`, status: "fail", message: safeErrorMessage(error) });
    }
  }

  function checkSecret(name: string, reference: string) {
    try {
      resolveSecret(reference, options.env);
      checks.push({ name, status: "pass", message: `${reference} is resolvable` });
    } catch (error) {
      checks.push({ name, status: "fail", message: safeErrorMessage(error) });
    }
  }

  for (const [profileName, profile] of Object.entries(options.config["network-profiles"])) {
    for (const { host, header, reference } of networkSecretReferences(profile)) {
      checkSecret(`network.${profileName}.${host}.${header}`, reference);
    }
  }
  for (const [id, authorization] of Object.entries(options.config.authorization)) {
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
