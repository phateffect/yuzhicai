import { isIP } from "node:net";
import { z } from "zod";
import { ConfigurationError } from "../core/errors.js";

export const projectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "project ID must be filesystem-safe");
const hostSchema = z.string().toLowerCase().refine(
  (value) => !value.includes("*") && /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value),
  "expected an exact host without wildcards",
);
const ipAddressSchema = z.string().refine((value) => isIP(value) !== 0, "expected an IPv4 or IPv6 address");
const secretReferenceSchema = z.string().regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, "secret must use env:VARIABLE_NAME");
const absolutePathSchema = z.string().startsWith("/", "path rule must be absolute");
const pathRuleSchema = z.strictObject({
  allow: z.array(absolutePathSchema).default([]),
  deny: z.array(absolutePathSchema).default([]),
}).default({ allow: [], deny: [] });

const repositorySchema = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}, "repository must be an HTTPS URL without embedded credentials");

const environmentValue = z.string().refine(
  (value) => !value.includes("\0") && !secretReferenceSchema.safeParse(value).success,
  "expected a literal environment value, without secret references or NUL bytes",
);
const literalEnvironmentSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), environmentValue);

/** Tools installed user-globally with mise in every built-in image, before `[backend.image].extraMiseTools`. */
export const defaultMiseTools: readonly string[] = ["fd@latest", "rg@latest"];

