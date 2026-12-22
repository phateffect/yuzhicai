import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { aliyunTemplateAlias, parseAliyunTemplateSize, type AliyunTemplateSpec } from "../../config/schema.js";
import { ProviderError, YuzhicaiError } from "../../core/errors.js";
import type { AppDatabase } from "../../db/database.js";
import { acquireLease, createLease, hasActiveLease, keepLeaseAlive, releaseLease, type LeaseInput } from "../../db/leases.js";
import { aliyunTemplates } from "../../db/schema.js";
import { resolveSecret, safeErrorMessage, type SecretEnvironment } from "../../network/secrets.js";

const require = createRequire(import.meta.url);
const fingerprintTag = "yuzhicai-spec";
const installTools = [
  "apt-get update",
  "DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ca-certificates curl docker.io docker-cli iptables extrepo gcc libc6-dev zlib1g-dev binutils",
  "extrepo enable mise",
  "apt-get update",
  "DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends mise",
  "usermod -aG docker user",
  "git --version",
  "mise --version",
  "docker --version",
  "dockerd --version",
].join(" && ");

export interface BuiltTemplate {
  alias: string;
  templateId: string;
}

const officialBaseImage = (region: string) => `fc-e2b-registry.${region}.cr.aliyuncs.com/runtime-v2/base:v0.1.5`;

export function templateRequest(build: AliyunTemplateSpec, name: string) {
  const exports = Object.keys(build.env ?? {}).sort().map((name) =>
    name + "='" + build.env![name]!.replaceAll("'", "'\"'\"'") + "'");
  const tools = exports.length ? `export ${exports.join(" ")} && ${installTools}` : installTools;
  const vpc = build.vpcId !== undefined;
  const vSwitches = [...new Set(build.vSwitchIds ?? [])].sort();
  // A custom image already contains the tools and the default user, so it skips installation steps.
  const custom = build.image !== undefined;
  const registry: { registryType?: "oci"; registryConfig?: { networkConfig?: object; authConfig?: object } } = !custom ? {} : {
    registryType: "oci",
    ...(vpc ? { registryConfig: { networkConfig: {
      vpcId: build.vpcId,
      vSwitchId: vSwitches[0],
      securityGroupId: build.securityGroupId,
    } } } : {}),
  };
  return {
    teamID: build.teamId,
    name,
    runtimeConfig: {
      cpu: build.cpu,
      memorySize: build.memoryGiB * 1024,
      diskSize: build.diskGiB * 1024,
      internetAccess: build.internetAccess,
      ...(vpc ? { vpcConfig: {
        vpcId: build.vpcId,
        vSwitchIds: vSwitches,
        securityGroupId: build.securityGroupId,
      } } : {}),
      sandboxConfig: {
        generation: 2,
        osType: "linux-amd64",
        image: build.image ?? officialBaseImage(build.region),
        ...registry,
        steps: custom ? [
          { type: "USER", args: ["user"] },
        ] : [
          { type: "RUN", args: [tools, "root"] },
          { type: "USER", args: ["user"] },
        ],
      },
    },
  };
}

export function templateFingerprint(build: AliyunTemplateSpec): string {
  // Keep existing template tags and snapshot source fingerprints valid.
  const request = templateRequest(build, legacyTemplateName(aliyunTemplateAlias(build)));
  return createHash("sha256").update(JSON.stringify([build.region, request])).digest("hex");
}

const legacyTemplateName = (alias: string) => `yzc-${alias}`;
const buildDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});
const failedStates = new Set(["error", "updateFailed", "failed"]);

interface ListedTemplate {
  name: string;
  id?: string | undefined;
  fingerprint?: string | undefined;
  state?: string | undefined;
}

interface TemplateApi {
  list(): Promise<ListedTemplate[]>;
  create(request: ReturnType<typeof templateRequest>, fingerprint: string): Promise<string>;
  status(id: string): Promise<{ state?: string | undefined; reason?: string | undefined }>;
}

