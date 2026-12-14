// Drizzle schema for the Governance space.
//
// approvals: operator-owned decision records (imported once from
// ~/APPROVALS.md, then owned by the panel — refresh never touches them).
// services/hooks/ports/skills/mcp_servers/crons: snapshot tables replaced
// wholesale by each filesystem scan (saveScan). meta: small key/value
// store (last refresh stamp, last scan error, system connector count).

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const approvals = sqliteTable("approvals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["proposal", "cleanup", "adoption"] })
    .notNull()
    .default("proposal"),
  item: text("item").notNull(),
  type: text("type").notNull().default(""),
  scope: text("scope").notNull().default(""),
  method: text("method").notNull().default(""),
  deadline: text("deadline").notNull().default(""),
  status: text("status", {
    enum: ["pending", "approved", "declined", "executed"],
  })
    .notNull()
    .default("pending"),
  note: text("note").notNull().default(""),
  createdDate: text("created_date").notNull().default(""),
  decidedAt: text("decided_at"),
  // Archive: only terminal statuses (executed, declined) can be archived.
  // archived is a flag, not a status — the final status stays on the row.
  // Prune (hard delete) is only allowed while archived = 1.
  archived: integer("archived").notNull().default(0),
  archivedAt: text("archived_at"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const services = sqliteTable("services", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  execStart: text("exec_start").notNull().default(""),
  state: text("state").notNull().default(""),
  scope: text("scope").notNull().default("user"),
  status: text("status").notNull().default(""),
  // UnitFileState from `systemctl is-enabled` (enabled / disabled /
  // static / masked / …). Filled by each scan and re-read by
  // controlService after a control verb runs. '' = not known yet
  // (snapshot predates the scan collecting it).
  enabledState: text("enabled_state").notNull().default(""),
  // Account the unit runs as, resolved by the scan: for scope=system the
  // unit file's User= directive, otherwise root (systemd default); for
  // scope=user the user who owns the user manager (user@0 → root on this
  // box), unless the unit file itself sets User=. Never 'UNKNOWN'.
  user: text("user").notNull().default(""),
});

export const hooks = sqliteTable("hooks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  hookId: text("hook_id").notNull(),
  enabled: integer("enabled").notNull().default(0),
  pollIntervalSecs: integer("poll_interval_secs"),
  scriptPath: text("script_path").notNull().default(""),
  delivery: text("delivery").notNull().default(""),
  // Full detail from hooks.view + hooks.logs (limit 1), saved by the
  // refresh agent task. Prompt text is deliberately not stored.
  scriptTimeoutSecs: integer("script_timeout_secs"),
  createdAtMs: integer("created_at_ms"),
  updatedAtMs: integer("updated_at_ms"),
  logPath: text("log_path").notNull().default(""),
  statePath: text("state_path").notNull().default(""),
  lastOutcome: text("last_outcome").notNull().default(""),
  lastReason: text("last_reason").notNull().default(""),
  lastRunAtMs: integer("last_run_at_ms"),
  lastDurationMs: integer("last_duration_ms"),
});

export const ports = sqliteTable("ports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  service: text("service").notNull(),
  port: text("port").notNull().default(""),
  bind: text("bind").notNull().default(""),
  status: text("status").notNull().default(""),
  note: text("note").notNull().default(""),
  // pid = process id listening on the socket, protocol = ss Netid
  // (tcp/tcp6/udp/udp6/…). Both from the same live `ss -tulnp` scan.
  pid: text("pid").notNull().default(""),
  protocol: text("protocol").notNull().default(""),
});

export const skills = sqliteTable("skills", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  slug: text("slug").notNull(),
  name: text("name").notNull().default(""),
  description: text("description").notNull().default(""),
  version: text("version").notNull().default(""),
  tags: text("tags").notNull().default("[]"),
  source: text("source").notNull().default(""),
  // 'platform' = /opt/muse/skills; 'user' = ~/skills;
  // 'project' = ~/workspace/.agents/skills (project-level skills).
  origin: text("origin", { enum: ["platform", "user", "project"] })
    .notNull()
    .default("user"),
});

export const mcpServers = sqliteTable("mcp_servers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  kind: text("kind").notNull().default("user"),
  description: text("description").notNull().default(""),
  detail: text("detail").notNull().default(""),
  // Same rule as skills.origin: 'platform' = /opt/hatch/connectors;
  // 'user' = ~/workspace/custom-connectors (buatan sendiri).
  origin: text("origin", { enum: ["platform", "user"] })
    .notNull()
    .default("user"),
});

export const crons = sqliteTable("crons", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  cronId: text("cron_id").notNull(),
  title: text("title").notNull().default(""),
  enabled: integer("enabled").notNull().default(0),
  // Human schedule summary built by the scan from the definition's
  // schedule block, e.g. "daily 07:00:00 · Asia/Jakarta" /
  // "interval 30m · Asia/Jakarta" / "weekly Sun 09:16:00".
  schedule: text("schedule").notNull().default(""),
  scheduleKind: text("schedule_kind").notNull().default(""),
  // Lifecycle owner from the definition frontmatter ('space:<slug>',
  // 'goal:<slug>', …); '' when the definition declares none.
  owner: text("owner").notNull().default(""),
  // execution.kind from cron.view: 'agent' / 'space_action' / ''.
  executionKind: text("execution_kind").notNull().default(""),
  // Full detail from cron.list + cron.status + cron.view (plus
  // cron.runs limit 1 only when the last run failed, for lastError),
  // saved by the refresh agent task. Task body and delivery chat ids
  // are deliberately not stored. Times are epoch seconds (UTC) as the
  // tools return them; null = tool reported none / legacy snapshot.
  mode: text("mode").notNull().default(""),
  isSystem: integer("is_system").notNull().default(0),
  isHeartbeat: integer("is_heartbeat").notNull().default(0),
  safetyStopped: integer("safety_stopped").notNull().default(0),
  definitionPath: text("definition_path").notNull().default(""),
  timezone: text("timezone").notNull().default(""),
  timeoutSecs: integer("timeout_secs"),
  retryMax: integer("retry_max"),
  retryOnFailure: integer("retry_on_failure"),
  lastStatus: text("last_status").notNull().default(""),
  lastRunAtUtc: integer("last_run_at_utc"),
  lastSuccessAtUtc: integer("last_success_at_utc"),
  nextRunAtUtc: integer("next_run_at_utc"),
  consecutiveFailures: integer("consecutive_failures"),
  queuedRuns: integer("queued_runs"),
  runningRuns: integer("running_runs"),
  blocked: text("blocked").notNull().default(""),
  lastError: text("last_error").notNull().default(""),
});

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull().default(""),
});

// File Manager bookmarks: operator-saved full paths (root-relative to
// /home/hatch, '' = the root itself). kind is captured at save time
// (dir → clicking navigates, file → clicking opens the preview); the
// click still re-stats the path, so a moved/deleted target degrades to
// a "not found" notice instead of a broken jump. Owned by the panel —
// refresh/scans never touch this table.
export const fmBookmarks = sqliteTable("fm_bookmarks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  path: text("path").notNull().default(""),
  kind: text("kind", { enum: ["dir", "file"] }).notNull().default("dir"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
