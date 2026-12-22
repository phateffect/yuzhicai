CREATE TABLE `runner_executions` (
	`execution_key` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`job_id` integer NOT NULL,
	`project_id` integer NOT NULL,
	`project` text NOT NULL,
	`commit_sha` text NOT NULL,
	`snapshot_id` text NOT NULL,
	`sandbox_id` text,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deadline_at` integer NOT NULL,
	`cleanup_attempts` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runner_job_idx` ON `runner_executions` (`scope`,`job_id`);--> statement-breakpoint
CREATE INDEX `runner_gc_idx` ON `runner_executions` (`scope`,`state`,`deadline_at`);