async function selectTemplate(api: TemplateApi, build: AliyunTemplateSpec, fingerprint: string, rebuild: boolean) {
  const alias = aliyunTemplateAlias(build);
  const prefix = `yuzhi-${alias}-`;
  const pattern = new RegExp(`^${prefix}(\\d{8})-([1-9]\\d*)$`);
  const templates = await api.list();
  const versions = templates.flatMap((template) => {
    const match = pattern.exec(template.name);
    return match ? [{ ...template, date: match[1]!, sequence: Number(match[2]) }] : [];
  }).sort((a, b) => b.date.localeCompare(a.date) || b.sequence - a.sequence);
  const latest = versions.find((template) => template.fingerprint === fingerprint);
  if (latest?.id && !failedStates.has(latest.state ?? "") && (!rebuild || (latest.state && latest.state !== "ready"))) {
    return latest.id;
  }
  if (!rebuild && !latest) {
    const legacy = templates.find((template) => template.name === legacyTemplateName(alias)
      && template.fingerprint === fingerprint && !failedStates.has(template.state ?? ""));
    if (legacy?.id) return legacy.id;
  }
  const today = buildDate.format(new Date()).replaceAll("-", "");
  const sequence = (versions.find((template) => template.date === today)?.sequence ?? 0) + 1;
  const name = `${prefix}${today}-${sequence}`;
  if (name.length > 36) throw new YuzhicaiError(`Aliyun template name exceeds 36 characters: ${name}`, 2);
  return api.create(templateRequest(build, name), fingerprint);
}

function requiredSecret(reference: string, env: SecretEnvironment): string {
  try {
    return resolveSecret(reference, env);
  } catch (error) {
    // A present but malformed value keeps its own diagnosis; a missing one is named by reference, never by value.
    const malformed = error instanceof Error && /newline/.test(error.message);
    throw new YuzhicaiError(
      malformed ? error.message : `Missing Aliyun template build credential: ${reference}`,
      2,
      "Set the environment variable explicitly or load it with node --env-file.",
    );
  }
}

/** Resolve the RAM credentials before any template OpenAPI call. An AccessKey ID may be a literal. */
export function readTemplateCredentials(build: Pick<AliyunTemplateSpec, "accessKeyId" | "accessKeySecret">, env: SecretEnvironment) {
  const accessKeyId = build.accessKeyId.startsWith("env:")
    ? requiredSecret(build.accessKeyId, env).trim()
    : build.accessKeyId;
  const accessKeySecret = requiredSecret(build.accessKeySecret, env).trim();
  const securityToken = env.ALIBABA_CLOUD_SECURITY_TOKEN?.trim();
  return { accessKeyId, accessKeySecret, ...(securityToken ? { securityToken } : {}) };
}

export function readTemplateRegistryAuth(build: AliyunTemplateSpec, env: SecretEnvironment) {
  if (!build.registryAuth) return undefined;
  return {
    userName: build.registryAuth.username,
    password: requiredSecret(build.registryAuth.password, env),
  };
}

function aliyunApi(build: AliyunTemplateSpec, env: SecretEnvironment): TemplateApi {
  const credentials = readTemplateCredentials(build, env);
  const registryAuth = readTemplateRegistryAuth(build, env);
  const sdk = require("@alicloud/sandbox20260820") as typeof import("@alicloud/sandbox20260820");
  const { $OpenApiUtil } = require("@alicloud/openapi-core") as typeof import("@alicloud/openapi-core");
  const client = new sdk.default(new $OpenApiUtil.Config({
    ...credentials,
    endpoint: `sandbox.${build.region}.aliyuncs.com`,
    regionId: build.region,
  }));

  return {
    async list() {
      const templates: ListedTemplate[] = [];
      let nextToken: string | undefined;
      do {
        const { body } = await client.listTemplates(new sdk.ListTemplatesRequest({ teamID: build.teamId, nextToken }));
        if (!body) throw new ProviderError("Aliyun ListTemplates returned no response body");
        for (const template of body.templates ?? []) {
          if (!template.name) continue;
          templates.push({
            name: template.name, id: template.templateID, state: template.status?.state,
            fingerprint: template.resourceTags?.find(({ tagKey }) => tagKey === fingerprintTag)?.tagValue,
          });
        }
        nextToken = body.nextToken;
      } while (nextToken);
      return templates;
    },

    async create(request, fingerprint) {
      const sandboxConfig = request.runtimeConfig.sandboxConfig;
      const authenticatedRequest = registryAuth ? {
        ...request,
        runtimeConfig: {
          ...request.runtimeConfig,
          sandboxConfig: {
            ...sandboxConfig,
            registryConfig: { ...sandboxConfig.registryConfig, authConfig: registryAuth },
          },
        },
      } : request;
      const { body } = await client.createTemplate(new sdk.CreateTemplateRequest({
        body: new sdk.CreateTemplateInput({
          ...authenticatedRequest,
          resourceTags: [new sdk.CreateTemplateInputResourceTags({ key: fingerprintTag, value: fingerprint })],
        }),
      }));
      if (!body?.templateID) throw new ProviderError("Aliyun CreateTemplate did not return a Template ID");
      return body.templateID;
    },

    async status(id) {
      const { body } = await client.getTemplate(id, new sdk.GetTemplateRequest({ teamID: build.teamId }));
      return { state: body?.status?.state, reason: body?.status?.reason?.message };
    },
  };
}

