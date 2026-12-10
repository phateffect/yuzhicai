import { isIP } from "node:net";
import { z } from "zod";

const projectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "project ID must be filesystem-safe");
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

const buildArgumentSchema = z.string().regex(/^[^\s\x00-\x1f\x7f]+$/, "expected a non-empty value without whitespace or control characters");
const buildPathSchema = z.string().min(1).refine((value) => !/[\x00-\x1f\x7f]/.test(value), "path must not contain control characters");
const proxySchema = z.string().refine((value) => {
  if (/[\x00-\x20\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
}, "proxy must be an HTTP(S) URL without embedded credentials");

const baseImageSchema = z.strictObject({
  image: buildArgumentSchema,
  baseImage: buildArgumentSchema,
  engine: z.enum(["docker", "podman"]).optional(),
  platform: z.literal("linux/amd64").default("linux/amd64"),
  dockerfile: buildPathSchema.default("images/yuzhicai-pi/Dockerfile"),
  context: buildPathSchema.default("images/yuzhicai-pi"),
  miseDefaultTools: z.array(buildArgumentSchema).min(1).default(["fd@latest", "rg@latest", "pi@latest"]),
  proxy: proxySchema.optional(),
  noProxy: z.string().min(1).refine((value) => !/[\x00-\x1f\x7f]/.test(value), "noProxy must not contain control characters").optional(),
});

const defaultsSchema = z.strictObject({
  backend: z.string().min(1).optional(),
  network: z.string().min(1).optional(),
  retention: z.number().int().positive().default(3),
  concurrency: z.number().int().positive().default(4),
  env: literalEnvironmentSchema.optional(),
  hosts: z.record(ipAddressSchema, z.array(hostSchema).min(1)).optional(),
}).default({ retention: 3, concurrency: 4 });

const gondolinBackendSchema = z.strictObject({
  driver: z.literal("gondolin"),
  template: z.string().min(1),
  concurrency: z.number().int().positive().default(3),
  vmm: z.enum(["krun", "qemu"]).default("krun"),
  memory: z.string().min(1).default("2G"),
  cpus: z.number().int().positive().default(2),
  rootfsSize: z.union([z.string().min(1), z.number().positive()]).optional(),
  startTimeoutMs: z.number().int().positive().optional(),
});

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

const aliyunTemplateSchema = z.strictObject({
  region: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)+$/),
  teamId: z.string().min(1),
  cpu: z.number().int().positive().optional(),
  memoryGiB: z.number().int().positive().max(aliyunMemoryLimit).optional(),
  sizes: z.array(aliyunSizeSchema).min(1).refine((sizes) => new Set(sizes).size === sizes.length, "template sizes must be unique").optional(),
  env: literalEnvironmentSchema.optional(),
  diskGiB: z.number().int().positive().max(Math.floor(Number.MAX_SAFE_INTEGER / 1024)).default(15),
  buildTimeoutMs: z.number().int().positive().default(20 * 60_000),
  image: z.string().min(1).optional(),
  prebuilt: z.boolean().optional(),
  registryAuth: z.strictObject({
    username: z.string().min(1),
    password: secretReferenceSchema,
  }).optional(),
  internetAccess: z.boolean().default(true),
  vpc: z.strictObject({
    id: z.string().regex(/^vpc-[a-z0-9]+$/),
    vSwitchIds: z.array(z.string().regex(/^vsw-[a-z0-9]+$/)).min(1),
    securityGroupId: z.string().regex(/^sg-[a-z0-9]+$/),
  }).optional(),
}).superRefine((build, context) => {
  if (build.sizes && (build.cpu !== undefined || build.memoryGiB !== undefined)) {
    context.addIssue({ code: "custom", path: ["sizes"], message: "use either sizes or cpu and memoryGiB" });
  } else if (!build.sizes && (build.cpu === undefined || build.memoryGiB === undefined)) {
    context.addIssue({ code: "custom", path: ["sizes"], message: "configure sizes or both cpu and memoryGiB" });
  }
  if (build.prebuilt && !build.image) {
    context.addIssue({ code: "custom", path: ["prebuilt"], message: "prebuilt requires an image" });
  }
  if (build.registryAuth && !build.prebuilt) {
    context.addIssue({ code: "custom", path: ["registryAuth"], message: "registryAuth requires prebuilt mode" });
  }
}).transform((build) => ({
  ...build,
  ...(build.sizes ? parseAliyunTemplateSize(build.sizes[0]!) : { cpu: build.cpu!, memoryGiB: build.memoryGiB! }),
}));

