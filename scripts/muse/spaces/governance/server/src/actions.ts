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
// path (refreshData scan save, heartbeat status sync, and the explicit
// autoArchiveCheck action the heartbeat agent can call), never manually.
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
// seconds). refreshData is driven by the platform HEARTBEAT
// (~/HEARTBEAT.md): at the end of each wake (every 30 min) the
// heartbeat agent invokes refreshData and then reports its own run
// status via saveHeartbeatStatus.
// HEARTBEAT job state lives in ~/state/heartbeat/jobs.json — that FILE is
// the single source of truth (operator decision 2026-12-01, reversing the
// short-lived "panel is the truth" model). The panel keeps NO copy of the
// job list: getState reads jobs.json on every load (via the privileged
// readJobsFile bridge) and returns its jobs + lock; saveHeartbeatStatus
// writes the reported state INTO jobs.json; setHeartbeatJobPaused flips
// the one job's `paused` field in jobs.json. There is no override map and
// no meta copy — if the panel and the file ever disagree, the file wins.
// The wake worker reads/writes jobs.json directly. There is no
// space-owned cron. Refresh never touches approvals.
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
// SCAN STATE (2026-12-01): refreshData stamps meta scan_status +
// scan_started_at when the direct scan starts and applyScan flips the
// status to 'done' when the snapshot is saved. getState exposes it as
// `scan`. A 'running' scan older than 3 minutes is treated as failed —
// the scan died without saving (the direct scan itself takes seconds;
// the headroom covers a keeper revival of a down user manager). The
// old agent-task scan could hang for the full 10 minutes with no trace
// at all, which is what left the panel's Refresh sitting on
// "Memindai…" forever.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

/** Skills the operator removed from ~/workspace/custom-skills — never shown, even from stale snapshot rows. */
const EXCLUDED_SKILL_SLUGS = new Set([
  "self-evolving",
  "recovery-drill",
  "decision-review",
  "failure-review",
  "skill-gardening",
]);

/**
 * Skill origin (operator rule, 2026-11-29): a skill is PLATFORM only when it
 * lives in /opt/muse/skills; everything scanned from
 * ~/workspace/custom-skills is a USER skill (buatan sendiri). The scan task
 * reports the origin per row; the UI badges from it — never from a slug list.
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
      origin: z.enum(["platform", "user"]),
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
    }),
  ),
  refreshedAt: z.string().nullable(),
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
  heartbeat: z
    .object({
      syncedAt: z.string(),
      running: z.boolean(),
      runningSince: z.string().nullable(),
      jobs: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          routine: z.string(),
          task: z.string(),
          lastRun: z.string().nullable(),
          lastStatus: z.string(),
          summary: z.string(),
          paused: z.boolean(),
        }),
      ),
    })
    .nullable(),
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

type HeartbeatReport = {
  running: boolean;
  runningSince: string | null;
  jobs: {
    id: string;
    title: string;
    routine: string;
    task: string;
    lastRun: string | null;
    lastStatus: string;
    summary: string;
    paused: boolean;
  }[];
};

/**
 * Parses ~/state/heartbeat/jobs.json into a plain object, or null when
 * the content is missing or not a JSON object. File shape:
 * {version, timezone, created, note, running, running_since, jobs: [...]}.
 */
