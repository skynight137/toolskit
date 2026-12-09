DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'proposal',
  item TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT '',
  deadline TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  created_date TEXT NOT NULL DEFAULT '',
  decided_at TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  exec_start TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE hooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hook_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  poll_interval_secs INTEGER,
  script_path TEXT NOT NULL DEFAULT '',
  delivery TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE ports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  port TEXT NOT NULL DEFAULT '',
  bind TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE skills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE mcp_servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'custom',
  description TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