export function aliyunTemplateAlias(build: { cpu: number; memoryGiB: number }): string {
  return `${build.cpu}c${build.memoryGiB}g`;
}

const aliyunBackendSchema = z.strictObject({
  driver: z.literal("e2b"),
  provider: z.literal("aliyun"),
  headerInjection: z.enum(["https", "host"]).optional(),
  template: z.string().min(1).optional(),
  build: aliyunTemplateSchema.optional(),
  concurrency: z.number().int().positive().default(3),
  apiKey: secretReferenceSchema.default("env:E2B_API_KEY"),
  timeoutMs: z.number().int().positive().default(30 * 60_000),
}).superRefine((backend, context) => {
  if (!backend.build && !backend.template) {
    context.addIssue({ code: "custom", path: ["template"], message: "configure a template ID or a build declaration" });
  }
  if (backend.build && backend.template && backend.template !== aliyunTemplateAlias(backend.build)) {
    context.addIssue({ code: "custom", path: ["template"], message: "the managed template alias is derived from CPU and memory" });
  }
}).transform((backend) => ({
  ...backend,
  template: backend.build ? aliyunTemplateAlias(backend.build) : backend.template!,
}));

const backendSchema = z.discriminatedUnion("driver", [gondolinBackendSchema, aliyunBackendSchema]);

const headerNameSchema = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "invalid header name");

const authorizationSchema = z.discriminatedUnion("type", [
  z.strictObject({
    host: hostSchema,
    type: z.literal("basic_auth"),
    args: z.tuple([
      z.string().min(1).refine((value) => !/[:\x00-\x1f\x7f]/.test(value), "invalid Basic Auth username"),
      secretReferenceSchema,
    ]),
    env: literalEnvironmentSchema.optional(),
  }),
  z.strictObject({
    host: hostSchema,
    type: z.enum(["gitlab", "github"]),
    args: z.tuple([secretReferenceSchema]),
    env: literalEnvironmentSchema.optional(),
  }),
  z.strictObject({
    host: hostSchema,
    type: z.literal("header"),
    args: z.tuple([headerNameSchema, secretReferenceSchema]),
    env: literalEnvironmentSchema.optional(),
  }),
]);

export function authorizationHeaderName(authorization: Authorization): string {
  return authorization.type === "header" ? authorization.args[0] : "Authorization";
}

function* duplicateAuthorizationHeaders({ authorization, headers }: NetworkProfile) {
  const seen = new Set<string>();
  for (const [index, entry] of (authorization ?? []).entries()) {
    const { host } = entry;
    const header = authorizationHeaderName(entry);
    const name = header.toLowerCase();
    const key = `${host}:${name}`;
    if (seen.has(key) || Object.keys(headers[host] ?? {}).some((existing) => existing.toLowerCase() === name)) {
      yield { index, host, header };
    }
    seen.add(key);
  }
}

const networkProfileSchema = z.strictObject({
  allowed: z.array(hostSchema).optional(),
  denied: z.array(hostSchema).default([]),
  allowedInternal: z.array(hostSchema).optional(),
  headers: z.record(hostSchema, z.record(headerNameSchema, secretReferenceSchema)).default({}),
  authorization: z.array(authorizationSchema).optional(),
  paths: z.record(hostSchema, pathRuleSchema).default({}),
}).superRefine((profile, context) => {
  for (const [index, entry] of (profile.authorization ?? []).entries()) {
    if (entry.env) context.addIssue({
      code: "custom", path: ["authorization", index, "env"], message: "env is supported only on a named authorization",
    });
  }
  for (const { index, host, header } of duplicateAuthorizationHeaders(profile)) {
    context.addIssue({ code: "custom", path: ["authorization", index], message: `duplicate ${header} for host ${host}` });
  }
});

