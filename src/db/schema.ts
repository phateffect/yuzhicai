import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const snapshots = sqliteTable("snapshots", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  backendId: text("backend_id").notNull(),
  providerSnapshotRef: text("provider_snapshot_ref").notNull().unique(),
  templateRef: text("template_ref").notNull(),
  gitCommit: text("git_commit").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
  status: text("status", { enum: ["pending", "ready", "failed", "deleting"] }).notNull().default("pending"),
  metadata: text("metadata").notNull().default("{}"),
  pinnedAt: text("pinned_at"),
}, (table) => [
  index("snapshots_project_backend_created_idx").on(table.projectId, table.backendId, table.createdAt),
]);

export const snapshotHeads = sqliteTable("snapshot_heads", {
  projectId: text("project_id").notNull(),
  backendId: text("backend_id").notNull(),
  snapshotId: text("snapshot_id").notNull().references(() => snapshots.id),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.backendId] }),
]);

export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  type: text("type", { enum: ["prepare", "run", "gc"] }).notNull(),
  projectId: text("project_id"),
  backendId: text("backend_id"),
  status: text("status", { enum: ["queued", "running", "succeeded", "failed", "interrupted"] }).notNull(),
  currentStep: text("current_step"),
  attempt: integer("attempt").notNull().default(1),
  createdAt: text("created_at").notNull(),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
  error: text("error"),
  result: text("result"),
}, (table) => [
  index("jobs_status_created_idx").on(table.status, table.createdAt),
]);

export const resourceLeases = sqliteTable("resource_leases", {
  id: text("id").primaryKey(),
  resourceType: text("resource_type").notNull(),
  resourceRef: text("resource_ref").notNull(),
  owner: text("owner").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
}, (table) => [
  uniqueIndex("resource_leases_resource_idx").on(table.resourceType, table.resourceRef),
]);

export const managedSandboxes = sqliteTable("managed_sandboxes", {
  id: text("id").primaryKey(),
  backendId: text("backend_id").notNull(),
  providerSandboxRef: text("provider_sandbox_ref").notNull(),
  jobId: text("job_id").references(() => jobs.id),
  status: text("status", { enum: ["preparing", "ready", "delivered", "destroyed", "orphaned"] }).notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
  metadata: text("metadata").notNull().default("{}"),
}, (table) => [
  index("managed_sandboxes_status_idx").on(table.status),
]);

export const aliyunTemplates = sqliteTable("aliyun_templates", {
  region: text("region").notNull(),
  teamId: text("team_id").notNull(),
  alias: text("alias").notNull(),
  fingerprint: text("fingerprint").notNull(),
  templateId: text("template_id").notNull(),
}, (table) => [
  primaryKey({ columns: [table.region, table.teamId, table.alias] }),
]);

export const executions = sqliteTable("runner_executions", {
  key: text("execution_key").primaryKey(),
  scope: text("scope").notNull(),
  jobId: integer("job_id").notNull(),
  projectId: integer("project_id").notNull(),
  project: text("project").notNull(),
  sha: text("commit_sha").notNull(),
  snapshotId: text("snapshot_id").notNull(),
  sandboxId: text("sandbox_id"),
  state: text("state", { enum: ["configured", "provisioning", "ready", "running", "cleaning", "cleanup_pending", "destroyed"] }).notNull(),
  created: integer("created_at").notNull(),
  updated: integer("updated_at").notNull(),
  deadline: integer("deadline_at").notNull(),
  attempts: integer("cleanup_attempts").notNull().default(0),
}, table => [
  uniqueIndex("runner_job_idx").on(table.scope, table.jobId),
  index("runner_gc_idx").on(table.scope, table.state, table.deadline),
]);

export const schema = { executions, snapshots, snapshotHeads, jobs, resourceLeases, managedSandboxes, aliyunTemplates };
