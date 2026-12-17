// Actions for the Governance space.
//
// approvals are operator-owned: imported once from ~/APPROVALS.md via
// importApprovals (post-submit), then decided/annotated from the panel.
// Lifecycle: pending → approved → executed (final) / pending → declined
// (final). An APPROVED row that gets stuck mid-execution (operator browser
// share dropped, credentials needed, resource unavailable, …) can be sent
// back with returnToPending: approved → pending, with a mandatory reason
// note. PENDING is not terminal — the row can be approved again later.
// Every row has a deadline: default created + 7 days, never earlier than
// created + 7 days (enforced in addApproval). An open row (pending or
// approved) whose deadline date has passed is "expired" (derived in
// loadState, not stored) and shows in the panel's DEADLINE list;
// reopenApprovals brings it back to pending with a fresh deadline.
// Terminal rows never expire.
// Terminal rows can be archived (archiveApprovals); archived rows
// can be restored (unarchiveApprovals) or pruned — permanently deleted
// (pruneApprovals, archived rows only).
// AUTO-ARCHIVE (operator rule, 2026-11-29): a terminal row (EXECUTED or
// DECLINED) that has had NO action for 7 days — no status change, no note
// edit, no other interaction; every mutation stamps `updatedAt`, so
// `updatedAt` is the last-activity instant — is archived automatically.
// The check runs on every state load (getState) and on every refresh
// path (refreshData scan save, and the explicit autoArchiveCheck
// action), never manually.
// Rows idle < 7 days stay in EXECUTED/DECLINED. Auto-archived rows are
// ordinary archived rows: restore (unarchiveApprovals) works as before.
// APPROVALS.md was deleted once the panel became the record (2026-11-29);
// the panel DB is now the only approvals source. The snapshot sections
// (services, hooks, ports, skills, mcp, crons) are filled by refreshData, which
// runs the scan DIRECTLY on the host through the privileged scanHost
// bridge (unit files + batched systemctl, hook JSONs, live ss, SKILL.md
// files, connector dirs) and saves the result through the same
// applyScan path saveScan uses. No agent task is spawned for a refresh
// (operator, 2026-12-01: "ini kan cuma Refresh, ngapain panggil agent" —
// the old spawnTask scan took minutes; the direct scan lands in
// seconds). refreshData is driven by the managed cron
// space-governance-refresh-30m (every 30 min). Refresh never touches
// approvals.
// HEARTBEAT section REMOVED (2026-12-04): all 11 HEARTBEAT jobs moved
// to Cron and jobs.json was retired as the job-state store, so the
// panel's HEARTBEAT menu, the saveHeartbeatStatus / setHeartbeatJobPaused
// actions, and the readJobsFile / writeJobsFile bridges are gone.
// SERVICE EXISTENCE (2026-12-01): a service row is only real while its
// unit FILE exists on disk. getState intersects the stored snapshot
// with the live unit-file listing (privileged listUnitFiles: the same
// two dirs the scan enumerates) on every load, and saveScan applies
// the same intersection before storing — so a unit the operator
// deleted (llm-wiki, governance) disappears from the panel on the
// next load / Refresh poll instead of lingering until a full ~3 min
// scan lands. That lag was the whole bug behind "deleted units still
// listed after Refresh": the post-deletion scan DID drop them
// (snapshot 03:23:20Z holds exactly the 20 unit files on disk), but
// the panel kept rendering the previous snapshot while it ran. When a
// unit dir cannot be read (bridge returns null for that scope), that
// scope's rows pass through unfiltered — never blank the list on a
// read failure.
// SERVICE CONTROLS (2026-12-01): controlService runs one systemctl verb
// (enable/disable/start/stop) per service through the privileged
// runSystemctl bridge — only for names already in the scanned services
// snapshot (scope comes from the scanned row, never the caller); the
// bridge re-reads is-active/is-enabled after the verb and the action
// writes that fresh state back into the snapshot row. User-scope
// controls revive a down user manager first: the bridge runs the host
// keeper (/usr/local/sbin/user-manager-keeper.sh — repairs dbus, the
// /root/.config/systemd unit-config link, and user@0; a systemd timer
// on the box runs it every minute) and only reports the manager down
// when it is still down after the keeper ran.
// TRASH (2026-12-09): the VM trash (~/.local/share/Trash/hatch) is a
// panel section with restore / permanent-delete actions. Like service
// existence, the trash list is a live filesystem fact: getState reads
// every entry's .trashinfo through the privileged listTrash bridge on
// each load (never a scan snapshot, never stored in the panel DB), so
// entries trashed/restored/expired outside the panel show their real
// state immediately. restoreTrash / deleteTrash take only a trash_id;
// the bridge validates its shape, resolves it inside the trash root,
// and (restore) only accepts status="active" entries, renaming the
// destination with a "-restored" suffix on collision instead of
// overwriting. A trash read failure surfaces as trashError with an
// empty list — it never blanks the rest of the panel.
// SCAN STATE (2026-12-01): refreshData stamps meta scan_status +
// scan_started_at when the direct scan starts and applyScan flips the
// status to 'done' when the snapshot is saved. getState exposes it as
// `scan`. A 'running' scan older than 3 minutes is treated as failed —
// the scan died without saving (the direct scan itself takes seconds;
// the headroom covers a keeper revival of a down user manager). The
// old agent-task scan could hang for the full 10 minutes with no trace
// at all, which is what left the panel's Refresh sitting on
// "Memindai…" forever.

// FILE MANAGER tab (2026-12-12): the fm* actions at the end of the
// Actions map are the standalone File Manager space moved into this
// panel as a tab — a thin typed layer over the fm* privileged bridges
// against the real host filesystem rooted at /home/hatch. Paths are
// root-relative throughout: "" is the root itself, "workspace/notes.md"
// is /home/hatch/workspace/notes.md. File contents are never stored in
// the artifact DB — the filesystem is the state; refreshData/scan
// never touches files, and fm* writes never touch the snapshot tables.
// The one DB-owned FM state is fm_bookmarks (operator-saved paths,
// 2026-12-12): rows hold only a path + kind, never file content.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

/** Skills the operator removed from ~/skills — never shown, even from stale snapshot rows. */
const EXCLUDED_SKILL_SLUGS = new Set([
  "self-evolving",
  "recovery-drill",
  "decision-review",
  "failure-review",
  "skill-gardening",
]);

/**
 * Skill origin (operator rule, 2026-11-29; project added 2026-12-07,
 * KANBAN #12): a skill is PLATFORM only when it lives in /opt/muse/skills;
 * everything scanned from ~/skills is a USER skill
 * (buatan sendiri), and everything from ~/workspace/.agents/skills is a
 * PROJECT skill (project-level). The scan reports the origin per row;
 * the UI badges from it — never from a slug list.
 */

/** Ports STATUS is only ever LISTEN or empty (operator rule). */
function normalizePortStatus(raw: string): string {
  return raw.trim().toUpperCase() === "LISTEN" ? "LISTEN" : "";
}

/**
 * Service USER normalized from the scan report. The scan resolves the
 * real account per unit (system: the unit file's User= directive, else
 * root — the systemd default; user: the user-manager owner's account,
 * user@0 → root on this box, unless the unit file sets User=). A scan
 * value that is missing, empty, or the literal 'UNKNOWN' is never
 * stored or shown: it falls back to 'root', which is the correct
 * account for every unit on this box that has no explicit User= and
 * for the user@0 manager's units.
 */
function normalizeServiceUser(raw: string | undefined): string {
  const v = (raw ?? "").trim();
  if (!v || v.toUpperCase() === "UNKNOWN") return "root";
  return v;
}

/** Service STATUS normalized from systemctl is-active output. */
function normalizeServiceStatus(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (v === "active" || v === "inactive" || v === "failed" || v === "activating" || v === "deactivating") return v;
  if (v.includes("active")) return "active";
  if (v.includes("fail")) return "failed";
  if (v.includes("inactive") || v.includes("dead")) return "inactive";
  return v ? "unknown" : "";
}

/**
 * Service ENABLED state (UnitFileState from `systemctl is-enabled`)
 * normalized to the single word systemctl prints: enabled,
 * enabled-runtime, disabled, static, masked, alias, indirect,
 * generated, transient. Anything else (or a value an older snapshot
 * never collected) becomes '' — the panel shows '—' and no toggle
 * until a scan or a control action fills the real state in.
 */
function normalizeEnabledState(raw: string | undefined): string {
  const v = (raw ?? "").trim().toLowerCase();
  return [
    "enabled",
    "enabled-runtime",
    "disabled",
    "static",
    "masked",
    "alias",
    "indirect",
    "generated",
    "transient",
  ].includes(v)
    ? v
    : "";
}

/**
 * MCP origin (operator rule, 2026-12-01: "MCP juga milik platform, biar
 * samaan SKILLS"): a connector is PLATFORM only when it lives in
 * /opt/hatch/connectors; everything scanned from
 * ~/workspace/custom-connectors is a USER connector. Same rule, same
 * badge as skills.origin. The scan reports origin per row and `kind`
 * mirrors it ('platform' / 'user'); rows saved by older scans carry
 * kind 'custom', which normalizes to 'user' — the badge text 'custom'
 * is retired (operator: ganti badge "custom" ke "user").
 */
function normalizeMcpKind(raw: string | undefined, origin: string | undefined): string {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v || v === "custom") return origin === "platform" ? "platform" : "user";
  return v;
}

const approvalStatus = z.enum(["pending", "approved", "declined", "executed"]);
const approvalKind = z.enum(["proposal", "cleanup", "adoption"]);

/**
 * Terminal (final) statuses — the lifecycle ends here:
 *   pending → approved → executed (final)
 *   pending → declined (final)
 * Only rows in a terminal status can be archived. `approved` is NOT final
 * (still waiting to be executed) and `pending` has no decision yet.
 * Prune (permanent delete) is only allowed on archived rows.
 */
