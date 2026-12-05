import { z } from "zod";

const projectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "project ID must be filesystem-safe");
const hostSchema = z.string().toLowerCase().refine(
  (value) => !value.includes("*") && /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value),
  "expected an exact host without wildcards",
);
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

const defaultsSchema = z.strictObject({
  backend: z.string().min(1).optional(),
  network: z.string().min(1).optional(),
  retention: z.number().int().positive().default(3),
  concurrency: z.number().int().positive().default(4),
}).default({ retention: 3, concurrency: 4 });

const backendSchema = z.strictObject({
  driver: z.literal("gondolin"),
  template: z.string().min(1),
  concurrency: z.number().int().positive().default(3),
  vmm: z.enum(["krun", "qemu"]).default("krun"),
  memory: z.string().min(1).default("2G"),
  cpus: z.number().int().positive().default(2),
  rootfsSize: z.union([z.string().min(1), z.number().positive()]).optional(),
  startTimeoutMs: z.number().int().positive().optional(),
});

const networkProfileSchema = z.strictObject({
  allowed: z.array(hostSchema).optional(),
  denied: z.array(hostSchema).default([]),
  allowedInternal: z.array(hostSchema).optional(),
  headers: z.record(hostSchema, z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/), secretReferenceSchema)).default({}),
  paths: z.record(hostSchema, pathRuleSchema).default({}),
});

const projectSchema = z.strictObject({
  repository: repositorySchema,
  branch: z.string().min(1).optional(),
  workspace: z.string().startsWith("/").optional(),
  backends: z.array(z.string().min(1)).default([]),
  network: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  trusted: z.boolean().default(false),
  schedule: z.string().min(1).optional(),
  cleanSchedule: z.string().min(1).optional(),
});

const configSchema = z.strictObject({
  defaults: defaultsSchema,
  backends: z.record(z.string().min(1), backendSchema).default({}),
  "network-profiles": z.record(z.string().min(1), networkProfileSchema).default({}),
  projects: z.record(z.string().min(1), projectSchema).default({}),
});

export type Config = z.output<typeof configSchema>;
export type ProjectSpec = z.output<typeof projectSchema>;
export type BackendSpec = z.output<typeof backendSchema>;
export type NetworkProfile = z.output<typeof networkProfileSchema>;

function profileForProject(config: Config, project: ProjectSpec) {
  const name = project.network ?? config.defaults.network;
  return name ? config["network-profiles"][name] : undefined;
}

function profileHasSecrets(profile: NetworkProfile | undefined): boolean {
  return Boolean(profile && Object.values(profile.headers).some((headers) => Object.keys(headers).length > 0));
}

export function validateProjectTrust(config: Config, projectId: string): void {
  const project = config.projects[projectId];
  if (!project) throw new Error(`Unknown project: ${projectId}`);
  if (profileHasSecrets(profileForProject(config, project)) && !project.trusted) {
    throw new Error(`Project ${projectId} must be explicitly trusted to use a credentialed network profile`);
  }
}

export function parseConfig(input: unknown): Config {
  const config = configSchema.parse(input);
  for (const [id, project] of Object.entries(config.projects)) {
    projectIdSchema.parse(id);
    project.workspace ??= `/workspace/${id}`;
    for (const backend of project.backends) {
      if (!config.backends[backend]) throw new Error(`Project ${id} references unknown backend: ${backend}`);
    }
    const network = project.network ?? config.defaults.network;
    if (network && !config["network-profiles"][network]) {
      throw new Error(`Project ${id} references unknown network profile: ${network}`);
    }
    validateProjectTrust(config, id);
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
