CREATE TABLE `aliyun_templates` (
	`region` text NOT NULL,
	`team_id` text NOT NULL,
	`alias` text NOT NULL,
	`fingerprint` text NOT NULL,
	`template_id` text NOT NULL,
	PRIMARY KEY(`region`, `team_id`, `alias`)
);