const toolSchema = z.string().regex(/^[^\s\x00-\x1f\x7f]+$/, "expected a mise tool such as pi@latest");
/** An OCI image reference: an optional registry host and repository, then an optional tag or digest. */
export const imageReferenceSchema = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/,
  "expected an image reference such as registry.example.com/team/image:tag",
);
const proxySchema = z.string().refine((value) => {
  if (/[\x00-\x20\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
}, "proxy must be an HTTP(S) URL without embedded credentials");
const noProxySchema = z.string().min(1).refine((value) => !/[\x00-\x1f\x7f]/.test(value), "noProxy must not contain control characters");

const defaultsSchema = z.strictObject({
  network: z.string().min(1).optional(),
  retention: z.number().int().positive().default(3),
  concurrency: z.number().int().positive().default(4),
  env: literalEnvironmentSchema.optional(),
  hosts: z.record(ipAddressSchema, z.array(hostSchema).min(1)).optional(),
}).default({ retention: 3, concurrency: 4 });

const imageSchema = z.strictObject({
  tag: imageReferenceSchema,
  push: z.boolean().default(true),
  extraMiseTools: z.array(toolSchema).default([]),
  baseImage: imageReferenceSchema.optional(),
  engine: z.enum(["docker", "podman"]).optional(),
  proxy: proxySchema.optional(),
  noProxy: noProxySchema.optional(),
});

const registryAuthSchema = z.strictObject({
  username: z.string().min(1).refine((value) => !/[\x00-\x1f\x7f]/.test(value), "registry username must not contain control characters"),
  password: secretReferenceSchema,
});
const imageRegistrySchema = z.strictObject({ auth: registryAuthSchema.optional() });

const aliyunMemoryLimit = Math.floor(Number.MAX_SAFE_INTEGER / 1024);

export function parseAliyunTemplateSize(alias: string): { cpu: number; memoryGiB: number } {
  const match = /^([1-9][0-9]*)c([1-9][0-9]*)g$/.exec(alias);
  const cpu = Number(match?.[1]);
  const memoryGiB = Number(match?.[2]);
  if (!Number.isSafeInteger(cpu) || !Number.isSafeInteger(memoryGiB) || memoryGiB > aliyunMemoryLimit) {
    throw new Error(`Invalid Aliyun template size ${alias}; expected a size such as 1c2g`);
  }
  return { cpu, memoryGiB };
}

const aliyunSizeSchema = z.string().superRefine((alias, context) => {
  try {
    parseAliyunTemplateSize(alias);
  } catch {
    context.addIssue({ code: "custom", message: "expected a size such as 1c2g" });
  }
});

const templateSchema = z.strictObject({
  specs: z.array(aliyunSizeSchema).min(1).refine((specs) => new Set(specs).size === specs.length, "template specs must be unique").optional(),
  cpu: z.number().int().positive().optional(),
  memoryGiB: z.number().int().positive().max(aliyunMemoryLimit).optional(),
  diskGiB: z.number().int().positive().max(aliyunMemoryLimit).default(15),
  buildTimeoutMs: z.number().int().positive().default(20 * 60_000),
  image: imageReferenceSchema.optional(),
  internetAccess: z.boolean().default(true),
  vpcId: z.string().regex(/^vpc-[a-z0-9]+$/).optional(),
  vSwitchIds: z.array(z.string().regex(/^vsw-[a-z0-9]+$/)).min(1).optional(),
  securityGroupId: z.string().regex(/^sg-[a-z0-9]+$/).optional(),
  env: literalEnvironmentSchema.optional(),
}).superRefine((template, context) => {
  if (template.specs && (template.cpu !== undefined || template.memoryGiB !== undefined)) {
    context.addIssue({ code: "custom", path: ["specs"], message: "use either specs or cpu and memoryGiB" });
  } else if (!template.specs && (template.cpu === undefined || template.memoryGiB === undefined)) {
    context.addIssue({ code: "custom", path: ["specs"], message: "configure specs or both cpu and memoryGiB" });
  }
  const vpc = ["vpcId", "vSwitchIds", "securityGroupId"] as const;
  if (vpc.some((key) => template[key] !== undefined)) {
    for (const key of vpc) {
      if (template[key] === undefined) context.addIssue({ code: "custom", path: [key], message: "a VPC template needs vpcId, vSwitchIds and securityGroupId" });
    }
  }
  if (template.image && template.env) {
    context.addIssue({ code: "custom", path: ["env"], message: "env configures tool installation, which a custom image skips" });
  }
});

/** An AccessKey ID is an identifier: a literal, or an environment reference like the secret. */
const accessKeyIdSchema = z.string().regex(/^[A-Za-z0-9._-]+$/, "expected an AccessKey ID or an env:VARIABLE_NAME reference")
  .or(secretReferenceSchema);

const aliyunBackendSchema = z.strictObject({
  provider: z.literal("aliyun"),
  region: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)+$/),
  teamId: z.string().min(1),
  apiKey: secretReferenceSchema.default("env:E2B_API_KEY"),
  aliyunAccessKeyId: accessKeyIdSchema.default("env:ALIBABA_CLOUD_ACCESS_KEY_ID"),
  aliyunAccessKeySecret: secretReferenceSchema.default("env:ALIBABA_CLOUD_ACCESS_KEY_SECRET"),
  concurrency: z.number().int().positive().default(3),
  timeoutMs: z.number().int().positive().default(30 * 60_000),
  headerInjection: z.enum(["https", "host"]).optional(),
  /** An existing Template ID, or a declaration that yuzhicai builds and versions. */
  template: z.union([z.string().min(1), templateSchema]).optional(),
  image: imageSchema.optional(),
  imageRegistry: imageRegistrySchema.optional(),
}).superRefine((backend, context) => {
  if (backend.template === undefined) {
    context.addIssue({ code: "custom", path: ["template"], message: "configure an existing template ID or a [backend.template] declaration" });
  }
  if (backend.imageRegistry && !backend.image && !(typeof backend.template === "object" && backend.template?.image)) {
    context.addIssue({ code: "custom", path: ["imageRegistry"], message: "imageRegistry needs [backend.image] or template.image" });
  }
});

const backendSchema = aliyunBackendSchema;