const projectSchema = z.strictObject({
  repository: repositorySchema,
  branch: z.string().min(1).optional(),
  workspace: z.string().startsWith("/").optional(),
  backends: z.array(z.string().min(1)).default([]),
  network: z.string().min(1).optional(),
  authorizations: z.array(z.string().min(1)).optional(),
  env: literalEnvironmentSchema.optional(),
  enabled: z.boolean().default(true),
  trusted: z.boolean().default(false),
  schedule: z.string().min(1).optional(),
  cleanSchedule: z.string().min(1).optional(),
});

const configSchema = z.strictObject({
  defaults: defaultsSchema,
  "base-image": baseImageSchema.optional(),
  backends: z.record(z.string().min(1), backendSchema).default({}),
  "network-profiles": z.record(z.string().min(1), networkProfileSchema).default({}),
  authorization: z.record(z.string().min(1), authorizationSchema).default({}),
  projects: z.record(z.string().min(1), projectSchema).default({}),
});

export type Config = z.output<typeof configSchema>;
export type BaseImageSpec = z.output<typeof baseImageSchema>;
export type ProjectSpec = z.output<typeof projectSchema>;
export type BackendSpec = z.output<typeof backendSchema>;
export type GondolinBackendSpec = z.output<typeof gondolinBackendSchema>;
export type AliyunTemplateSpec = z.output<typeof aliyunTemplateSchema>;
export type AliyunBackendSpec = z.output<typeof aliyunBackendSchema>;
export type NetworkProfile = z.output<typeof networkProfileSchema>;
export type Authorization = z.output<typeof authorizationSchema>;

const publicProfile: NetworkProfile = { denied: [], headers: {}, paths: {} };

export function projectNetworkProfile(config: Config, projectId: string, override?: string): NetworkProfile {
  const project = config.projects[projectId];
  if (!project) throw new Error(`Unknown project: ${projectId}`);
  const name = override ?? project.network ?? config.defaults.network;
  if (name !== undefined && !Object.hasOwn(config["network-profiles"], name)) {
    throw new Error(`Project ${projectId} references unknown network profile: ${name}`);
  }
  const base = name === undefined ? publicProfile : config["network-profiles"][name]!;
  const shared = (project.authorizations ?? []).map((id) => {
    if (!Object.hasOwn(config.authorization, id)) {
      throw new Error(`Project ${projectId} references unknown authorization: ${id}`);
    }
    return config.authorization[id]!;
  });
  const profile = shared.length ? { ...base, authorization: [...(base.authorization ?? []), ...shared] } : base;
  for (const { host, header } of duplicateAuthorizationHeaders(profile)) {
    throw new Error(`Project ${projectId} has duplicate ${header} for host ${host}`);
  }
  if (!project.trusted && (profile.authorization?.length
    || Object.values(profile.headers).some((headers) => Object.keys(headers).length > 0))) {
    throw new Error(`Project ${projectId} must be explicitly trusted to use a credentialed network profile`);
  }
  return profile;
}

export function parseConfig(input: unknown): Config {
  const config = configSchema.parse(input);
  for (const [id, project] of Object.entries(config.projects)) {
    projectIdSchema.parse(id);
    project.workspace ??= `/workspace/${id}`;
    for (const backend of project.backends) {
      if (!config.backends[backend]) throw new Error(`Project ${id} references unknown backend: ${backend}`);
    }
    projectNetworkProfile(config, id);
  }
  if (config.defaults.backend && !config.backends[config.defaults.backend]) {
    throw new Error(`Defaults reference unknown backend: ${config.defaults.backend}`);
  }
  if (config.defaults.network && !config["network-profiles"][config.defaults.network]) {
    throw new Error(`Defaults reference unknown network profile: ${config.defaults.network}`);
  }
  return config;
}

export function projectIdFromRepository(repository: string): string {
  const url = new URL(repository);
  const basename = url.pathname.split("/").filter(Boolean).at(-1)?.replace(/\.git$/i, "") ?? "project";
  const id = decodeURIComponent(basename).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return projectIdSchema.parse(id || "project");
}
