CREATE TABLE `crons` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`cron_id` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT 0 NOT NULL,
	`schedule` text DEFAULT '' NOT NULL,
	`schedule_kind` text DEFAULT '' NOT NULL,
	`owner` text DEFAULT '' NOT NULL,
	`execution_kind` text DEFAULT '' NOT NULL
);