/** Builder servers listen; members call a URL. Both authenticate with an env-referenced bearer token. */
const serverSchema = z.strictObject({
  listen: z.string().regex(/^[A-Za-z0-9._-]+:[0-9]{1,5}$/).refine(
    (value) => Number(value.split(":").at(-1)) <= 65535 && Number(value.split(":").at(-1)) >= 0,
    "listen port must be between 0 and 65535 (0 picks a free port)",
  ).optional(),
  url: z.string().refine((value) => {
    if (/[\x00-\x20\x7f]/.test(value)) return false;
    try {
      const url = new URL(value);
      const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
      return (url.protocol === "https:" || (url.protocol === "http:" && loopback)) && !url.username && !url.password;
    } catch {
      return false;
    }
  }, "server url must be an HTTPS URL (plain http only for loopback hosts), without embedded credentials").optional(),
  token: secretReferenceSchema,
}).superRefine((server, context) => {
  if (server.listen && server.url) {
    context.addIssue({ code: "custom", path: ["url"], message: "use either listen (builder) or url (member), not both" });
  } else if (!server.listen && !server.url) {
    context.addIssue({ code: "custom", path: ["listen"], message: "configure listen (builder) or url (member)" });
  }
});

export type ServerSpec = z.output<typeof serverSchema>;

/** The role a configuration plays in team mode, or undefined in standalone mode. */
export function serverRole(config: Pick<Config, "server">): "builder" | "member" | undefined {
  if (!config.server) return undefined;
  return config.server.listen ? "builder" : "member";
}

/** Parse a build schedule such as `1d`, `12h` or `90m`; the minimum is one hour. */
export function parseIntervalMs(value: string): number {
  const match = /^([1-9][0-9]*)(m|h|d)$/.exec(value);
  const minutes = match ? Number(match[1]) * ({ m: 1, h: 60, d: 24 * 60 } as const)[match[2] as "m" | "h" | "d"] : 0;
  if (!match || minutes < 60) {
    throw new ConfigurationError(`Invalid schedule "${value}"; use a duration of at least 1h, such as 12h or 1d`);
  }
  return minutes * 60_000;
}

const headerNameSchema = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "invalid header name");
const authorizationEnvironment = z.strictObject({ env: literalEnvironmentSchema.optional() });

export const authorizationSchema = z.discriminatedUnion("type", [
  authorizationEnvironment.extend({
    host: hostSchema,
    type: z.literal("basic_auth"),
    args: z.strictObject({
      userName: z.string().min(1).refine((value) => !/[:\x00-\x1f\x7f]/.test(value), "invalid Basic Auth username"),
      password: secretReferenceSchema,
    }),
    availableInRuntime: z.boolean().default(false),
  }),
  authorizationEnvironment.extend({
    host: hostSchema,
    type: z.enum(["gitlab", "github"]),
    args: z.strictObject({ token: secretReferenceSchema }),
    availableInRuntime: z.boolean().default(false),
  }),
  authorizationEnvironment.extend({
    host: hostSchema,
    type: z.literal("header"),
    args: z.strictObject({ header: headerNameSchema, value: secretReferenceSchema }),
    availableInRuntime: z.boolean().default(false),
  }),
]);

export function authorizationHeaderName(authorization: Authorization): string {
  return authorization.type === "header" ? authorization.args.header : "Authorization";
}

export function authorizationSecretReference(authorization: Authorization): string {
  switch (authorization.type) {
    case "basic_auth": return authorization.args.password;
    case "header": return authorization.args.value;
    default: return authorization.args.token;
  }
}

/** Declared host rules. Credentials are never declared here; each phase attaches its selected authorizations. */
const networkProfileSchema = z.strictObject({
  allowed: z.array(hostSchema).optional(),
  denied: z.array(hostSchema).default([]),
  paths: z.record(hostSchema, pathRuleSchema).default({}),
});

export type NetworkProfile = z.output<typeof networkProfileSchema>;
/** A network profile together with the authorizations a project phase selects. */
export type EffectiveNetworkProfile = NetworkProfile & { authorization?: Authorization[] };

function* duplicateAuthorizationHeaders({ authorization }: EffectiveNetworkProfile) {
  const seen = new Set<string>();
  for (const [index, entry] of (authorization ?? []).entries()) {
    const { host } = entry;
    const header = authorizationHeaderName(entry);
    const key = `${host}:${header.toLowerCase()}`;
    if (seen.has(key)) yield { index, host, header };
    seen.add(key);
  }
}

