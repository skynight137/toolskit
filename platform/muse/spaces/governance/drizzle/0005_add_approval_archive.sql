ALTER TABLE approvals ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN archived_at TEXT;