const TERMINAL_STATUSES = ["executed", "declined"] as const;
function isTerminal(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

const approvalOut = z.object({
  id: z.number(),
  kind: approvalKind,
  item: z.string(),
  type: z.string(),
  scope: z.string(),
  method: z.string(),
  deadline: z.string(),
  status: approvalStatus,
  note: z.string(),
  createdDate: z.string(),
  decidedAt: z.string().nullable(),
  archived: z.boolean(),
  archivedAt: z.string().nullable(),
  deadlineDate: z.string(),
  daysLeft: z.number().nullable(),
  expired: z.boolean(),
  // Auto-archive facts: last activity = updatedAt (every mutation stamps
  // it). autoArchiveAt = lastActivityAt + 7 days, only for terminal rows
  // that are not archived yet (null otherwise). daysIdle = whole days
  // since the last activity.
  lastActivityAt: z.string(),
  autoArchiveAt: z.string().nullable(),
  daysIdle: z.number(),
});

// One enable/disable request to the agent (HOOKS ACTION column only —
// CRON has no action: cron mutation from a Space agent task is not
// supported, the runtime refuses it with "execution has no durable
// presentation chat owner" even with the Main chat_id sent explicitly
// in delivery, proven 2026-12-14; removed on the operator's word the
// same night, hooks being the one toggle that works. A legacy
// kind:"cron" row in meta no longer parses, so it reads as none and
// never gates a hook request),
// stored as JSON in meta.agent_action. pending = agent task woken, tool
// result not saved back yet; done/failed = what the agent reported.
// taskId is the spawnTask handle: without it a task that dies, is
// refused, or ends without calling saveAgentToggleResult is invisible
// — the panel sat on "agent sedang menjalankannya" with no trace
// (2026-12-14, disable agentpeerchat-inbox never executed and nothing
// anywhere said why). taskStatus is the last lifecycle state read
// from ctx.agent.status (queued/running/…), shown in the banner.
const agentActionOut = z.object({
  kind: z.enum(["hook"]),
  targetId: z.string(),
  enabled: z.boolean(),
  status: z.enum(["pending", "done", "failed"]),
  message: z.string(),
  at: z.string(),
  taskId: z.string().nullable().default(null),
  taskStatus: z.string().nullable().default(null),
});
type AgentAction = z.infer<typeof agentActionOut>;

const stateResponse = z.object({
  approvals: z.array(approvalOut),
  services: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      description: z.string(),
      execStart: z.string(),
      scope: z.string(),
      status: z.string(),
      user: z.string(),
      enabled: z.string(),
    }),
  ),
  hooks: z.array(
    z.object({
      id: z.number(),
      hookId: z.string(),
      enabled: z.boolean(),
      pollIntervalSecs: z.number().nullable(),
      scriptPath: z.string(),
      delivery: z.string(),
      scriptTimeoutSecs: z.number().nullable(),
      createdAtMs: z.number().nullable(),
      updatedAtMs: z.number().nullable(),
      logPath: z.string(),
      statePath: z.string(),
      lastOutcome: z.string(),
      lastReason: z.string(),
      lastRunAtMs: z.number().nullable(),
      lastDurationMs: z.number().nullable(),
    }),
  ),
  ports: z.array(
    z.object({
      id: z.number(),
      service: z.string(),
      port: z.string(),
      bind: z.string(),
      status: z.string(),
      pid: z.string(),
      protocol: z.string(),
    }),
  ),
  skills: z.array(
    z.object({
      id: z.number(),
      slug: z.string(),
      name: z.string(),
      description: z.string(),
      version: z.string(),
      tags: z.array(z.string()),
      source: z.string(),
      origin: z.enum(["platform", "user", "project"]),
    }),
  ),
  mcpServers: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      kind: z.string(),
      description: z.string(),
      detail: z.string(),
      origin: z.enum(["platform", "user"]),
    }),
  ),
  crons: z.array(
    z.object({
      id: z.number(),
      cronId: z.string(),
      title: z.string(),
      enabled: z.boolean(),
      schedule: z.string(),
      scheduleKind: z.string(),
      owner: z.string(),
      executionKind: z.string(),
      mode: z.string(),
      isSystem: z.boolean(),
      isHeartbeat: z.boolean(),
      safetyStopped: z.boolean(),
      definitionPath: z.string(),
      timezone: z.string(),
      timeoutSecs: z.number().nullable(),
      retryMax: z.number().nullable(),
      retryOnFailure: z.boolean().nullable(),
      lastStatus: z.string(),
      lastRunAtUtc: z.number().nullable(),
      lastSuccessAtUtc: z.number().nullable(),
      nextRunAtUtc: z.number().nullable(),
      consecutiveFailures: z.number().nullable(),
      queuedRuns: z.number().nullable(),
      runningRuns: z.number().nullable(),
      blocked: z.string(),
      lastError: z.string(),
    }),
  ),
  // VM trash, read live from ~/.local/share/Trash/hatch on every load
  // (privileged listTrash) — not a scan snapshot, not stored in the DB.
  trash: z.array(
    z.object({
      trashId: z.string(),
      originalPath: z.string(),
      deletionDate: z.string(),
      expiryDate: z.string(),
      status: z.string(),
      topLevelEntries: z.array(z.string()),
    }),
  ),
  // Non-null when the trash root could not be read (trash is [] then).
  trashError: z.string().nullable(),
  refreshedAt: z.string().nullable(),
  // When CRON/HOOKS were last saved from the agent tools cron.list /
  // hooks.list (refresh agent task or HEARTBEAT); null = never yet.
  agentRefreshedAt: z.string().nullable(),
  // Latest HOOKS enable/disable request and its outcome; null =
  // none yet. A pending request older than 15 minutes is reported
  // failed (the agent task never saved a result).
  agentAction: agentActionOut.nullable(),
  scanError: z.string().nullable(),
  // Live scan bookkeeping: refreshData stamps scan_status/scan_started_at
  // in meta when the direct scan starts and applyScan flips the status
  // to 'done' when the snapshot lands. A 'running' scan older than the
  // stale threshold is reported as 'failed' (the scan died without ever
  // saving) so the panel never waits on a dead scan.
  scan: z.object({
    status: z.enum(["idle", "running", "done", "failed"]),
    startedAt: z.string().nullable(),
  }),
  systemConnectorCount: z.number().nullable(),
});

/** "2026-11-29 17:47" in Asia/Jakarta for a decision stamp. */
function jakartaStamp(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/** "2026-11-29" (Asia/Jakarta) for today. */
function jakartaToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** First YYYY-MM-DD date part found in a free-text value, else null. */
function parseDatePart(raw: string): string | null {
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (!m) return null;
  const candidate = `${m[1]}-${m[2]}-${m[3]}`;
  return Number.isNaN(new Date(`${candidate}T00:00:00Z`).getTime()) ? null : candidate;
}

/** Adds n days to a YYYY-MM-DD date (UTC math, no DST drift). */
function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Whole days from a → b (b − a), both YYYY-MM-DD. */
function diffDays(a: string, b: string): number {
  const ms =
    new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime();
  return Math.round(ms / 86_400_000);
}

/** Minimum days between creation and deadline (operator rule). */
const MIN_DEADLINE_DAYS = 7;

/**
 * Effective deadline facts for one approval row. The stored deadline is
 * free text ("2026-12-01 14:59 WIB"); its date part rules. Rows without a
 * parseable deadline fall back to created + 7 days (the default rule).
 * `expired` = deadline date has passed while the row is still open
 * (pending/approved) — terminal rows never expire into the DEADLINE list.
 */
function deadlineInfo(r: {
  createdDate: string;
  deadline: string;
  status: string;
}): { deadlineDate: string; daysLeft: number | null; expired: boolean } {
  const explicit = parseDatePart(r.deadline);
  const created = parseDatePart(r.createdDate);
  const deadlineDate =
    explicit ?? (created ? addDays(created, MIN_DEADLINE_DAYS) : "");
  if (!deadlineDate) return { deadlineDate: "", daysLeft: null, expired: false };
  const daysLeft = diffDays(jakartaToday(), deadlineDate);
  const open = r.status === "pending" || r.status === "approved";
  return { deadlineDate, daysLeft, expired: open && daysLeft < 0 };
}

/** Days a terminal row may sit untouched before it auto-archives. */
const AUTO_ARCHIVE_DAYS = 7;
const AUTO_ARCHIVE_MS = AUTO_ARCHIVE_DAYS * 86_400_000;

/**
 * Last-activity facts for one approval row. `updatedAt` is stamped by
 * every mutation (decision, executed, return-to-pending, reopen, note
 * edit, archive/unarchive), so it IS the last action on the row.
 * `autoArchiveAt` is set only for terminal, not-yet-archived rows.
 */
function activityInfo(r: {
  status: string;
  archived: number;
  updatedAt: Date;
}): { lastActivityAt: string; autoArchiveAt: string | null; daysIdle: number } {
  const last = r.updatedAt instanceof Date ? r.updatedAt : new Date(r.updatedAt);
  const lastMs = last.getTime();
  const daysIdle = Number.isNaN(lastMs)
    ? 0
    : Math.max(0, Math.floor((Date.now() - lastMs) / 86_400_000));
  return {
    lastActivityAt: Number.isNaN(lastMs) ? "" : last.toISOString(),
    autoArchiveAt:
      isTerminal(r.status) && r.archived !== 1 && !Number.isNaN(lastMs)
        ? new Date(lastMs + AUTO_ARCHIVE_MS).toISOString()
        : null,
    daysIdle,
  };
}

/**
 * Auto-archive sweep: terminal rows (EXECUTED/DECLINED) with no action
 * for >= 7 days (updatedAt at least AUTO_ARCHIVE_MS in the past) get
 * archived = 1 with an archived_at stamp. Idempotent — already-archived
 * rows are never touched. Returns how many rows were archived.
 */
async function autoArchiveStaleTerminal(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      id: schema.approvals.id,
      status: schema.approvals.status,
      archived: schema.approvals.archived,
      updatedAt: schema.approvals.updatedAt,
    })
    .from(schema.approvals);
  const now = Date.now();
  const eligible = rows
    .filter(
      (r) =>
        r.archived !== 1 &&
        isTerminal(r.status) &&
        now - (r.updatedAt instanceof Date ? r.updatedAt : new Date(r.updatedAt)).getTime() >=
          AUTO_ARCHIVE_MS,
    )
    .map((r) => r.id);
  if (eligible.length === 0) return 0;
  const stamp = new Date();
  const result = await db
    .update(schema.approvals)
    .set({ archived: 1, archivedAt: jakartaStamp(stamp), updatedAt: stamp })
    .where(inArray(schema.approvals.id, eligible))
    .returning({ id: schema.approvals.id });
  return result.length;
}

/**
 * Intersects service rows with the unit files that exist on disk right
 * now (listUnitFiles). A row survives only when its name is in the set
 * for its scope; a scope whose dir could not be read (null) is left
 * unfiltered. Used at read time (loadState — deleted units vanish on
 * the next panel load, no scan needed) and at write time (saveScan —
 * a ghost row can never be stored).
 */
function filterServicesToDisk<T extends { name: string; scope: string }>(
  rows: T[],
  unitFiles: { user: string[] | null; system: string[] | null },
): T[] {
  const userSet = unitFiles.user ? new Set(unitFiles.user) : null;
  const systemSet = unitFiles.system ? new Set(unitFiles.system) : null;
  return rows.filter((r) => {
    const set = r.scope === "system" ? systemSet : userSet;
    return set === null || set.has(r.name);
  });
}