const phaseSchema = z.strictObject({
  authorizations: z.array(z.string().min(1)).default([]),
  envs: literalEnvironmentSchema.default({}),
});

export const phases: readonly Phase[] = ["snapshot", "runtime"];
export type Phase = "snapshot" | "runtime";

const projectSchema = z.strictObject({
  repository: repositorySchema,
  branch: z.string().min(1).optional(),
  workspace: z.string().startsWith("/").optional(),
  enabled: z.boolean().default(true),
  /** Accepted for compatibility with older configurations; ADR-0017 removed trust as a gate. */
  trusted: z.boolean().optional(),
  network: z.string().min(1).optional(),
  schedule: z.string().min(1).optional(),
  cleanSchedule: z.string().min(1).optional(),
  snapshot: phaseSchema.prefault({}),
  runtime: phaseSchema.prefault({}),
});

/**
 * One configuration is three TOML files in one directory. `config.toml` holds the backend and
 * prepare behaviour, `authorizations.toml` holds credential references and `runtime.toml` holds projects.
 */
export const configFileSchema = z.strictObject({
  backend: backendSchema.optional(),
  server: serverSchema.optional(),
  defaults: defaultsSchema,
  "network-profiles": z.record(z.string().min(1), networkProfileSchema).default({}),
});
export const authorizationsFileSchema = z.strictObject({
  authorizations: z.record(z.string().min(1), authorizationSchema).default({}),
});
export const runtimeFileSchema = z.strictObject({
  projects: z.record(z.string().min(1), projectSchema).default({}),
});

const configSchema = z.strictObject({
  ...configFileSchema.shape,
  ...authorizationsFileSchema.shape,
  ...runtimeFileSchema.shape,
});

export type Config = z.output<typeof configSchema>;
export type ProjectSpec = z.output<typeof projectSchema>;
export type BackendSpec = z.output<typeof backendSchema>;
export type AliyunBackendSpec = z.output<typeof aliyunBackendSchema>;
export type AliyunTemplateDeclaration = z.output<typeof templateSchema>;
export type ImageSpec = z.output<typeof imageSchema>;
export type RegistryAuth = z.output<typeof registryAuthSchema>;
export type Authorization = z.output<typeof authorizationSchema>;

/** A template declaration resolved against its backend: the complete input of a managed template build. */
export interface AliyunTemplateSpec {
  region: string;
  teamId: string;
  accessKeyId: string;
  accessKeySecret: string;
  specs?: string[];
  cpu: number;
  memoryGiB: number;
  diskGiB: number;
  buildTimeoutMs: number;
  image?: string;
  internetAccess: boolean;
  vpcId?: string;
  vSwitchIds?: string[];
  securityGroupId?: string;
  env?: Record<string, string>;
  registryAuth?: RegistryAuth;
}

export function aliyunTemplateAlias(build: { cpu: number; memoryGiB: number }): string {
  return `${build.cpu}c${build.memoryGiB}g`;
}

export function aliyunTemplateSpec(backend: AliyunBackendSpec): AliyunTemplateSpec | undefined {
  if (typeof backend.template !== "object" || !backend.template) return undefined;
  const declaration = backend.template;
  return {
    region: backend.region,
    teamId: backend.teamId,
    accessKeyId: backend.aliyunAccessKeyId,
    accessKeySecret: backend.aliyunAccessKeySecret,
    ...(declaration.specs ? { ...parseAliyunTemplateSize(declaration.specs[0]!), specs: declaration.specs } : { cpu: declaration.cpu!, memoryGiB: declaration.memoryGiB! }),
    diskGiB: declaration.diskGiB,
    buildTimeoutMs: declaration.buildTimeoutMs,
    internetAccess: declaration.internetAccess,
    ...(declaration.image ?? backend.image ? { image: declaration.image ?? backend.image!.tag } : {}),
    ...(declaration.vpcId !== undefined ? { vpcId: declaration.vpcId, vSwitchIds: declaration.vSwitchIds!, securityGroupId: declaration.securityGroupId! } : {}),
    ...(declaration.env ? { env: declaration.env } : {}),
    ...(backend.imageRegistry?.auth ? { registryAuth: backend.imageRegistry.auth } : {}),
  };
}

