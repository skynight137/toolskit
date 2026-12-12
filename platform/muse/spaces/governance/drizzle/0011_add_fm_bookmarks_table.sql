CREATE TABLE `fm_bookmarks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`path` text DEFAULT '' NOT NULL,
	`kind` text DEFAULT 'dir' NOT NULL,
	`created_at` integer NOT NULL
);
