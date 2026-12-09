ALTER TABLE `ports` ADD COLUMN `pid` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ports` ADD COLUMN `protocol` text DEFAULT '' NOT NULL;