function parseTags(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

async function loadState(ctx: Ctx): Promise<z.infer<typeof stateResponse>> {
  // Auto-archive check on every load: terminal rows idle >= 7 days move
  // to ARCHIVED before the state is read, so the panel always shows the
  // post-sweep columns.
  await autoArchiveStaleTerminal(ctx);
  const db = ctx.db<typeof schema>();
  const [appr, svcs, hks, prts, skls, mcps, crns, metaRows] = await Promise.all([
    db.select().from(schema.approvals),
    db.select().from(schema.services).orderBy(asc(schema.services.name)),
    db.select().from(schema.hooks).orderBy(asc(schema.hooks.hookId)),
    db.select().from(schema.ports),
    db.select().from(schema.skills).orderBy(asc(schema.skills.slug)),
    db.select().from(schema.mcpServers).orderBy(asc(schema.mcpServers.name)),
    db.select().from(schema.crons).orderBy(asc(schema.crons.cronId)),
    db.select().from(schema.meta),
  ]);
  const metaMap = new Map(metaRows.map((m) => [m.key, m.value]));
  const statusRank = { pending: 0, approved: 1, declined: 2, executed: 3 } as const;
  const approvalsSorted = [...appr].sort((a, b) => {
    // Active rows first (per status), archived rows last (per status).
    const arch = (a.archived === 1 ? 1 : 0) - (b.archived === 1 ? 1 : 0);
    if (arch !== 0) return arch;
    const r = statusRank[a.status] - statusRank[b.status];
    if (r !== 0) return r;
    return b.createdDate.localeCompare(a.createdDate) || b.id - a.id;
  });
  const sysCount = metaMap.get("system_connector_count");
  // SERVICE existence is a live filesystem fact, not a scan artifact:
  // intersect the stored snapshot with the unit files on disk right
  // now, so a deleted unit disappears on this load even when the last
  // completed scan still lists it (and no scan has run since).
  const unitFiles = await ctx.executePrivileged(
    privileged.listUnitFiles,
    {},
  );
  const liveSvcs = filterServicesToDisk(svcs, unitFiles);
  // TRASH is read live from disk on every load (see header). A bridge
  // failure degrades to an empty list + trashError; it never takes the
  // rest of the panel down with it.
  let trash: z.infer<typeof stateResponse>["trash"] = [];
  let trashError: string | null = null;
  try {
    const res = await ctx.executePrivileged(privileged.listTrash, {});
    trash = res.entries;
    trashError = res.error || null;
  } catch (e) {
    trashError = `Trash tidak bisa dibaca: ${e instanceof Error ? e.message : String(e)}`;
  }
  return {
    approvals: approvalsSorted.map((r) => ({
      id: r.id,
      kind: r.kind,
      item: r.item,
      type: r.type,
      scope: r.scope,
      method: r.method,
      deadline: r.deadline,
      status: r.status,
      note: r.note,
      createdDate: r.createdDate,
      decidedAt: r.decidedAt,
      archived: r.archived === 1,
      archivedAt: r.archivedAt ?? null,
      ...deadlineInfo(r),
      ...activityInfo(r),
    })),
    services: liveSvcs.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      execStart: r.execStart,
      scope: r.scope || "user",
      status: normalizeServiceStatus(r.status || r.state || ""),
      user: normalizeServiceUser(r.user),
      enabled: normalizeEnabledState(r.enabledState),
    })),
    hooks: hks.map((r) => ({
      id: r.id,
      hookId: r.hookId,
      enabled: r.enabled === 1,
      pollIntervalSecs: r.pollIntervalSecs,
      scriptPath: r.scriptPath,
      delivery: r.delivery,
      scriptTimeoutSecs: r.scriptTimeoutSecs,
      createdAtMs: r.createdAtMs,
      updatedAtMs: r.updatedAtMs,
      logPath: r.logPath,
      statePath: r.statePath,
      lastOutcome: r.lastOutcome,
      lastReason: r.lastReason,
      lastRunAtMs: r.lastRunAtMs,
      lastDurationMs: r.lastDurationMs,
    })),
    ports: [...prts]
      .sort((a, b) => {
        const pa = Number.parseInt(a.port, 10);
        const pb = Number.parseInt(b.port, 10);
        if (Number.isNaN(pa) && Number.isNaN(pb)) return a.port.localeCompare(b.port);
        if (Number.isNaN(pa)) return 1;
        if (Number.isNaN(pb)) return -1;
        return pa - pb || a.bind.localeCompare(b.bind);
      })
      .map((r) => ({
        id: r.id,
        service: r.service,
        port: r.port,
        bind: r.bind,
        status: normalizePortStatus(r.status),
        pid: r.pid,
        protocol: r.protocol,
      })),
    skills: skls
      .filter((r) => !EXCLUDED_SKILL_SLUGS.has(r.slug))
      .map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        description: r.description,
        version: r.version,
        tags: parseTags(r.tags),
        source: r.source,
        origin:
          r.origin === "platform"
            ? ("platform" as const)
            : r.origin === "project"
              ? ("project" as const)
              : ("user" as const),
      })),
    mcpServers: mcps.map((r) => ({
      id: r.id,
      name: r.name,
      // Snapshot rows saved before the origin split carry kind 'custom'
      // — that badge is 'user' now (operator: ganti badge custom ke user).
      kind: normalizeMcpKind(r.kind, r.origin),
      description: r.description,
      detail: r.detail,
      origin: r.origin === "platform" ? ("platform" as const) : ("user" as const),
    })),
    crons: crns.map((r) => ({
      id: r.id,
      cronId: r.cronId,
      title: r.title,
      enabled: r.enabled === 1,
      schedule: r.schedule,
      scheduleKind: r.scheduleKind,
      owner: r.owner,
      executionKind: r.executionKind,
      mode: r.mode,
      // Legacy rows (before full detail) marked system only via owner.
      isSystem: r.isSystem === 1 || r.owner === "system",
      // Legacy rows carried mode in executionKind.
      isHeartbeat:
        r.isHeartbeat === 1 || r.mode === "heartbeat" || r.executionKind === "heartbeat",
      safetyStopped: r.safetyStopped === 1,
      definitionPath: r.definitionPath,
      timezone: r.timezone,
      timeoutSecs: r.timeoutSecs,
      retryMax: r.retryMax,
      retryOnFailure: r.retryOnFailure === null ? null : r.retryOnFailure === 1,
      lastStatus: r.lastStatus,
      lastRunAtUtc: r.lastRunAtUtc,
      lastSuccessAtUtc: r.lastSuccessAtUtc,
      nextRunAtUtc: r.nextRunAtUtc,
      consecutiveFailures: r.consecutiveFailures,
      queuedRuns: r.queuedRuns,
      runningRuns: r.runningRuns,
      blocked: r.blocked,
      lastError: r.lastError,
    })),
    trash,
    trashError,
    refreshedAt: metaMap.get("refreshed_at") || null,
    agentRefreshedAt: metaMap.get("agent_refreshed_at") || null,
    agentAction: await resolveAgentAction(ctx, metaMap.get("agent_action")),
    scanError: metaMap.get("scan_error") || null,
    scan: scanStateFromMeta(metaMap),
    systemConnectorCount: sysCount ? Number(sysCount) || null : null,
  };
}

const okResponse = z.object({ ok: z.literal(true) });

const controlServiceResponse = z.object({
  ok: z.literal(true),
  name: z.string(),
  verb: z.enum(["enable", "disable", "start", "stop"]),
  status: z.string(),
  enabled: z.string(),
});

const restoreTrashResponse = z.object({
  ok: z.literal(true),
  trashId: z.string(),
  originalPath: z.string(),
  restoredPath: z.string(),
});

const deleteTrashResponse = z.object({
  ok: z.literal(true),
  trashId: z.string(),
  originalPath: z.string(),
});

const importRow = z.object({
  kind: approvalKind,
  item: z.string().min(1).max(2000),
  type: z.string().max(200).default(""),
  scope: z.string().max(2000).default(""),
  method: z.string().max(500).default(""),
  deadline: z.string().max(200).default(""),
  status: approvalStatus.default("pending"),
  note: z.string().max(4000).default(""),
  createdDate: z.string().max(40).default(""),
  decidedAt: z.string().max(80).nullable().default(null),
});

type ImportRow = z.infer<typeof importRow>;

/** Inserts approval rows only when the table is empty. Returns count inserted. */
async function importApprovalRows(ctx: Ctx, rows: ImportRow[]): Promise<number> {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.approvals);
  if ((existing[0]?.n ?? 0) > 0 || rows.length === 0) return 0;
  const now = new Date();
  await db.insert(schema.approvals).values(
    rows.map((r) => ({
      kind: r.kind,
      item: r.item,
      type: r.type,
      scope: r.scope,
      method: r.method,
      deadline: r.deadline,
      status: r.status,
      note: r.note,
      createdDate: r.createdDate,
      decidedAt: r.decidedAt,
      createdAt: now,
      updatedAt: now,
    })),
  );
  return rows.length;
}

/**
 * A scan that has been 'running' longer than this without a snapshot
 * landing is dead (the direct scan normally finishes in seconds; the
 * margin covers a keeper revival of the user manager) — the panel
 * reports it as failed and refreshData may start a fresh scan.
 */
const SCAN_STALE_MS = 3 * 60 * 1000;

/** Scan bookkeeping derived from meta (scan_status / scan_started_at). */
function scanStateFromMeta(metaMap: Map<string, string>): {
  status: "idle" | "running" | "done" | "failed";
  startedAt: string | null;
} {
  const raw = metaMap.get("scan_status") || "";
  const startedAt = metaMap.get("scan_started_at") || null;
  if (raw === "running") {
    const t = startedAt ? new Date(startedAt).getTime() : NaN;
    if (!Number.isNaN(t) && Date.now() - t > SCAN_STALE_MS) {
      return { status: "failed", startedAt };
    }
    return { status: "running", startedAt };
  }
  if (raw === "done" || raw === "failed") return { status: raw, startedAt };
  return { status: "idle", startedAt };
}

/** Upserts one meta key. */
async function setMetaValue(ctx: Ctx, key: string, value: string) {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.meta)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.meta.key, set: { value } });
}

/**
 * The scan snapshot shape — shared by saveScan (the external save
 * entry) and applyScan (the save path refreshData's direct host scan
 * also lands through).
 */
const scanPayload = z.object({
  services: z
    .array(
      z.object({
        name: z.string().min(1).max(300),
        description: z.string().max(1000).default(""),
        execStart: z.string().max(1000).default(""),
        state: z.string().max(300).default(""),
        scope: z.string().max(50).default("user"),
        status: z.string().max(300).default(""),
        user: z.string().max(200).default(""),
        enabled: z.string().max(100).default(""),
      }),
    )
    .max(400),
  hooks: z
    .array(
      z.object({
        hookId: z.string().min(1).max(300),
        enabled: z.boolean().default(false),
        pollIntervalSecs: z.number().int().nullable().default(null),
        scriptPath: z.string().max(1000).default(""),
        delivery: z.string().max(200).default(""),
      }),
    )
    .max(200)
    .optional(),
  ports: z
    .array(
      z.object({
        service: z.string().min(1).max(300),
        port: z.string().max(100).default(""),
        bind: z.string().max(200).default(""),
        status: z.string().max(300).default(""),
        pid: z.string().max(50).default(""),
        protocol: z.string().max(50).default(""),
      }),
    )
    .max(300),
  skills: z
    .array(
      z.object({
        slug: z.string().min(1).max(300),
        name: z.string().max(300).default(""),
        description: z.string().max(2000).default(""),
        version: z.string().max(100).default(""),
        tags: z.array(z.string().max(100)).max(50).default([]),
        source: z.string().max(300).default(""),
        origin: z.enum(["platform", "user", "project"]).default("user"),
      }),
    )
    .max(700),
  mcpServers: z
    .array(
      z.object({
        name: z.string().min(1).max(300),
        kind: z.string().max(100).default("user"),
        description: z.string().max(1000).default(""),
        detail: z.string().max(300).default(""),
        origin: z.enum(["platform", "user"]).default("user"),
      }),
    )
    .max(400),
  crons: z
    .array(
      z.object({
        cronId: z.string().min(1).max(300),
        title: z.string().max(500).default(""),
        enabled: z.boolean().default(false),
        schedule: z.string().max(300).default(""),
        scheduleKind: z.string().max(50).default(""),
        owner: z.string().max(200).default(""),
        executionKind: z.string().max(50).default(""),
      }),
    )
    .max(500)
    .optional(),
  systemConnectorCount: z.number().int().min(0).nullable().default(null),
  scanError: z.string().max(2000).nullable().default(null),
});

type ScanPayload = z.infer<typeof scanPayload>;

/**
 * Saves one scan snapshot: replaces the services/hooks/ports/skills/
 * mcp rows wholesale, stamps refreshed_at + scan_error, and flips the
 * scan bookkeeping to 'done'. Reported services are intersected with
 * the unit files on disk at save time (listUnitFiles): a reported unit
 * with no unit file is dropped, never stored. Also a refresh-path
 * auto-archive check point. Used by saveScan and by refreshData's
 * direct host scan alike.
 */