/** The template a sandbox starts from when no snapshot is restored. */
export function backendTemplateRef(backend: BackendSpec): string {
  const build = aliyunTemplateSpec(backend);
  return build ? aliyunTemplateAlias(build) : backend.template as string;
}

const publicProfile: NetworkProfile = { denied: [], paths: {} };

export function phaseAuthorizations(config: Config, projectId: string, phase: Phase): Authorization[] {
  const project = config.projects[projectId];
  if (!project) throw new ConfigurationError(`Unknown project: ${projectId}`);
  return project[phase].authorizations.map((name) => {
    const authorization = config.authorizations[name];
    if (!authorization) throw new ConfigurationError(`Project ${projectId} references unknown authorization in its ${phase} phase: ${name}`);
    if (phase === "runtime" && !authorization.availableInRuntime) {
      throw new ConfigurationError(
        `Authorization ${name} is not available at runtime`,
        `Set availableInRuntime = true on [authorizations.${name}] in authorizations.toml.`,
      );
    }
    return authorization;
  });
}

/** The host rules and credentials that apply to a project phase. `override` replaces the host rules only. */
export function phaseNetworkProfile(
  config: Config, projectId: string, phase: Phase, override?: string,
): EffectiveNetworkProfile {
  const project = config.projects[projectId];
  if (!project) throw new ConfigurationError(`Unknown project: ${projectId}`);
  const name = override ?? project.network ?? config.defaults.network;
  if (name !== undefined && !Object.hasOwn(config["network-profiles"], name)) {
    throw new ConfigurationError(`Project ${projectId} references unknown network profile: ${name}`);
  }
  const base = name === undefined ? publicProfile : config["network-profiles"][name]!;
  const authorization = phaseAuthorizations(config, projectId, phase);
  const profile = authorization.length ? { ...base, authorization } : base;
  for (const { host, header } of duplicateAuthorizationHeaders(profile)) {
    throw new ConfigurationError(`Project ${projectId} has duplicate ${header} for host ${host}`);
  }
  return profile;
}

export interface ConfigSources {
  config: unknown;
  authorizations: unknown;
  runtime: unknown;
}

export function parseConfigSources({ config, authorizations, runtime }: ConfigSources): Config {
  return normalizeConfig({
    ...configFileSchema.parse(config),
    ...authorizationsFileSchema.parse(authorizations),
    ...runtimeFileSchema.parse(runtime),
  });
}

export function parseConfig(input: unknown): Config {
  return normalizeConfig(configSchema.parse(input));
}

/** Apply project defaults and check references after validating the input shape. */
function normalizeConfig(config: Config): Config {
  for (const [id, project] of Object.entries(config.projects)) {
    projectIdSchema.parse(id);
    project.workspace ??= `/workspace/${id}`;
    for (const key of ["schedule", "cleanSchedule"] as const) {
      if (project[key] === undefined) continue;
      try {
        parseIntervalMs(project[key]);
      } catch (error) {
        throw new ConfigurationError(`Project ${id}: ${(error as ConfigurationError).message}`);
      }
    }
    for (const phase of phases) phaseNetworkProfile(config, id, phase);
  }
  if (config.defaults.network && !config["network-profiles"][config.defaults.network]) {
    throw new ConfigurationError(`Defaults reference unknown network profile: ${config.defaults.network}`);
  }
  return config;
}

export function projectIdFromRepository(repository: string): string {
  const url = new URL(repository);
  const basename = url.pathname.split("/").filter(Boolean).at(-1)?.replace(/\.git$/i, "") ?? "project";
  const id = decodeURIComponent(basename).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return projectIdSchema.parse(id || "project");
}