function parseJobsFileObject(
  content: string | null,
): Record<string, unknown> | null {
  if (!content) return null;
  try {
    const v: unknown = JSON.parse(content);
    return typeof v === "object" && v !== null
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a parsed jobs.json object into the panel's report shape.
 * Per job: {id, title, routine, task, lastRun, lastStatus, summary,
 * paused}. Legacy job fields are still tolerated (name → id, schedule →
 * routine, lastStatus doubles as summary when no summary was written,
 * and a lastStatus starting with "paus" implies paused) so an older
 * file still renders.
 */
function reportFromJobsFile(o: Record<string, unknown>): HeartbeatReport {
  const jobsRaw = Array.isArray(o.jobs) ? o.jobs : [];
  return {
    running: o.running === true,
    runningSince:
      typeof o.running_since === "string"
        ? o.running_since
        : typeof o.runningSince === "string"
          ? o.runningSince
          : null,
    jobs: jobsRaw.flatMap((j) => {
        if (typeof j !== "object" || j === null) return [];
        const r = j as Record<string, unknown>;
        const id =
          typeof r.id === "string" && r.id
            ? r.id
            : typeof r.name === "string"
              ? r.name
              : "";
        if (!id) return [];
        const lastStatus = typeof r.lastStatus === "string" ? r.lastStatus : "";
        return [
          {
            id,
            title: typeof r.title === "string" ? r.title : "",
            routine:
              typeof r.routine === "string"
                ? r.routine
                : typeof r.schedule === "string"
                  ? r.schedule
                  : "",
            task: typeof r.task === "string" ? r.task : "",
            lastRun: typeof r.lastRun === "string" ? r.lastRun : null,
            lastStatus,
            summary: typeof r.summary === "string" ? r.summary : lastStatus,
            // Paused bila wake menandainya eksplisit (paused: true) atau
            // lastStatus-nya diawali "paus" (legacy paused marker).
            paused: r.paused === true || /^paus/i.test(lastStatus.trim()),
          },
        ];
      }),
  };
}

/**
 * In-memory cache of the last jobs.json read, keyed by the exact file
 * content: getState re-reads the file through the privileged bridge on
 * every load (the file is the authority — the panel keeps no copy of
 * the job list), and this only skips re-parsing bytes that did not
 * change. Panel writes (saveHeartbeatStatus / setHeartbeatJobPaused)
 * clear it, and a wake writing the file directly changes the content,
 * which also misses the cache.
 */
let jobsFileCache: {
  content: string;
  report: HeartbeatReport | null;
} | null = null;

/**
 * Reads jobs.json via the privileged bridge and returns the normalized
 * report plus the file mtime (the panel's "sync" time — the last moment
 * anyone, wake or panel, wrote the state file).
 */
async function readHeartbeat(
  ctx: Ctx,
): Promise<{ report: HeartbeatReport | null; mtimeMs: number | null }> {
  const { content, mtimeMs } = await ctx.executePrivileged(
    privileged.readJobsFile,
    {},
  );
  if (content === null) return { report: null, mtimeMs };
  if (jobsFileCache && jobsFileCache.content === content) {
    return { report: jobsFileCache.report, mtimeMs };
  }
  const obj = parseJobsFileObject(content);
  const report = obj ? reportFromJobsFile(obj) : null;
  jobsFileCache = { content, report };
  return { report, mtimeMs };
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
  // HEARTBEAT job state comes straight from ~/state/heartbeat/jobs.json
  // on every load — the file is the authority, the panel keeps no copy
  // and merges no overrides over it.
  const hb = await readHeartbeat(ctx);
  // SERVICE existence is a live filesystem fact, not a scan artifact:
  // intersect the stored snapshot with the unit files on disk right
  // now, so a deleted unit disappears on this load even when the last
  // completed scan still lists it (and no scan has run since).
  const unitFiles = await ctx.executePrivileged(
    privileged.listUnitFiles,
    {},
  );
  const liveSvcs = filterServicesToDisk(svcs, unitFiles);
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
        origin: r.origin === "platform" ? ("platform" as const) : ("user" as const),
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
    })),
    refreshedAt: metaMap.get("refreshed_at") || null,
    scanError: metaMap.get("scan_error") || null,
    scan: scanStateFromMeta(metaMap),
    systemConnectorCount: sysCount ? Number(sysCount) || null : null,
    heartbeat: hb.report
      ? {
          // "Synced" = the jobs.json mtime: the last write to the state
          // file, whether by the wake worker or by this panel.
          syncedAt: hb.mtimeMs
            ? new Date(hb.mtimeMs).toISOString()
            : new Date().toISOString(),
          running: hb.report.running,
          runningSince: hb.report.runningSince,
          jobs: hb.report.jobs,
        }
      : null,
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
    .max(200),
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
        origin: z.enum(["platform", "user"]).default("user"),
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
    .max(500),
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
  const replaceCrons = !cronScanFailed;
  const statements: BatchItem<"sqlite">[] = [
    db.delete(schema.services),
    db.delete(schema.hooks),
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
  if (args.hooks.length > 0) {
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
  if (replaceCrons && args.crons.length > 0) {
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
      hooks: raw.hooks,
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
      crons: raw.crons,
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
    message: `Scan selesai dalam ${secs} detik — snapshot baru sudah tersimpan. Pembaruan berkala tetap dijalankan HEARTBEAT platform tiap 30 menit (di akhir tiap wake).`,
  };
}

export const Actions = {
  getState: defineAction({
    description:
      "Returns the full governance state: approvals plus the latest scanned snapshots of services, hooks, ports, skills, MCP servers and cron jobs (definitions in ~/workspace/cron.d). The heartbeat section is read live from ~/state/heartbeat/jobs.json on every call — that file is the single source of truth for job state; the panel keeps no copy of the job list. The services list is additionally intersected with the unit files that exist on disk right now (listUnitFiles), so a service whose unit file was deleted never appears, even when the last completed scan still lists it.",
    request: z.object({}),
    response: stateResponse,
    privileged: [privileged.readJobsFile, privileged.listUnitFiles],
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
      "Sends selected APPROVED approval rows back to PENDING when execution is stuck (e.g. operator browser share dropped, credentials needed, resource unavailable), stamping the mandatory reason into the row note and clearing the decision stamp. Only rows currently APPROVED (and not archived) transition; others are skipped and counted in `skipped`. PENDING is not terminal — the row can be approved again later. Callable by the panel and by the heartbeat agent.",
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
      "Runs the auto-archive sweep: approval rows in a terminal status (EXECUTED or DECLINED) with no action for 7 days or more (no status change, note edit, or other interaction — measured from updatedAt) are moved to ARCHIVED automatically. Rows idle less than 7 days stay in EXECUTED/DECLINED. The same sweep also runs on every getState load and on the refresh paths (saveScan, saveHeartbeatStatus), so the heartbeat agent may call this directly on wake as its periodic check. Archived rows can still be restored via unarchiveApprovals. Returns how many rows were archived by this run.",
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
      "Runs a fresh scan of the live box RIGHT NOW, synchronously — no agent task is spawned. The privileged scanHost bridge collects the snapshot directly on the host (systemd system+user units with Description/status/user/enabled from the units themselves — user = the unit's User= directive, else root for system units and the user-manager owner's account for user units, enabled = the is-enabled unit file state — hook definitions, live `ss -tulnp` sockets for ports, SKILL.md frontmatter/headings for both skill roots, connector dirs) after first running the host user-manager keeper (/usr/local/sbin/user-manager-keeper.sh) when user@0 is down, and the snapshot is saved through applyScan before this action returns — a refresh takes seconds. Scan bookkeeping lives in meta (scan_status/scan_started_at, exposed by getState as `scan`): refreshData stamps 'running' when the scan starts and applyScan flips it to 'done'; a 'running' scan older than 3 minutes counts as failed (the scan died without saving) and no longer blocks a new scan. When a scan is already running, refreshData returns started=true with alreadyRunning=true instead of starting a duplicate — the caller waits for that scan's snapshot. The scan snapshot never touches approvals, but the refresh cycle is an auto-archive check point: terminal approvals idle 7+ days are archived by the sweep in applyScan/saveHeartbeatStatus/getState (or call autoArchiveCheck directly). Driven by the platform HEARTBEAT: the heartbeat agent invokes this at the end of each wake (every 30 min), then reports its run status via saveHeartbeatStatus. The panel's Refresh button also invokes this to force a fresh scan of the whole panel on demand; the same Refresh re-reads the heartbeat jobs (jobs.json, read live by getState) and the KANBAN approvals (panel DB, re-read by getState) so every section shows current data once the new snapshot lands.",
    request: z.object({}),
    response: z.object({
      started: z.boolean(),
      alreadyRunning: z.boolean(),
      message: z.string(),
    }),
    privileged: [privileged.scanHost, privileged.listUnitFiles],
    async handler(ctx) {
      return runDirectScan(ctx);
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

  saveHeartbeatStatus: defineAction({
    description:
      "Writes the HEARTBEAT run-status report INTO ~/state/heartbeat/jobs.json (called by the platform heartbeat agent at the end of each wake): running lock plus per-job {id, title, routine, task, lastRun, lastStatus, summary, paused} — title/routine/task from the HEARTBEAT.md due table (Id | Title | Routine | Task), routine = the job's fixed schedule, task = what the job does, summary = one concise line on the last run's result. Send the FULL job array — active and paused jobs alike; paused jobs carry paused: true. Legacy fields name/schedule are still accepted as aliases for id/routine. jobs.json is the single source of truth for job state: this action replaces the file's running/running_since/jobs (preserving its version/timezone/created/note header) and getState reads the same file back — the panel stores no separate copy. Does not touch approvals or the snapshot tables.",
    request: z.object({
      running: z.boolean().default(false),
      runningSince: z.string().max(80).nullable().default(null),
      jobs: z
        .array(
          z.object({
            id: z.string().min(1).max(200).optional(),
            // Legacy alias for id (pre-2026-12-01 payloads).
            name: z.string().min(1).max(200).optional(),
            title: z.string().max(300).default(""),
            routine: z.string().max(200).default(""),
            // Legacy alias for routine.
            schedule: z.string().max(200).optional(),
            task: z.string().max(2000).default(""),
            lastRun: z.string().max(80).nullable().default(null),
            lastStatus: z.string().max(4000).default(""),
            summary: z.string().max(2000).default(""),
            paused: z.boolean().default(false),
          }),
        )
        .max(100),
    }),
    response: z.object({ saved: z.literal(true) }),
    privileged: [privileged.readJobsFile, privileged.writeJobsFile],
    async handler(ctx, args): Promise<{ saved: true }> {
      // Refresh-path auto-archive check (heartbeat wake = periodic check).
      await autoArchiveStaleTerminal(ctx);
      const jobs = args.jobs.flatMap((j) => {
        const id = j.id ?? j.name;
        if (!id) return [];
        return [
          {
            id,
            title: j.title,
            routine: j.routine || j.schedule || "",
            task: j.task,
            lastRun: j.lastRun,
            lastStatus: j.lastStatus,
            summary: j.summary,
            paused: j.paused,
          },
        ];
      });
      // Write into jobs.json itself — the file is the authority. The
      // existing header (version/timezone/created/note and any other
      // top-level fields) is preserved; only the lock + jobs are
      // replaced with what this report carries.
      const { content } = await ctx.executePrivileged(
        privileged.readJobsFile,
        {},
      );
      const existing = parseJobsFileObject(content);
      const fileObj: Record<string, unknown> = {
        ...(existing ?? {}),
        version:
          typeof existing?.version === "number" ? existing.version : 2,
        timezone:
          typeof existing?.timezone === "string"
            ? existing.timezone
            : "Asia/Jakarta",
        created:
          typeof existing?.created === "string"
            ? existing.created
            : new Date().toISOString(),
        note:
          typeof existing?.note === "string"
            ? existing.note
            : "Single source of truth for heartbeat jobs. Governance (Space) reads/parses this file and writes back pause/resume here; it keeps NO separate copy. Wake reads/writes this file directly.",
        running: args.running,
        running_since: args.runningSince,
        jobs,
      };
      await ctx.executePrivileged(privileged.writeJobsFile, {
        content: `${JSON.stringify(fileObj, null, 2)}\n`,
      });
      jobsFileCache = null;
      ctx.invalidateQueries();
      return { saved: true as const };
    },
  }),

  setHeartbeatJobPaused: defineAction({
    description:
      "Pauses or resumes one HEARTBEAT job (paused: true = PAUSE, false = resume), keyed by the job's id (the `name` field is still accepted as a legacy alias for id). The change is written straight into ~/state/heartbeat/jobs.json — the job's `paused` field in the file is updated in place and every other field/job is preserved — because jobs.json is the single source of truth: the wake worker reads the same file, so a panel pause/resume takes effect for the next wake with no second copy to drift. Fails when jobs.json is unreadable or the job id is not in the file.",
    request: z.object({
      id: z.string().min(1).max(200).optional(),
      // Legacy alias for id.
      name: z.string().min(1).max(200).optional(),
      paused: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true), paused: z.boolean() }),
    privileged: [privileged.readJobsFile, privileged.writeJobsFile],
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; paused: boolean }> {
      const jobId = args.id ?? args.name;
      if (!jobId) throw new Error("setHeartbeatJobPaused: id wajib diisi.");
      const { content } = await ctx.executePrivileged(
        privileged.readJobsFile,
        {},
      );
      const obj = parseJobsFileObject(content);
      if (!obj) {
        throw new Error(
          "setHeartbeatJobPaused: ~/state/heartbeat/jobs.json tidak bisa dibaca.",
        );
      }
      const jobsRaw = Array.isArray(obj.jobs) ? obj.jobs : [];
      let found = false;
      // Raw job objects are mapped through untouched except the target
      // job's `paused` field, so any extra fields in the file survive.
      obj.jobs = jobsRaw.map((j) => {
        if (typeof j !== "object" || j === null) return j;
        const r = j as Record<string, unknown>;
        const id =
          typeof r.id === "string"
            ? r.id
            : typeof r.name === "string"
              ? r.name
              : "";
        if (id !== jobId) return j;
        found = true;
        return { ...r, paused: args.paused };
      });
      if (!found) {
        throw new Error(
          `setHeartbeatJobPaused: job ${jobId} tidak ditemukan di jobs.json.`,
        );
      }
      await ctx.executePrivileged(privileged.writeJobsFile, {
        content: `${JSON.stringify(obj, null, 2)}\n`,
      });
      jobsFileCache = null;
      ctx.invalidateQueries();
      return { ok: true as const, paused: args.paused };
    },
  }),

  saveScan: defineAction({
    description:
      "Saves one scan snapshot: replaces services, hooks, ports, skills, MCP and cron rows, stamps refreshed_at, and marks the scan bookkeeping 'done' (meta scan_status) so the panel's Refresh can see the scan completed. Reported services are intersected with the unit files on disk at save time (listUnitFiles): a reported unit with no unit file in ~/.config/systemd/user or /etc/systemd/system is dropped, never stored. Cron rows carry the `owner` declared in each definition's frontmatter in ~/workspace/cron.d (empty only when the definition declares none); a payload whose scanError reports a cron read failure ('crons:' note) leaves the stored cron rows untouched instead of replacing them with an empty snapshot. This is the external save entry with the same payload shape refreshData's direct host scan produces internally — refreshData no longer needs an agent task to call it, but the entry stays for any caller that already collects a snapshot itself.",
    request: scanPayload,
    response: z.object({ saved: z.literal(true) }),
    privileged: [privileged.listUnitFiles],
    async handler(ctx, args) {
      await applyScan(ctx, args);
      return { saved: true as const };
    },
  }),
} satisfies ActionsModule;