async function applyScan(ctx: Ctx, args: ScanPayload): Promise<void> {
  // Refresh-path auto-archive check (scan save = refresh check point).
  await autoArchiveStaleTerminal(ctx);
  // Existence gate: never store a service whose unit file is not
  // on disk right now, whatever the scan reported.
  const unitFiles = await ctx.executePrivileged(
    privileged.listUnitFiles,
    {},
  );
  const liveServices = filterServicesToDisk(args.services, unitFiles);
  const db = ctx.db<typeof schema>();
  // Cron guard: a scan whose cron read FAILED (scanError carries a
  // "crons:" note — cron.d unreadable, or zero definitions read, which
  // scanCrons also reports as an error) must not replace the stored
  // cron rows with an empty, owner-less snapshot: the delete AND the
  // insert are both skipped, so the last good rows (owner included)
  // survive until a scan reads the definitions again.
  const cronScanFailed = (args.scanError ?? "")
    .split(";")
    .some((part) => part.trim().startsWith("crons:"));
  // The host scan carries no hooks/crons at all (agent tools own those
  // lists): undefined leaves the stored rows untouched.
  const replaceCrons = args.crons !== undefined && !cronScanFailed;
  const replaceHooks = args.hooks !== undefined;
  const statements: BatchItem<"sqlite">[] = [
    db.delete(schema.services),
    ...(replaceHooks ? [db.delete(schema.hooks)] : []),
    db.delete(schema.ports),
    db.delete(schema.skills),
    db.delete(schema.mcpServers),
    ...(replaceCrons ? [db.delete(schema.crons)] : []),
  ];
  if (liveServices.length > 0) {
    statements.push(
      db.insert(schema.services).values(
        liveServices.map((s) => {
          const status = normalizeServiceStatus(s.status || s.state || "");
          return {
            name: s.name,
            description: s.description,
            execStart: s.execStart,
            state: status,
            scope: s.scope === "system" ? "system" : "user",
            status,
            user: normalizeServiceUser(s.user),
            enabledState: normalizeEnabledState(s.enabled),
          };
        }),
      ),
    );
  }
  if (args.hooks && args.hooks.length > 0) {
    statements.push(
      db.insert(schema.hooks).values(
        args.hooks.map((h) => ({
          hookId: h.hookId,
          enabled: h.enabled ? 1 : 0,
          pollIntervalSecs: h.pollIntervalSecs,
          scriptPath: h.scriptPath,
          delivery: h.delivery,
        })),
      ),
    );
  }
  if (args.ports.length > 0) {
    statements.push(
      db.insert(schema.ports).values(
        args.ports.map((p) => ({
          service: p.service,
          port: p.port,
          bind: p.bind,
          status: normalizePortStatus(p.status),
          note: "",
          pid: p.pid.replace(/[^0-9]/g, ""),
          protocol: p.protocol.trim().toLowerCase(),
        })),
      ),
    );
  }
  const keptSkills = args.skills.filter((s) => !EXCLUDED_SKILL_SLUGS.has(s.slug));
  if (keptSkills.length > 0) {
    statements.push(
      db.insert(schema.skills).values(
        keptSkills.map((s) => ({
          slug: s.slug,
          name: s.name,
          description: s.description,
          version: s.version,
          tags: JSON.stringify(s.tags),
          source: s.source,
          origin: s.origin,
        })),
      ),
    );
  }
  if (args.mcpServers.length > 0) {
    statements.push(
      db.insert(schema.mcpServers).values(
        args.mcpServers.map((m) => ({
          name: m.name,
          kind: normalizeMcpKind(m.kind, m.origin),
          description: m.description,
          detail: m.detail,
          origin: m.origin,
        })),
      ),
    );
  }
  if (replaceCrons && args.crons && args.crons.length > 0) {
    statements.push(
      db.insert(schema.crons).values(
        args.crons.map((c) => ({
          cronId: c.cronId,
          title: c.title,
          enabled: c.enabled ? 1 : 0,
          schedule: c.schedule,
          scheduleKind: c.scheduleKind,
          owner: c.owner,
          executionKind: c.executionKind,
        })),
      ),
    );
  }
  const stamp = new Date().toISOString();
  statements.push(
    db
      .insert(schema.meta)
      .values({ key: "refreshed_at", value: stamp })
      .onConflictDoUpdate({
        target: schema.meta.key,
        set: { value: stamp },
      }),
    db
      .insert(schema.meta)
      .values({ key: "scan_error", value: args.scanError ?? "" })
      .onConflictDoUpdate({
        target: schema.meta.key,
        set: { value: args.scanError ?? "" },
      }),
    // The snapshot landed: the running scan (if any) is done. This
    // is the completion signal the panel's Refresh waits for,
    // alongside the refreshed_at stamp above.
    db
      .insert(schema.meta)
      .values({ key: "scan_status", value: "done" })
      .onConflictDoUpdate({
        target: schema.meta.key,
        set: { value: "done" },
      }),
  );
  if (args.systemConnectorCount !== null) {
    statements.push(
      db
        .insert(schema.meta)
        .values({
          key: "system_connector_count",
          value: String(args.systemConnectorCount),
        })
        .onConflictDoUpdate({
          target: schema.meta.key,
          set: { value: String(args.systemConnectorCount) },
        }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  ctx.invalidateQueries();
}

/**
 * Runs one governance scan RIGHT NOW, synchronously: stamps the scan
 * bookkeeping 'running', collects the snapshot on the host through
 * the privileged scanHost bridge (no agent task — plain file reads +
 * batched systemctl/ss), saves it via applyScan, and returns how long
 * it took. A scan that is already running (and not stale) is shared:
 * its snapshot is seconds away, so the caller just waits for it
 * instead of starting a duplicate. A stale 'running' stamp means the
 * previous scan died without saving — fall through and scan fresh.
 */
async function runDirectScan(
  ctx: Ctx,
): Promise<{ started: boolean; alreadyRunning: boolean; message: string }> {
  const db = ctx.db<typeof schema>();
  const metaRows = await db.select().from(schema.meta);
  const metaMap = new Map(metaRows.map((m) => [m.key, m.value]));
  const current = scanStateFromMeta(metaMap);
  if (current.status === "running") {
    return {
      started: true,
      alreadyRunning: true,
      message: `Scan sebelumnya masih berjalan (dimulai ${current.startedAt ?? "—"}) — snapshotnya dipakai bersama, tidak perlu scan baru.`,
    };
  }
  const startedAtMs = Date.now();
  await setMetaValue(ctx, "scan_status", "running");
  await setMetaValue(ctx, "scan_started_at", new Date(startedAtMs).toISOString());
  try {
    const raw = await ctx.executePrivileged(privileged.scanHost, {});
    await applyScan(ctx, {
      services: raw.services,
      // ss shows no owning process for some live sockets (e.g.
      // tailscaled's userspace sockets): keep the row with the
      // '(no process)' label — the ports schema requires a non-empty
      // service string.
      ports: raw.ports.map((p) => ({
        ...p,
        service: p.service || "(no process)",
      })),
      skills: raw.skills,
      mcpServers: raw.mcpServers,
      systemConnectorCount: raw.systemConnectorCount,
      scanError: raw.scanError,
    });
  } catch (e) {
    await setMetaValue(ctx, "scan_status", "failed");
    return {
      started: false,
      alreadyRunning: false,
      message: `Scan gagal: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const secs = Math.max(1, Math.round((Date.now() - startedAtMs) / 1000));
  return {
    started: true,
    alreadyRunning: false,
    message: `Scan host selesai dalam ${secs} detik — SERVICE, PORT, SKILLS, dan MCP tersimpan dari path yang tercentang.`,
  };
}

/* ---------------- Agent-tool lists (CRON / HOOKS) ----------------
 * Operator, 2026-12-14: menus the agent can list with its own tools are
 * never scanned from hardcoded directories. CRON comes from cron.list
 * (goal-owned and system schedules included — the old cron.d scan missed
 * them) and HOOKS from hooks.list. Refresh wakes the agent with an agent
 * task that calls those tools and saves through saveAgentLists; the
 * periodic HEARTBEAT agent can call saveAgentLists directly with the
 * same tool results. */

const agentCronRow = z.object({
  cronId: z.string().min(1).max(300),
  title: z.string().max(500).default(""),
  enabled: z.boolean().default(false),
  schedule: z.string().max(300).default(""),
  scheduleKind: z.string().max(50).default(""),
  owner: z.string().max(200).default(""),
  executionKind: z.string().max(50).default(""),
  mode: z.string().max(50).default(""),
  isSystem: z.boolean().default(false),
  isHeartbeat: z.boolean().default(false),
  safetyStopped: z.boolean().default(false),
  definitionPath: z.string().max(1000).default(""),
  timezone: z.string().max(100).default(""),
  timeoutSecs: z.number().int().nullable().default(null),
  retryMax: z.number().int().nullable().default(null),
  retryOnFailure: z.boolean().nullable().default(null),
  lastStatus: z.string().max(100).default(""),
  lastRunAtUtc: z.number().int().nullable().default(null),
  lastSuccessAtUtc: z.number().int().nullable().default(null),
  nextRunAtUtc: z.number().int().nullable().default(null),
  consecutiveFailures: z.number().int().nullable().default(null),
  queuedRuns: z.number().int().nullable().default(null),
  runningRuns: z.number().int().nullable().default(null),
  blocked: z.string().max(1000).default(""),
  lastError: z.string().max(2000).default(""),
});
const agentHookRow = z.object({
  hookId: z.string().min(1).max(300),
  enabled: z.boolean().default(false),
  pollIntervalSecs: z.number().int().nullable().default(null),
  scriptPath: z.string().max(1000).default(""),
  delivery: z.string().max(200).default(""),
  scriptTimeoutSecs: z.number().int().nullable().default(null),
  createdAtMs: z.number().int().nullable().default(null),
  updatedAtMs: z.number().int().nullable().default(null),
  logPath: z.string().max(1000).default(""),
  statePath: z.string().max(1000).default(""),
  lastOutcome: z.string().max(100).default(""),
  lastReason: z.string().max(1000).default(""),
  lastRunAtMs: z.number().int().nullable().default(null),
  lastDurationMs: z.number().int().nullable().default(null),
});
type AgentCronRow = z.infer<typeof agentCronRow>;
type AgentHookRow = z.infer<typeof agentHookRow>;

function cronDbRow(c: AgentCronRow) {
  return {
    ...c,
    enabled: c.enabled ? 1 : 0,
    isSystem: c.isSystem ? 1 : 0,
    isHeartbeat: c.isHeartbeat ? 1 : 0,
    safetyStopped: c.safetyStopped ? 1 : 0,
    retryOnFailure: c.retryOnFailure === null ? null : c.retryOnFailure ? 1 : 0,
  };
}
function hookDbRow(h: AgentHookRow) {
  return { ...h, enabled: h.enabled ? 1 : 0 };
}

// Exact tool→row mapping, shared by the refresh task and the hook
// enable/disable task so a toggled row is re-read the same way.
// Body/prompt text and delivery chat ids never enter the panel.
const CRON_ROW_MAPPING =
  "cronId=id, title=title atau \"\" bila null, enabled=enabled, schedule=schedule_key, scheduleKind=bagian schedule_key sebelum \"@\", owner=owner bila ada, selain itu \"system\" bila is_system true, selain itu \"\", mode=mode, isSystem=is_system, isHeartbeat=is_heartbeat, safetyStopped=safety_stopped, definitionPath=path. Dari cron.status: timezone=schedule.timezone, lastStatus=last_status atau \"\", lastRunAtUtc=last_run_at_utc, lastSuccessAtUtc=last_success_at_utc, nextRunAtUtc=next_run_at_utc, consecutiveFailures=consecutive_failures, queuedRuns=queued_runs, runningRuns=running_runs, blocked=\"\" bila blocked null, selain itu alasan blocked itu sebagai teks singkat. Dari cron.view: executionKind=execution.kind, timeoutSecs=timeout_secs, retryMax=retry.max_retries, retryOnFailure=retry.on_failure. lastError: hanya bila last_status bukan \"succeeded\" atau consecutive_failures > 0, panggil cron.runs limit=1 dan pakai error_text run itu (\"\" bila null); selain itu \"\". Angka yang tidak dilaporkan tool = null. JANGAN simpan body task atau chat id delivery.";
const HOOK_ROW_MAPPING =
  "hookId=id, enabled=enabled, pollIntervalSecs=poll_interval_secs, scriptPath=script_path, delivery=delivery.surface atau \"\". Dari hooks.view: scriptTimeoutSecs=hook.script_timeout_secs, createdAtMs=hook.created_at_ms, updatedAtMs=hook.updated_at_ms, logPath=log_path, statePath=state_path. Dari hooks.logs limit=1, entri terakhir: lastOutcome=outcome, lastReason=reason atau \"\", lastRunAtMs=finished_at_ms, lastDurationMs=duration_ms (tanpa entri: \"\"/null). JANGAN simpan prompt hook atau chat id delivery.";

const AGENT_LISTS_TASK = [
  "Perbarui daftar CRON dan HOOKS panel Governance dengan detail lengkap dari agent tools — jangan membaca direktori definisi apa pun, dan jangan mengubah jadwal/hook apa pun (baca saja). Panggilan per baris boleh diparalelkan per batch.",
  `1. Panggil cron.list dengan include_disabled=true. Untuk SETIAP schedule yang dikembalikan (termasuk goal-owned, system, dan heartbeat; jangan menyaring apa pun), panggil cron.status dan cron.view untuk id itu, lalu buat satu baris cron: ${CRON_ROW_MAPPING}`,
  `2. Panggil hooks.list dengan include_disabled=true. Untuk setiap hook, panggil hooks.view dan hooks.logs limit=1, lalu buat satu baris: ${HOOK_ROW_MAPPING}`,
  "3. Simpan kedua daftar lengkap itu lewat action yang diminta, persis seperti dikembalikan tools — tanpa menambah, mengurangi, atau menebak baris. Entri invalid dari tools tidak ikut disimpan. Baris yang status/view/logs-nya gagal dibaca tetap disimpan dengan field dasar dari list dan field detail kosong/null.",
].join("\n");

const AGENT_ACTION_STALE_MS = 15 * 60 * 1000;

/** meta.agent_action JSON → typed action; stale pending reads failed. */
function parseAgentAction(raw: string | undefined): AgentAction | null {
  if (!raw) return null;
  let parsed: AgentAction;
  try {
    parsed = agentActionOut.parse(JSON.parse(raw));
  } catch {
    return null;
  }
  if (parsed.status !== "pending") return parsed;
  const ageMs = Date.now() - new Date(parsed.at).getTime();
  const label = "Hook";
  // Pending without a taskId older than a minute: either a legacy row
  // from before the handle was stored, or spawnTask died mid-flight.
  // Nothing can confirm it and it must not block the next request for
  // the full 15 minutes — fail it now so the operator can retry.
  if (!parsed.taskId && ageMs > 60_000) {
    return {
      ...parsed,
      status: "failed",
      message: `${label} ${parsed.targetId}: agent task permintaan ini tidak tercatat id-nya (spawn sebelum handle disimpan, atau spawn mati di tengah) — tidak ada bukti ia pernah berjalan. Tekan tombolnya lagi; permintaan baru mencatat dan memantau task-nya.`,
    };
  }
  if (ageMs > AGENT_ACTION_STALE_MS) {
    return {
      ...parsed,
      status: "failed",
      message: `${label} ${parsed.targetId}: agent tidak menyimpan hasil dalam 15 menit — keadaan sebenarnya belum terkonfirmasi, tekan Refresh untuk membaca ulang dari agent tools.`,
    };
  }
  return parsed;
}

/**
 * A pending toggle, checked against the real task lifecycle.
 * spawnTask only proves the task was ACCEPTED; the old code threw the
 * handle away, so a task that failed, was refused, or ended without
 * calling saveAgentToggleResult left the panel claiming "agent sedang
 * menjalankannya" until the 15-minute stale read, with the reason
 * nowhere. Now every read of a pending action asks ctx.agent.status:
 * queued/running is surfaced as-is, a terminal task that never saved
 * its result becomes failed WITH the runtime's reason, persisted so
 * the pending gate clears and the banner is stable.
 */
async function resolveAgentAction(
  ctx: Ctx,
  raw: string | undefined,
): Promise<AgentAction | null> {
  const parsed = parseAgentAction(raw);
  if (!parsed || parsed.status !== "pending" || !parsed.taskId) {
    // Persist a derived failure (legacy/stale) so it stops gating.
    if (parsed?.status === "failed" && raw && !raw.includes('"status":"failed"'))
      await setAgentAction(ctx, parsed);
    return parsed;
  }
  let st: Awaited<ReturnType<Ctx["agent"]["status"]>>;
  try {
    st = await ctx.agent.status(parsed.taskId);
  } catch {
    return parsed; // status lane down — keep pending, stale read still applies
  }
  if (st.status === "queued" || st.status === "running") {
    return { ...parsed, taskStatus: st.status };
  }
  if (st.returnContractStatus === "satisfied") {
    // The save landed between our meta read and the status call —
    // re-read instead of overwriting a real done/failed with ours.
    const db = ctx.db<typeof schema>();
    const [row] = await db
      .select()
      .from(schema.meta)
      .where(eq(schema.meta.key, "agent_action"));
    return parseAgentAction(row?.value) ?? parsed;
  }
  const label = "Hook";
  const reason = (
    st.failureReason ||
    st.finalResponse ||
    st.statusMessage ||
    ""
  ).slice(0, 600);
  const failed: AgentAction = {
    ...parsed,
    status: "failed",
    taskStatus: st.status,
    message:
      st.status === "not_found"
        ? `${label} ${parsed.targetId}: agent task ${parsed.taskId} tidak ditemukan lagi di runtime (restart?) dan tidak menyimpan hasil — keadaan belum terkonfirmasi, tekan Refresh lalu coba lagi.`
        : `${label} ${parsed.targetId}: agent task berakhir ${st.status}${st.returnContractStatus ? ` (hasil: ${st.returnContractStatus})` : ""} tanpa menyimpan hasil toggle${reason ? ` — ${reason}` : ""}. Keadaan sebenarnya belum terkonfirmasi; tekan Refresh untuk membaca ulang dari agent tools.`,
    at: new Date().toISOString(),
  };
  await setAgentAction(ctx, failed);
  return failed;
}

async function setAgentAction(ctx: Ctx, action: AgentAction): Promise<void> {
  const db = ctx.db<typeof schema>();
  const value = JSON.stringify(action);
  await db
    .insert(schema.meta)
    .values({ key: "agent_action", value })
    .onConflictDoUpdate({ target: schema.meta.key, set: { value } });
}

/** Wakes the user's agent to refresh CRON/HOOKS from its own tools. */
async function spawnAgentListsTask(ctx: Ctx): Promise<string> {
  const res = await ctx.agent.spawnTask(AGENT_LISTS_TASK, {
    expectsAction: "saveAgentLists",
    dedupeKey: "governance-agent-lists",
  });
  return res.ok
    ? " CRON dan HOOKS sedang diperbarui agent dari cron.list / hooks.list — tampil begitu agent selesai."
    : ` Agent task untuk CRON/HOOKS gagal dimulai (${res.error}) — daftar CRON/HOOKS lama tetap tampil.`;
}

/* ---------------- Scan path checklist schemas ---------------- */

const scanPathRow = <T extends z.ZodType>(origin: T) =>
  z.object({
    path: z.string().trim().min(1).max(1024),
    origin,
    enabled: z.boolean(),
  });
const scanPathsOut = z.object({
  services: z.array(scanPathRow(z.enum(["user", "system"]))).max(100),
  skills: z
    .array(scanPathRow(z.enum(["user", "project", "platform"])))
    .max(100),
  mcp: z.array(scanPathRow(z.enum(["user", "platform"]))).max(100),
});

// ---------- File Manager (fm*) action schemas ----------

const fmPathArg = z.string().max(1024);

const fmEntrySchema = z.object({
  name: z.string(),
  kind: z.enum(["dir", "file"]),
  size: z.number(),
  mtimeMs: z.number(),
  category: z.string(),
  secret: z.boolean(),
});

const fmReadFileResponse = z.object({
  name: z.string(),
  size: z.number(),
  mtimeMs: z.number(),
  category: z.string(),
  mimeType: z.string(),
  encoding: z.enum(["text", "base64", "none"]),
  content: z.string(),
  tooLarge: z.boolean(),
  truncated: z.boolean(),
  secret: z.boolean(),
});

const fmOkResponse = z.object({ ok: z.literal(true) });

export const Actions = {
  getState: defineAction({
    description:
      "Returns the full governance state: approvals plus the latest scanned snapshots of services, hooks, ports, skills, MCP servers (host scan of the enabled scan-path checklist) and cron jobs + hooks (saved from the agent tools cron.list / hooks.list; agentRefreshedAt stamps that lane), plus the VM trash entries read live from ~/.local/share/Trash/hatch (trashId, originalPath, deletion/expiry dates, status active/restored/expired). The services list is additionally intersected with the unit files that exist on disk right now (listUnitFiles), so a service whose unit file was deleted never appears, even when the last completed scan still lists it. A trash read failure returns trash=[] with trashError set instead of failing the whole state.",
    request: z.object({}),
    response: stateResponse,
    privileged: [privileged.listUnitFiles, privileged.listTrash],
    async handler(ctx) {
      return loadState(ctx);
    },
  }),

  importApprovals: defineAction({
    description:
      "One-time import of approval rows (from ~/APPROVALS.md). Inserts only when the approvals table is still empty; never overwrites panel decisions.",
    request: z.object({
      rows: z.array(importRow).max(500),
    }),
    response: z.object({ imported: z.number(), skipped: z.boolean() }),
    async handler(ctx, args) {
      const imported = await importApprovalRows(ctx, args.rows);
      if (imported > 0) ctx.invalidateQueries();
      return { imported, skipped: imported === 0 && args.rows.length > 0 };
    },
  }),

  bootstrap: defineAction({
    description:
      "First-load bootstrap: imports the APPROVALS.md approval rows (only when the table is empty) and runs a direct host scan so every section is populated.",
    request: z.object({
      rows: z.array(importRow).max(500),
    }),
    response: z.object({
      imported: z.number(),
      scanStarted: z.boolean(),
      message: z.string(),
    }),
    privileged: [privileged.scanHost, privileged.listUnitFiles],
    async handler(ctx, args) {
      const imported = await importApprovalRows(ctx, args.rows);
      const scan = await runDirectScan(ctx);
      if (imported > 0) ctx.invalidateQueries();
      return { imported, scanStarted: scan.started, message: scan.message };
    },
  }),

  addApproval: defineAction({
    description:
      "Adds a new pending approval proposal from the panel. Deadline defaults to 7 days after the creation date; an explicit deadline earlier than that is rejected.",
    request: z.object({
      kind: approvalKind.default("proposal"),
      item: z.string().trim().min(1).max(2000),
      type: z.string().trim().max(200).default(""),
      scope: z.string().trim().max(2000).default(""),
      method: z.string().trim().max(500).default(""),
      deadline: z.string().trim().max(200).default(""),
      note: z.string().trim().max(4000).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const stamp = jakartaStamp(now);
      const createdDate = stamp.slice(0, 10);
      // Deadline rule: default = created + 7 days; an explicit deadline may
      // not be earlier than created + 7 days.
      const minDeadline = addDays(createdDate, MIN_DEADLINE_DAYS);
      let deadline = args.deadline;
      if (!deadline) {
        deadline = minDeadline;
      } else {
        const parsed = parseDatePart(deadline);
        if (parsed && parsed < minDeadline) {
          throw new Error(
            `Deadline terlalu dekat: paling awal ${minDeadline} (minimal ${MIN_DEADLINE_DAYS} hari setelah tanggal dibuat).`,
          );
        }
      }
      const result = await db
        .insert(schema.approvals)
        .values({
          kind: args.kind,
          item: args.item,
          type: args.type,
          scope: args.scope,
          method: args.method,
          deadline,
          note: args.note,
          status: "pending",
          createdDate,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: schema.approvals.id });
      const inserted = result[0];
      if (!inserted) throw new Error("addApproval: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  decideApprovals: defineAction({
    description:
      "Approves or declines the selected approval rows (multi-select), stamping the decision time and optionally setting the operator note on each. Lifecycle is enforced server-side: APPROVE only transitions rows currently PENDING (and not archived); DECLINE only transitions rows currently PENDING or APPROVED (and not archived). All other rows (terminal, already decided the other way, archived) are skipped and counted in `skipped` — no path can jump a row past a lifecycle step.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(200),
      decision: z.enum(["approved", "declined"]),
      note: z.string().trim().max(4000).optional(),
    }),
    response: z.object({ updated: z.number(), skipped: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          id: schema.approvals.id,
          status: schema.approvals.status,
          archived: schema.approvals.archived,
        })
        .from(schema.approvals)
        .where(inArray(schema.approvals.id, args.ids));
      const eligible = rows
        .filter((r) => {
          if (r.archived === 1) return false;
          if (args.decision === "approved") return r.status === "pending";
          return r.status === "pending" || r.status === "approved";
        })
        .map((r) => r.id);
      const skipped = args.ids.length - eligible.length;
      if (eligible.length === 0) return { updated: 0, skipped };
      const now = new Date();
      const values: {
        status: "approved" | "declined";
        decidedAt: string;
        updatedAt: Date;
        note?: string;
      } = {
        status: args.decision,
        decidedAt: jakartaStamp(now),
        updatedAt: now,
      };
      if (args.note !== undefined && args.note !== "") values.note = args.note;
      const result = await db
        .update(schema.approvals)
        .set(values)
        .where(inArray(schema.approvals.id, eligible))
        .returning({ id: schema.approvals.id });
      ctx.invalidateQueries();
      return { updated: result.length, skipped };
    },
  }),

  markExecuted: defineAction({
    description:
      "Marks selected approval rows as executed. Lifecycle is enforced server-side: only rows currently APPROVED (and not archived) transition — a PENDING row can never jump straight to EXECUTED. All other rows are skipped and counted in `skipped`.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(200),
    }),
    response: z.object({ updated: z.number(), skipped: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          id: schema.approvals.id,
          status: schema.approvals.status,
          archived: schema.approvals.archived,
        })
        .from(schema.approvals)
        .where(inArray(schema.approvals.id, args.ids));
      const eligible = rows
        .filter((r) => r.archived !== 1 && r.status === "approved")
        .map((r) => r.id);
      const skipped = args.ids.length - eligible.length;
      if (eligible.length === 0) return { updated: 0, skipped };
      const result = await db
        .update(schema.approvals)
        .set({ status: "executed", updatedAt: new Date() })
        .where(inArray(schema.approvals.id, eligible))
        .returning({ id: schema.approvals.id });
      ctx.invalidateQueries();
      return { updated: result.length, skipped };
    },
  }),

  returnToPending: defineAction({
    description:
      "Sends selected APPROVED approval rows back to PENDING when execution is stuck (e.g. operator browser share dropped, credentials needed, resource unavailable), stamping the mandatory reason into the row note and clearing the decision stamp. Only rows currently APPROVED (and not archived) transition; others are skipped and counted in `skipped`. PENDING is not terminal — the row can be approved again later. Callable by the panel.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(200),
      note: z.string().trim().min(1).max(4000),
    }),
    response: z.object({ updated: z.number(), skipped: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          id: schema.approvals.id,
          status: schema.approvals.status,
          archived: schema.approvals.archived,
        })
        .from(schema.approvals)
        .where(inArray(schema.approvals.id, args.ids));
      const eligible = rows
        .filter((r) => r.archived !== 1 && r.status === "approved")
        .map((r) => r.id);
      const skipped = args.ids.length - eligible.length;
      if (eligible.length === 0) return { updated: 0, skipped };
      const result = await db
        .update(schema.approvals)
        .set({
          status: "pending",
          decidedAt: null,
          note: args.note,
          updatedAt: new Date(),
        })
        .where(inArray(schema.approvals.id, eligible))
        .returning({ id: schema.approvals.id });
      ctx.invalidateQueries();
      return { updated: result.length, skipped };
    },
  }),

  reopenApprovals: defineAction({
    description:
      "Reopens selected expired approval rows from the DEADLINE list: only open rows (pending/approved, not archived) whose deadline has passed are eligible; terminal rows never qualify. Reopening sets the row back to PENDING, clears the decision stamp, and gives it a fresh deadline extendDays (min 7) from today. Others are skipped and counted in `skipped`.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(200),
      extendDays: z.number().int().min(MIN_DEADLINE_DAYS).max(365).default(MIN_DEADLINE_DAYS),
    }),
    response: z.object({
      updated: z.number(),
      skipped: z.number(),
      deadline: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const newDeadline = addDays(jakartaToday(), args.extendDays);
      const rows = await db
        .select({
          id: schema.approvals.id,
          status: schema.approvals.status,
          archived: schema.approvals.archived,
          createdDate: schema.approvals.createdDate,
          deadline: schema.approvals.deadline,
        })
        .from(schema.approvals)
        .where(inArray(schema.approvals.id, args.ids));
      const eligible = rows
        .filter((r) => r.archived !== 1 && deadlineInfo(r).expired)
        .map((r) => r.id);
      const skipped = args.ids.length - eligible.length;
      if (eligible.length === 0) return { updated: 0, skipped, deadline: newDeadline };
      const result = await db
        .update(schema.approvals)
        .set({
          status: "pending",
          decidedAt: null,
          deadline: newDeadline,
          updatedAt: new Date(),
        })
        .where(inArray(schema.approvals.id, eligible))
        .returning({ id: schema.approvals.id });
      ctx.invalidateQueries();
      return { updated: result.length, skipped, deadline: newDeadline };
    },
  }),

  archiveApprovals: defineAction({
    description:
      "Archives selected approval rows. Only terminal statuses can be archived: executed and declined. Approved (not yet executed) and pending rows are skipped and counted in `skipped`. Archiving keeps the final status on the row and stamps archived_at.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(200),
    }),
    response: z.object({ updated: z.number(), skipped: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          id: schema.approvals.id,
          status: schema.approvals.status,
          archived: schema.approvals.archived,
        })
        .from(schema.approvals)
        .where(inArray(schema.approvals.id, args.ids));
      const eligible = rows
        .filter((r) => r.archived !== 1 && isTerminal(r.status))
        .map((r) => r.id);
      const skipped = args.ids.length - eligible.length;
      if (eligible.length === 0) return { updated: 0, skipped };
      const now = new Date();
      const result = await db
        .update(schema.approvals)
        .set({ archived: 1, archivedAt: jakartaStamp(now), updatedAt: now })
        .where(inArray(schema.approvals.id, eligible))
        .returning({ id: schema.approvals.id });
      ctx.invalidateQueries();
      return { updated: result.length, skipped };
    },
  }),

  unarchiveApprovals: defineAction({
    description:
      "Restores selected archived approval rows back to the active list (clears the archived flag and stamp).",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(200),
    }),
    response: z.object({ updated: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await db
        .update(schema.approvals)
        .set({ archived: 0, archivedAt: null, updatedAt: new Date() })
        .where(inArray(schema.approvals.id, args.ids))
        .returning({ id: schema.approvals.id });
      ctx.invalidateQueries();
      return { updated: result.length };
    },
  }),

  pruneApprovals: defineAction({
    description:
      "Permanently deletes selected approval rows (prune). Only archived rows can be pruned; non-archived ids are skipped and counted in `skipped`. This is irreversible.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(500),
    }),
    response: z.object({ deleted: z.number(), skipped: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ id: schema.approvals.id, archived: schema.approvals.archived })
        .from(schema.approvals)
        .where(inArray(schema.approvals.id, args.ids));
      const eligible = rows.filter((r) => r.archived === 1).map((r) => r.id);
      const skipped = args.ids.length - eligible.length;
      if (eligible.length === 0) return { deleted: 0, skipped };
      const result = await db
        .delete(schema.approvals)
        .where(inArray(schema.approvals.id, eligible))
        .returning({ id: schema.approvals.id });
      ctx.invalidateQueries();
      return { deleted: result.length, skipped };
    },
  }),

  autoArchiveCheck: defineAction({
    description:
      "Runs the auto-archive sweep: approval rows in a terminal status (EXECUTED or DECLINED) with no action for 7 days or more (no status change, note edit, or other interaction — measured from updatedAt) are moved to ARCHIVED automatically. Rows idle less than 7 days stay in EXECUTED/DECLINED. The same sweep also runs on every getState load and on the refresh path (saveScan). Archived rows can still be restored via unarchiveApprovals. Returns how many rows were archived by this run.",
    request: z.object({}),
    response: z.object({ archived: z.number() }),
    async handler(ctx) {
      const archived = await autoArchiveStaleTerminal(ctx);
      if (archived > 0) ctx.invalidateQueries();
      return { archived };
    },
  }),

  updateApprovalNote: defineAction({
    description: "Sets the operator note/reason on one approval row.",
    request: z.object({
      id: z.number().int().positive(),
      note: z.string().trim().max(4000),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.approvals)
        .set({ note: args.note, updatedAt: new Date() })
        .where(eq(schema.approvals.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  refreshData: defineAction({
    description:
      "Refreshes the whole panel in two lanes. Host lane, synchronous: the privileged scanHost bridge scans SERVICE, PORT (live ss), SKILLS and MCP from the ENABLED rows of the scan-path checklist (scan-paths.json, edited in the SCAN PATHS menu — no hardcoded directories) and saves the snapshot before returning, in seconds. Agent lane: unless agentLists=false, an agent task wakes the user's agent to list CRON with cron.list and HOOKS with hooks.list (include_disabled, goal-owned/system/heartbeat included) and save them through saveAgentLists — those menus are never scanned from definition directories. Scan bookkeeping lives in meta (scan_status/scan_started_at); a 'running' scan older than 3 minutes counts as failed. Approvals are never touched by the snapshot, but the refresh is an auto-archive check point.",
    request: z.object({
      // false = host scan only (no agent task); the panel Refresh
      // button always refreshes both lanes.
      agentLists: z.boolean().default(true),
    }),
    response: z.object({
      started: z.boolean(),
      alreadyRunning: z.boolean(),
      message: z.string(),
    }),
    privileged: [privileged.scanHost, privileged.listUnitFiles],
    async handler(ctx, args) {
      const scan = await runDirectScan(ctx);
      if (!scan.started || !args.agentLists) return scan;
      return { ...scan, message: scan.message + (await spawnAgentListsTask(ctx)) };
    },
  }),

  saveAgentLists: defineAction({
    description:
      "Saves the full CRON and HOOKS detail exactly as the agent tools returned it. Crons: cron.list (include_disabled=true; goal-owned, system and heartbeat included, nothing filtered) plus cron.status and cron.view per id — schedule/owner/mode/isSystem/isHeartbeat/safetyStopped/definitionPath, timezone, executionKind=execution.kind, timeoutSecs, retryMax/retryOnFailure, lastStatus, last/next/success run epoch seconds, consecutiveFailures, queued/running runs, blocked, and lastError from cron.runs limit=1 only when the last run failed; never the task body or delivery chat ids. Hooks: hooks.list plus hooks.view and hooks.logs limit=1 per hook — poll/script/delivery, scriptTimeoutSecs, created/updated ms, log/state paths, last outcome/reason/time/duration; never the prompt. Replaces both tables wholesale and stamps agent_refreshed_at. Called by the refresh agent task, and directly by the periodic HEARTBEAT agent with the same tool results.",
    request: z.object({
      crons: z.array(agentCronRow).max(500),
      hooks: z.array(agentHookRow).max(200),
    }),
    response: z.object({
      saved: z.literal(true),
      crons: z.number(),
      hooks: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const stamp = new Date().toISOString();
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.crons),
        db.delete(schema.hooks),
      ];
      if (args.crons.length > 0)
        statements.push(
          db.insert(schema.crons).values(
            args.crons.map(cronDbRow),
          ),
        );
      if (args.hooks.length > 0)
        statements.push(
          db.insert(schema.hooks).values(
            args.hooks.map(hookDbRow),
          ),
        );
      statements.push(
        db
          .insert(schema.meta)
          .values({ key: "agent_refreshed_at", value: stamp })
          .onConflictDoUpdate({
            target: schema.meta.key,
            set: { value: stamp },
          }),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        saved: true as const,
        crons: args.crons.length,
        hooks: args.hooks.length,
      };
    },
  }),

  setAgentEnabled: defineAction({
    description:
      "The ONLY action the panel offers on agent-tool rows: enable or disable one HOOK. CRON deliberately has no action — cron mutation from a Space agent task is not supported (the runtime refuses it, 'execution has no durable presentation chat owner', even with the Main chat_id sent explicitly in delivery; proven 2026-12-14), so crons are view-only here and toggled from the main chat. The hook row must already be in the stored agent-tool list. Wakes the user's agent with an agent task that runs exactly hooks.enable/hooks.disable for that one id, re-reads the row from the tools, and saves the real result through saveAgentToggleResult; the panel never guesses the new state. One request at a time (meta.agent_action pending).",
    request: z.object({
      kind: z.enum(["hook"]),
      targetId: z.string().min(1).max(300),
      enabled: z.boolean(),
    }),
    response: z.object({ started: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const label = "Hook";
      const [row] = await db
        .select()
        .from(schema.hooks)
        .where(eq(schema.hooks.hookId, args.targetId));
      if (!row)
        throw new Error(`Hook ${args.targetId} tidak ada di daftar panel — tekan Refresh dulu.`);
      const current = row.enabled === 1;
      if (current === args.enabled) {
        return {
          started: false,
          message: `${label} ${args.targetId} sudah ${args.enabled ? "ENABLED" : "DISABLED"} di daftar terakhir agent.`,
        };
      }
      const [pendingRow] = await db
        .select()
        .from(schema.meta)
        .where(eq(schema.meta.key, "agent_action"));
      // Resolve against the real task lifecycle first: a dead task
      // must not gate new requests until the 15-minute stale read.
      const pending = await resolveAgentAction(ctx, pendingRow?.value);
      if (pending?.status === "pending") {
        throw new Error(
          `Aksi agent lain masih berjalan (${pending.kind} ${pending.targetId}${pending.taskStatus ? `, task ${pending.taskStatus}` : ""}) — tunggu hasilnya masuk dulu.`,
        );
      }
      const verb = args.enabled ? "enable" : "disable";
      const toolCall = `${args.enabled ? "hooks.enable" : "hooks.disable"} dengan id=${JSON.stringify(args.targetId)}`;
      const reread = `baca ulang barisnya saja: hooks.list include_disabled=true (ambil id itu), hooks.view, dan hooks.logs limit=1, lalu buat baris hook lengkap: ${HOOK_ROW_MAPPING} Simpan lewat action yang diminta dengan kind="hook", targetId=${JSON.stringify(args.targetId)}, ok=true, message singkat hasilnya, dan hook=baris itu.`;
      const task = [
        `Panel Governance meminta SATU aksi persis: ${verb} hook ${JSON.stringify(args.targetId)}. Ini permintaan operator dari panelnya sendiri.`,
        `1. Jalankan ${toolCall}. Jangan melakukan aksi lain apa pun: tidak ada edit, hapus, atau menyentuh hook/cron lain.`,
        `2. Bila berhasil, ${reread}`,
        `3. Bila tool menolak atau gagal, jangan coba jalan lain — simpan lewat action yang diminta dengan kind="hook", targetId=${JSON.stringify(args.targetId)}, ok=false, dan message berisi pesan kegagalan tool apa adanya (ringkas).`,
      ].join("\n");
      const pendingAction: AgentAction = {
        kind: args.kind,
        targetId: args.targetId,
        enabled: args.enabled,
        status: "pending",
        message: `${label} ${args.targetId}: ${verb} diminta — agent sedang menjalankannya lewat agent tools.`,
        at: new Date().toISOString(),
        taskId: null,
        taskStatus: null,
      };
      await setAgentAction(ctx, pendingAction);
      // NO dedupeKey here, deliberately. The old constant
      // "governance-agent-toggle" made the daemon return the EXISTING
      // handle while a matching task was active OR RECENTLY TERMINAL
      // (SDK contract) — so a toggle pressed after an earlier one
      // finished could be accepted with ok:true and never run at all.
      // The pending gate above is the single-flight; allowParallel
      // also drops exact-message single-flight for a retry of the
      // same request. A spawn that throws (not just ok:false) is
      // recorded failed too — before, it left the pending row behind
      // claiming the agent was on it.
      let res: Awaited<ReturnType<Ctx["agent"]["spawnTask"]>>;
      try {
        res = await ctx.agent.spawnTask(task, {
          expectsAction: "saveAgentToggleResult",
          allowParallel: true,
        });
      } catch (e) {
        res = {
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
      if (!res.ok) {
        await setAgentAction(ctx, {
          ...pendingAction,
          status: "failed",
          message: `${label} ${args.targetId}: agent task gagal dimulai (${res.error}).`,
          at: new Date().toISOString(),
        });
        ctx.invalidateQueries();
        throw new Error(`Agent task gagal dimulai (${res.error}).`);
      }
      // Keep the handle: every later read checks ctx.agent.status
      // (resolveAgentAction), so queued/running/failed/unsatisfied
      // is visible with the runtime's reason instead of a blind
      // "sedang menjalankannya".
      await setAgentAction(ctx, { ...pendingAction, taskId: res.taskId });
      ctx.invalidateQueries();
      return {
        started: true,
        message: `${label} ${args.targetId}: ${verb} diminta — agent task ${res.taskId} diterima runtime, baris berubah begitu hasil nyatanya disimpan.`,
      };
    },
  }),

  saveAgentToggleResult: defineAction({
    description:
      "Saves the real result of one panel HOOK enable/disable request, called by the agent task setAgentEnabled woke (CRON has no panel action — not supported from a Space agent task). ok=true must carry the re-read hook row (hooks.list+view+logs, same mapping as saveAgentLists) and that row replaces the stored one; ok=false carries the tool failure message and changes no row. Either way meta.agent_action is stamped done/failed so the panel banner shows what actually happened.",
    request: z.object({
      kind: z.enum(["hook"]),
      targetId: z.string().min(1).max(300),
      ok: z.boolean(),
      message: z.string().min(1).max(2000),
      hook: agentHookRow.optional(),
    }),
    response: z.object({ saved: z.literal(true) }),
    async handler(ctx, args): Promise<{ saved: true }> {
      const db = ctx.db<typeof schema>();
      const [pendingRow] = await db
        .select()
        .from(schema.meta)
        .where(eq(schema.meta.key, "agent_action"));
      const pending = parseAgentAction(pendingRow?.value);
      if (args.ok) {
        if (!args.hook || args.hook.hookId !== args.targetId)
          throw new Error("ok=true untuk hook wajib membawa baris hook hasil baca ulang dengan hookId yang sama.");
        await db
          .update(schema.hooks)
          .set(hookDbRow(args.hook))
          .where(eq(schema.hooks.hookId, args.targetId));
      }
      await setAgentAction(ctx, {
        kind: args.kind,
        targetId: args.targetId,
        enabled: args.hook?.enabled ?? pending?.enabled ?? false,
        status: args.ok ? "done" : "failed",
        message: args.message,
        at: new Date().toISOString(),
        taskId: pending?.taskId ?? null,
        taskStatus: "completed",
      });
      ctx.invalidateQueries();
      return { saved: true };
    },
  }),

  getScanPaths: defineAction({
    description:
      "Returns the scan-path checklist (scan-paths.json): the default-plus-user path list per host-scanned category (services, skills, mcp), each row {path, origin, enabled}. Categories the file does not declare yet show their defaults. CRON/HOOKS are not here — they come from cron.list / hooks.list.",
    request: z.object({}),
    response: z.object({ paths: scanPathsOut, file: z.string() }),
    privileged: [privileged.readScanPaths],
    async handler(ctx) {
      const res = await ctx.executePrivileged(privileged.readScanPaths, {});
      return { paths: scanPathsOut.parse(res.paths), file: res.file };
    },
  }),

  saveScanPaths: defineAction({
    description:
      "Saves the whole scan-path checklist to scan-paths.json (checked/unchecked default paths plus user-added paths per category: services origin user|system, skills user|project|platform, mcp user|platform; paths start with ~/ or /). The next host scan reads enabled rows only. Invalid or duplicate rows are refused with a clear error and nothing is saved.",
    request: z.object({ paths: scanPathsOut }),
    response: z.object({ paths: scanPathsOut, file: z.string() }),
    privileged: [privileged.writeScanPaths],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.writeScanPaths, {
        paths: args.paths,
      });
      if (res.error) throw new Error(res.error);
      ctx.invalidateQueries();
      return { paths: scanPathsOut.parse(res.paths), file: res.file };
    },
  }),

  controlService: defineAction({
    description:
      "Runs ONE service control verb (enable/disable/start/stop) on a service that is ALREADY in the panel's scanned services list: the name is validated against the snapshot table and the scope is taken from the scanned row, never from the caller, so arbitrary unit names are refused. scope=system runs `systemctl <verb> <name>.service`; scope=user runs `systemctl --user <verb> <name>.service` — both on the VM through the privileged bridge. After the verb, the unit's is-active/is-enabled state is re-read on the host and written back into the snapshot row, so the panel shows the new enabled/active state without a manual reload or a full scan. When the user manager (user@0) is down, the bridge first runs the host user-manager keeper (/usr/local/sbin/user-manager-keeper.sh — also run every minute by a systemd timer on the box) to revive it and only fails with a clear 'user manager is down' error when the manager is still down after the keeper ran.",
    request: z.object({
      name: z.string().min(1).max(300),
      verb: z.enum(["enable", "disable", "start", "stop"]),
    }),
    response: controlServiceResponse,
    privileged: [privileged.runSystemctl],
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof controlServiceResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.services)
        .where(eq(schema.services.name, args.name));
      const row = rows[0];
      if (!row) {
        throw new Error(
          `Service "${args.name}" tidak ada di daftar service hasil scan panel — kontrol hanya berlaku untuk service yang sudah ter-scan.`,
        );
      }
      const scope =
        row.scope === "system" ? ("system" as const) : ("user" as const);
      const res = await ctx.executePrivileged(privileged.runSystemctl, {
        scope,
        verb: args.verb,
        unit: row.name,
      });
      if (res.userManagerDown) {
        throw new Error(
          "User manager (user@0) sedang down dan keeper gagal menghidupkannya kembali — kontrol service scope user tidak bisa dijalankan sampai user manager aktif lagi.",
        );
      }
      // The bridge re-read the unit's live state after the verb; write it
      // back into the snapshot row (even when the verb failed, so the row
      // reflects reality) before surfacing any error.
      const status = normalizeServiceStatus(res.status);
      const enabled = normalizeEnabledState(res.enabled);
      if (res.status || res.enabled) {
        await db
          .update(schema.services)
          .set({ status, state: status, enabledState: enabled })
          .where(eq(schema.services.id, row.id));
      }
      if (!res.ok) {
        ctx.invalidateQueries();
        throw new Error(
          res.error || `systemctl ${args.verb} ${row.name}.service gagal.`,
        );
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        name: row.name,
        verb: args.verb,
        status,
        enabled,
      };
    },
  }),

  restoreTrash: defineAction({
    description:
      "Restores ONE active VM trash entry (by trashId, as listed in getState.trash) back to its original_path through the privileged bridge: the payload moves out of ~/.local/share/Trash/hatch/<trashId>/files/ to the original location, renaming the destination with a '-restored' suffix when something already exists there (never overwriting), and the entry's .trashinfo is stamped status='restored' with restored_at/restored_path. Only status='active' entries can be restored; restored/expired entries and malformed or unknown trash_ids are refused with a clear error.",
    request: z.object({
      trashId: z.string().min(1).max(100),
    }),
    response: restoreTrashResponse,
    privileged: [privileged.restoreTrash],
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof restoreTrashResponse>> {
      const res = await ctx.executePrivileged(privileged.restoreTrash, {
        trashId: args.trashId,
      });
      if (!res.ok) {
        throw new Error(res.error || `Restore trash ${args.trashId} gagal.`);
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        trashId: args.trashId,
        originalPath: res.originalPath,
        restoredPath: res.restoredPath,
      };
    },
  }),

  deleteTrash: defineAction({
    description:
      "Permanently deletes ONE VM trash entry (by trashId, as listed in getState.trash) through the privileged bridge: the whole ~/.local/share/Trash/hatch/<trashId>/ directory — payload and .trashinfo — is removed from disk and cannot be recovered. Works for active, restored, and expired entries; malformed or unknown trash_ids are refused with a clear error. This is the destructive counterpart of restoreTrash; the panel confirms with the original path shown before calling it.",
    request: z.object({
      trashId: z.string().min(1).max(100),
    }),
    response: deleteTrashResponse,
    privileged: [privileged.deleteTrash],
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof deleteTrashResponse>> {
      const res = await ctx.executePrivileged(privileged.deleteTrash, {
        trashId: args.trashId,
      });
      if (!res.ok) {
        throw new Error(
          res.error || `Hapus permanen trash ${args.trashId} gagal.`,
        );
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        trashId: args.trashId,
        originalPath: res.originalPath,
      };
    },
  }),

  saveScan: defineAction({
    description:
      "Saves one scan snapshot: replaces services, hooks, ports, skills, MCP and cron rows, stamps refreshed_at, and marks the scan bookkeeping 'done' (meta scan_status) so the panel's Refresh can see the scan completed. Reported services are intersected with the unit files on disk at save time (listUnitFiles): a reported unit with no unit file in the enabled SERVICE checklist dirs is dropped, never stored. hooks/crons are optional: omitted, the stored agent-tool lists (cron.list / hooks.list via saveAgentLists) stay untouched. External save entry for any caller that already collects a snapshot itself.",
    request: scanPayload,
    response: z.object({ saved: z.literal(true) }),
    privileged: [privileged.listUnitFiles],
    async handler(ctx, args) {
      await applyScan(ctx, args);
      return { saved: true as const };
    },
  }),

  fmListDir: defineAction({
    description:
      "File Manager tab: lists one directory of the VM home (/home/hatch) — names, kinds, sizes, mtimes, preview categories. Path is root-relative; empty string is the root.",
    request: z.object({
      path: fmPathArg,
      showHidden: z.boolean().default(false),
    }),
    response: z.object({
      path: z.string(),
      entries: z.array(fmEntrySchema),
    }),
    privileged: [privileged.fmListDir],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmListDir, {
        path: args.path,
        showHidden: args.showHidden,
      });
      if (res.error) throw new Error(res.error);
      return { path: res.path, entries: res.entries };
    },
  }),

  fmStatPath: defineAction({
    description:
      "File Manager tab: resolves a root-relative path to dir/file/missing with metadata — used by the go-to-path bar to decide whether to navigate or preview.",
    request: z.object({ path: fmPathArg }),
    response: z.object({
      kind: z.enum(["dir", "file", "missing"]),
      name: z.string(),
      size: z.number(),
      mtimeMs: z.number(),
      category: z.string(),
      secret: z.boolean(),
    }),
    privileged: [privileged.fmStatPath],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmStatPath, {
        path: args.path,
      });
      if (res.error) throw new Error(res.error);
      return {
        kind: res.kind,
        name: res.name,
        size: res.size,
        mtimeMs: res.mtimeMs,
        category: res.category,
        secret: res.secret,
      };
    },
  }),

  fmPreviewFile: defineAction({
    description:
      "File Manager tab: reads a file for inline preview. Size is the only gate: every non-media file at or under the 512 KB preview limit is reviewable whatever its extension — content-sniffed text returns as editable text, true binary as a hex dump (category 'binary'); above 512 KB the preview is truncated at the limit (truncated: true, editing disabled client-side, full file via download); images/audio/video/PDF return base64 (20 MB cap, tooLarge above it).",
    request: z.object({ path: fmPathArg.min(1) }),
    response: fmReadFileResponse,
    privileged: [privileged.fmReadFile],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmReadFile, {
        path: args.path,
        mode: "preview" as const,
      });
      if (res.error) throw new Error(res.error);
      return {
        name: res.name,
        size: res.size,
        mtimeMs: res.mtimeMs,
        category: res.category,
        mimeType: res.mimeType,
        encoding: res.encoding,
        content: res.content,
        tooLarge: res.tooLarge,
        truncated: res.truncated,
        secret: res.secret,
      };
    },
  }),

  fmDownloadFile: defineAction({
    description:
      "File Manager tab: reads a whole file as base64 (up to 32 MB) so the client can save it as a download.",
    request: z.object({ path: fmPathArg.min(1) }),
    response: fmReadFileResponse,
    privileged: [privileged.fmReadFile],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmReadFile, {
        path: args.path,
        mode: "download" as const,
      });
      if (res.error) throw new Error(res.error);
      if (res.tooLarge) {
        throw new Error(
          "Berkas terlalu besar untuk diunduh lewat Space (maks 32 MB).",
        );
      }
      return {
        name: res.name,
        size: res.size,
        mtimeMs: res.mtimeMs,
        category: res.category,
        mimeType: res.mimeType,
        encoding: res.encoding,
        content: res.content,
        tooLarge: res.tooLarge,
        truncated: res.truncated,
        secret: res.secret,
      };
    },
  }),

  fmUploadFile: defineAction({
    description:
      "File Manager tab: writes an uploaded file (base64 body) into a directory. Fails when the name already exists unless overwrite is set. Also used to save edited text files.",
    request: z.object({
      path: fmPathArg.min(1),
      base64: z.string().max(48_000_000),
      overwrite: z.boolean().default(false),
    }),
    response: z.object({ ok: z.literal(true), size: z.number() }),
    privileged: [privileged.fmWriteFile],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmWriteFile, {
        path: args.path,
        base64: args.base64,
        overwrite: args.overwrite,
      });
      if (res.error) throw new Error(res.error);
      ctx.invalidateQueries();
      return { ok: true as const, size: res.size };
    },
  }),

  fmDeleteEntry: defineAction({
    description:
      "File Manager tab: deletes one file, or one folder (recursive must be set to delete a non-empty folder with its contents). Root and protected items are refused.",
    request: z.object({
      path: fmPathArg.min(1),
      recursive: z.boolean().default(false),
    }),
    response: fmOkResponse,
    privileged: [privileged.fmDeleteEntry],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmDeleteEntry, {
        path: args.path,
        recursive: args.recursive,
      });
      if (res.error) throw new Error(res.error);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  fmRenameEntry: defineAction({
    description:
      "File Manager tab: renames one file or folder in place (new name only, no path separators). Refuses when the target name already exists.",
    request: z.object({
      path: fmPathArg.min(1),
      newName: z.string().min(1).max(255),
    }),
    response: fmOkResponse,
    privileged: [privileged.fmRenameEntry],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmRenameEntry, {
        path: args.path,
        newName: args.newName,
      });
      if (res.error) throw new Error(res.error);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  fmMakeDir: defineAction({
    description: "File Manager tab: creates one new folder inside the given root-relative directory.",
    request: z.object({
      dirPath: fmPathArg,
      name: z.string().min(1).max(255),
    }),
    response: fmOkResponse,
    privileged: [privileged.fmMakeDir],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmMakeDir, {
        dirPath: args.dirPath,
        name: args.name,
      });
      if (res.error) throw new Error(res.error);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  fmSha256File: defineAction({
    description:
      "File Manager tab: computes the streaming SHA-256 of one file (up to 256 MB).",
    request: z.object({ path: fmPathArg.min(1) }),
    response: z.object({ sha256: z.string(), size: z.number() }),
    privileged: [privileged.fmSha256File],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmSha256File, {
        path: args.path,
      });
      if (res.error) throw new Error(res.error);
      return { sha256: res.sha256, size: res.size };
    },
  }),

  fmListBookmarks: defineAction({
    description:
      "File Manager tab: lists the operator's saved bookmarks (full root-relative paths under /home/hatch) in the order they were added. A bookmark whose kind is 'dir' navigates; 'file' opens the preview directly.",
    request: z.object({}),
    response: z.object({
      bookmarks: z.array(
        z.object({
          id: z.number(),
          path: z.string(),
          kind: z.enum(["dir", "file"]),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.fmBookmarks)
        .orderBy(asc(schema.fmBookmarks.id));
      return {
        bookmarks: rows.map((r) => ({
          id: r.id,
          path: r.path,
          kind: r.kind,
        })),
      };
    },
  }),

  fmAddBookmark: defineAction({
    description:
      "File Manager tab: bookmarks one full root-relative path ('' = the /home/hatch root itself). The path is stat'ed on the host first: a missing target is rejected, and the stored kind (dir/file) comes from that stat. Adding an already-bookmarked path returns the existing row instead of a duplicate.",
    request: z.object({ path: fmPathArg }),
    response: z.object({
      id: z.number(),
      path: z.string(),
      kind: z.enum(["dir", "file"]),
    }),
    privileged: [privileged.fmStatPath],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmStatPath, {
        path: args.path,
      });
      if (res.error) throw new Error(res.error);
      if (res.kind === "missing") {
        throw new Error(
          `Tidak ditemukan: ${args.path ? `~/${args.path}` : "~"} — bookmark tidak disimpan.`,
        );
      }
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.fmBookmarks)
        .where(eq(schema.fmBookmarks.path, args.path));
      const kind = res.kind === "dir" ? ("dir" as const) : ("file" as const);
      const first = existing[0];
      if (first) return { id: first.id, path: first.path, kind: first.kind };
      const inserted = await db
        .insert(schema.fmBookmarks)
        .values({ path: args.path, kind })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("Bookmark gagal disimpan.");
      ctx.invalidateQueries();
      return { id: row.id, path: row.path, kind: row.kind };
    },
  }),

  fmRemoveBookmark: defineAction({
    description:
      "File Manager tab: removes one bookmark by id. The bookmarked file or folder itself is never touched.",
    request: z.object({ id: z.number().int().positive() }),
    response: fmOkResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.fmBookmarks)
        .where(eq(schema.fmBookmarks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  fmCreateArchive: defineAction({
    description:
      "File Manager tab: creates a zip or tar.gz archive of one file or folder, written next to the target inside /home/hatch (first free name: <name>.zip, <name>-2.zip, …). Returns the archive's root-relative path so the client can download it or jump to it in the listing.",
    request: z.object({
      path: fmPathArg.min(1),
      format: z.enum(["zip", "tar.gz"]),
    }),
    response: z.object({
      archivePath: z.string(),
      name: z.string(),
      size: z.number(),
    }),
    privileged: [privileged.fmCreateArchive],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmCreateArchive, {
        path: args.path,
        format: args.format,
      });
      if (res.error) throw new Error(res.error);
      ctx.invalidateQueries();
      return {
        archivePath: res.archivePath,
        name: res.name,
        size: res.size,
      };
    },
  }),
  fmDeleteEntries: defineAction({
    description:
      "File Manager tab checklist: deletes several files/folders in one call (recursive must be set to delete non-empty folders with their contents). Returns a per-path result so one failure never hides the rest; root and symlink escapes are refused per item.",
    request: z.object({
      paths: z.array(fmPathArg.min(1)).min(1).max(500),
      recursive: z.boolean().default(false),
    }),
    response: z.object({
      results: z.array(z.object({ path: z.string(), error: z.string() })),
    }),
    privileged: [privileged.fmDeleteEntries],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(privileged.fmDeleteEntries, {
        paths: args.paths,
        recursive: args.recursive,
      });
      ctx.invalidateQueries();
      return res;
    },
  }),

  fmCreateArchiveEntries: defineAction({
    description:
      "File Manager tab checklist: creates ONE zip or tar.gz archive holding several checked files/folders from the same folder, written in that folder (first free name: <folder>-pilihan.zip, -2, …). Returns the archive's root-relative path for download.",
    request: z.object({
      paths: z.array(fmPathArg.min(1)).min(1).max(500),
      format: z.enum(["zip", "tar.gz"]),
    }),
    response: z.object({
      archivePath: z.string(),
      name: z.string(),
      size: z.number(),
    }),
    privileged: [privileged.fmCreateArchiveEntries],
    async handler(ctx, args) {
      const res = await ctx.executePrivileged(
        privileged.fmCreateArchiveEntries,
        { paths: args.paths, format: args.format },
      );
      if (res.error) throw new Error(res.error);
      ctx.invalidateQueries();
      return { archivePath: res.archivePath, name: res.name, size: res.size };
    },
  }),
} satisfies ActionsModule;
