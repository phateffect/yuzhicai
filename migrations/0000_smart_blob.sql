CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`project_id` text,
	`backend_id` text,
	`status` text NOT NULL,
	`current_step` text,
	`attempt` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`started_at` text,
	`finished_at` text,
	`error` text,
	`result` text
);
--> statement-breakpoint
CREATE INDEX `jobs_status_created_idx` ON `jobs` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `managed_sandboxes` (
	`id` text PRIMARY KEY NOT NULL,
	`backend_id` text NOT NULL,
	`provider_sandbox_ref` text NOT NULL,
	`job_id` text,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text,
	`metadata` text DEFAULT '{}' NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `managed_sandboxes_status_idx` ON `managed_sandboxes` (`status`);--> statement-breakpoint
CREATE TABLE `resource_leases` (
	`id` text PRIMARY KEY NOT NULL,
	`resource_type` text NOT NULL,
	`resource_ref` text NOT NULL,
	`owner` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `resource_leases_resource_idx` ON `resource_leases` (`resource_type`,`resource_ref`);--> statement-breakpoint
CREATE TABLE `snapshot_heads` (
	`project_id` text NOT NULL,
	`backend_id` text NOT NULL,
	`snapshot_id` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`project_id`, `backend_id`),
	FOREIGN KEY (`snapshot_id`) REFERENCES `snapshots`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`backend_id` text NOT NULL,
	`provider_snapshot_ref` text NOT NULL,
	`template_ref` text NOT NULL,
	`git_commit` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`metadata` text DEFAULT '{}' NOT NULL,
	`pinned_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `snapshots_provider_snapshot_ref_unique` ON `snapshots` (`provider_snapshot_ref`);--> statement-breakpoint
CREATE INDEX `snapshots_project_backend_created_idx` ON `snapshots` (`project_id`,`backend_id`,`created_at`);