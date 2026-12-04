ALTER TABLE services ADD COLUMN scope TEXT NOT NULL DEFAULT 'user';
--> statement-breakpoint
ALTER TABLE services ADD COLUMN status TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE services SET status = state WHERE status = '';