function configuredValue(reference: string | undefined, env: SecretEnvironment): string | undefined {
  return reference?.startsWith("env:") ? env[reference.slice(4)] : reference;
}

export class AliyunTemplateBuilder {
  constructor(
    private readonly db: AppDatabase,
    private readonly spec: AliyunTemplateSpec,
    private readonly createApi?: () => TemplateApi,
    private readonly env: SecretEnvironment = process.env,
  ) {}

  async ensure(signal?: AbortSignal, size?: string, { rebuild = false } = {}): Promise<BuiltTemplate> {
    if (size && !(this.spec.specs ?? [aliyunTemplateAlias(this.spec)]).includes(size)) {
      throw new YuzhicaiError(`Aliyun template size ${size} is not configured`, 2);
    }
    const build = size ? { ...this.spec, ...parseAliyunTemplateSize(size) } : this.spec;
    const { region, teamId } = build;
    const alias = aliyunTemplateAlias(build);
    const fingerprint = templateFingerprint(build);
    const identity = and(eq(aliyunTemplates.region, region), eq(aliyunTemplates.teamId, teamId), eq(aliyunTemplates.alias, alias));
    const lease = createLease("aliyun-template", JSON.stringify([region, teamId, alias]), randomUUID());
    await this.#acquire(lease, signal);
    const stopHeartbeat = keepLeaseAlive(this.db, lease);
    try {
      const stored = this.db.select().from(aliyunTemplates).where(identity).get();
      const api = this.createApi ? this.createApi() : aliyunApi(build, this.env);
      signal?.throwIfAborted();
      const cached = !rebuild && stored?.fingerprint === fingerprint ? stored.templateId : undefined;
      const templateId = cached ?? await selectTemplate(api, build, fingerprint, rebuild);

      const deadline = Date.now() + this.spec.buildTimeoutMs;
      do {
        signal?.throwIfAborted();
        const status = await api.status(templateId);
        if (status.state === "ready") {
          this.db.$client.transaction(() => {
            signal?.throwIfAborted();
            if (!hasActiveLease(this.db, lease)) throw new ProviderError("Aliyun template build lease was lost");
            this.db.insert(aliyunTemplates).values({ region, teamId, alias, fingerprint, templateId }).onConflictDoUpdate({
              target: [aliyunTemplates.region, aliyunTemplates.teamId, aliyunTemplates.alias],
              set: { fingerprint, templateId },
            }).run();
          }).immediate();
          return { alias, templateId };
        }
        if (failedStates.has(status.state ?? "")) {
          throw new Error(`Aliyun template ${alias} (${templateId}) failed: ${status.reason ?? status.state}`);
        }
        await delay(3000, undefined, { signal });
      } while (Date.now() < deadline);
      throw new ProviderError(`Timed out waiting for Aliyun template ${alias} (${templateId}). Retry to continue waiting.`);
    } catch (error) {
      if (signal?.aborted) throw new DOMException("Aliyun template build cancelled.", "AbortError");
      if (error instanceof YuzhicaiError) throw error;
      const secrets = [
        configuredValue(build.accessKeyId, this.env)?.trim(),
        configuredValue(build.accessKeySecret, this.env)?.trim(),
        this.env.ALIBABA_CLOUD_SECURITY_TOKEN?.trim(),
        configuredValue(build.registryAuth?.password, this.env),
      ].filter((value): value is string => Boolean(value));
      throw new ProviderError(safeErrorMessage(error, secrets));
    } finally {
      stopHeartbeat();
      releaseLease(this.db, lease);
    }
  }

  async #acquire(lease: LeaseInput, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.spec.buildTimeoutMs;
    do {
      signal?.throwIfAborted();
      const current = createLease(lease.resourceType, lease.resourceRef, lease.owner);
      if (acquireLease(this.db, current)) return;
      await delay(1000, undefined, { signal });
    } while (Date.now() < deadline);
    throw new ProviderError("Timed out waiting for another Aliyun template build");
  }
}
