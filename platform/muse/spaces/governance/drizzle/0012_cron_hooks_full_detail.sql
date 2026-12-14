ALTER TABLE `crons` ADD `mode` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `crons` ADD `is_system` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `crons` ADD `is_heartbeat` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `crons` ADD `safety_stopped` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `crons` ADD `definition_path` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `crons` ADD `timezone` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `crons` ADD `timeout_secs` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `retry_max` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `retry_on_failure` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `last_status` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `crons` ADD `last_run_at_utc` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `last_success_at_utc` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `next_run_at_utc` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `consecutive_failures` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `queued_runs` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `running_runs` integer;
--> statement-breakpoint
ALTER TABLE `crons` ADD `blocked` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `crons` ADD `last_error` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `script_timeout_secs` integer;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `created_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `updated_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `log_path` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `state_path` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `last_outcome` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `last_reason` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `last_run_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `last_duration_ms` integer;
