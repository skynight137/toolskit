// Privileged host functions for the Governance space.
//
// runSystemctl is the service-control bridge: it runs ONE systemctl verb
// (enable/disable/start/stop) for one unit and re-reads that unit's
// is-active / is-enabled state afterwards. The unit name is validated
// against a strict pattern here (defense in depth — the action already
// only passes names from the panel's scanned services list) and the
// command runs via execFile with an argv array, never a shell, so no
// part of the name can be interpreted as shell syntax. For scope=user
// the user manager (user@0) is checked first: when it is not active the
// handler runs the host keeper (/usr/local/sbin/user-manager-keeper.sh —
// a systemd timer on the box also runs it every minute; it repairs the
// system bus, the /root/.config/systemd unit-config link, and user@0
// itself) and re-checks, so a down manager self-heals instead of
// failing the control. Only when the manager is STILL down after the
// keeper ran does the handler report userManagerDown.
//
// ensureUserManager exposes that same keeper run on its own so the
// scan flow can revive the manager before collecting user-unit state.
//
// listUnitFiles is the existence authority for the SERVICE list: it
// returns the *.service unit files present on disk RIGHT NOW in the
// two scanned unit dirs. The actions intersect the stored snapshot
// with it on every read (and at saveScan time), so a unit whose file
// was deleted disappears from the panel on the next load instead of
// lingering until a full scan happens to land — the failure behind
// "llm-wiki / governance still listed after Refresh": the scan that
// dropped them took ~3 minutes, and the panel kept showing the
// previous snapshot the whole time.
//
// listTrash / restoreTrash / deleteTrash are the VM trash bridge
// (operator, 2026-12-09: "trash di vm ini bisa di list? … masukkan ke
// governance dg action restore|permanent delete"). The trash store is
// ~/.local/share/Trash/hatch/<trash_id>/ with a .trashinfo metadata
// file (trash_id / original_path / deletion_date / expiry_date /
// status active|restored|expired / top_level_entries) and the payload
// under files/. The list is read LIVE from disk on every panel load —
// like listUnitFiles, never a scan snapshot — so an entry trashed,
// restored, or expired outside the panel shows its real state on the
// next load. Restore moves the payload back to original_path (on a
// name collision the destination gets a "-restored" suffix, mirroring
// the platform trash restore observed in restored entries), then
// stamps status="restored" + restored_at/restored_path into
// .trashinfo. Permanent delete removes the whole entry dir. Both
// write paths validate the trash_id shape strictly and resolve the
// entry dir inside the trash root before touching anything; restore
// only accepts status="active" entries.
//
// scanHost is the whole governance scan, run deterministically on the
// host: unit files + batched systemctl state for services, the hook
// definition JSONs, live `ss -tulnp` sockets for ports, SKILL.md
// frontmatter/headings for both skill roots, and the connector dirs
// for MCP. It replaces the old flow where refreshData spawned an LLM
// agent task that re-derived all of this step by step and took
// minutes ("ini kan cuma Refresh, ngapain panggil agent" — operator,
// 2026-12-01). The scan is plain file reads + a handful of batched
// commands and lands in seconds; the payload shape is exactly the
// saveScan request shape, so refreshData saves it through the same
// applyScan path the agent task used.

import { execFile } from "node:child_process";
import {
cp,
lstat,
mkdir,
readFile,
readdir,
rename,
rm,
stat,
writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";

/** Host keeper that repairs dbus + the user-manager config link + user@0. */
const KEEPER_PATH = "/usr/local/sbin/user-manager-keeper.sh";

export const privileged = definePrivilegedContracts({
  runSystemctl: {
    request: z.object({
      scope: z.enum(["system", "user"]),
      verb: z.enum(["enable", "disable", "start", "stop"]),
      // Unit name WITHOUT the .service suffix, exactly as scanned.
      unit: z.string().min(1).max(200),
    }),
    response: z.object({
      ok: z.boolean(),
      // is-active / is-enabled re-read AFTER the verb ran ('' when the
      // state could not be read back).
      status: z.string(),
      enabled: z.string(),
      // systemctl stderr (first line) when the verb failed, else ''.
      error: z.string(),
      // True when scope=user was requested but user@0 is not active —
      // the caller turns this into a clear "user manager is down" error.
      userManagerDown: z.boolean(),
    }),
    capabilities: ["process.exec"],
    // Generous: a user-scope call may first run the keeper revival
    // (dbus + user@0 + unit restarts) before the verb itself runs.
    timeoutMs: 180000,
  },
  ensureUserManager: {
    request: z.object({}),
    response: z.object({
      // user@0 is active at the end of the call.
      active: z.boolean(),
      // The manager was down when first checked.
      wasDown: z.boolean(),
      // The host keeper script was executed to revive it.
      keeperRan: z.boolean(),
      // Keeper output / last error line when the manager is still down.
      error: z.string(),
    }),
    capabilities: ["process.exec"],
    timeoutMs: 120000,
  },
  listUnitFiles: {
    request: z.object({}),
    response: z.object({
      // Unit names (WITHOUT the .service suffix) whose unit file exists
      // on disk right now, per scope — the same two dirs the scan
      // enumerates. null when that directory could not be read (the
      // caller then leaves that scope's rows unfiltered rather than
      // blanking the list on a bridge hiccup).
      user: z.array(z.string()).nullable(),
      system: z.array(z.string()).nullable(),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 15000,
  },
  listTrash: {
    request: z.object({}),
    response: z.object({
      // Every entry in ~/.local/share/Trash/hatch, newest deletion
      // first, read live from each entry's .trashinfo.
      entries: z.array(
        z.object({
          trashId: z.string(),
          originalPath: z.string(),
          deletionDate: z.string(),
          expiryDate: z.string(),
          // 'active' | 'restored' | 'expired' (verbatim from .trashinfo).
          status: z.string(),
          topLevelEntries: z.array(z.string()),
        }),
      ),
      // '' when the trash root was read; otherwise why it could not be
      // (entries is [] then — the panel shows the error, not a fake
      // empty trash).
      error: z.string(),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 30000,
  },
  restoreTrash: {
    request: z.object({
      trashId: z.string().min(1).max(100),
    }),
    response: z.object({
      ok: z.boolean(),
      originalPath: z.string(),
      // Where the payload actually landed (originalPath, or with a
      // "-restored" suffix when the destination already existed).
      restoredPath: z.string(),
      error: z.string(),
    }),
    capabilities: ["fs.read", "fs.write"],
    // Rename on the same filesystem is instant; the headroom covers a
    // cross-device copy fallback for a large payload.
    timeoutMs: 180000,
  },
  deleteTrash: {
    request: z.object({
      trashId: z.string().min(1).max(100),
    }),
    response: z.object({
      ok: z.boolean(),
      originalPath: z.string(),
      error: z.string(),
    }),
    capabilities: ["fs.read", "fs.write"],
    timeoutMs: 180000,
  },
  scanHost: {
    request: z.object({}),
    // The full snapshot, in exactly the saveScan request shape.
    response: z.object({
      services: z.array(
        z.object({
          name: z.string(),
          description: z.string(),
          execStart: z.string(),
          state: z.string(),
          scope: z.string(),
          status: z.string(),
          user: z.string(),
          enabled: z.string(),
        }),
      ),
      hooks: z.array(
        z.object({
          hookId: z.string(),
          enabled: z.boolean(),
          pollIntervalSecs: z.number().nullable(),
          scriptPath: z.string(),
          delivery: z.string(),
        }),
      ),
      ports: z.array(
        z.object({
          // '' when ss shows no owning process (the action layer maps
          // it to the '(no process)' label saveScan's min(1) requires).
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
          name: z.string(),
          kind: z.string(),
          description: z.string(),
          detail: z.string(),
          origin: z.enum(["platform", "user"]),
        }),
      ),
      crons: z.array(
        z.object({
          cronId: z.string(),
          title: z.string(),
          enabled: z.boolean(),
          schedule: z.string(),
          scheduleKind: z.string(),
          owner: z.string(),
          executionKind: z.string(),
        }),
      ),
      systemConnectorCount: z.number().nullable(),
      scanError: z.string().nullable(),
    }),
    capabilities: ["fs.read", "process.exec"],
    // The scan itself is seconds; the headroom covers a keeper revival
    // of a down user manager (dbus + user@0 + unit restarts) first.
    timeoutMs: 180000,
  },
});

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async runSystemctl(args) {
    const empty = { status: "", enabled: "", error: "", userManagerDown: false };
    // Defense in depth: the action only passes names from the scanned
    // services list, but the name is re-validated here before it ever
    // reaches a command line.
    if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/.test(args.unit)) {
      return {
        ok: false,
        ...empty,
        error: `Nama unit tidak valid: ${args.unit}`,
      };
    }
    const userScope = args.scope === "user";
    if (userScope) {
      // User-scope controls talk to the user manager (user@0). When it
      // is down there is no bus to talk to — run the host keeper to
      // revive it (dbus + config link + manager + enabled units) and
      // re-check; only a manager that is STILL down after the keeper
      // is reported as down, instead of surfacing a raw bus failure.
      if (!(await userManagerActive())) {
        await runKeeper();
        if (!(await userManagerActive())) {
          return {
            ok: false,
            ...empty,
            userManagerDown: true,
            error: "user manager (user@0) is down",
          };
        }
      }
    }
    const prefix = userScope ? ["--user"] : [];
    const unit = `${args.unit}.service`;
    let verb = await runSystemctlCmd([...prefix, args.verb, unit], userScope);
    if (
      verb.code !== 0 &&
      userScope &&
      /failed to connect to bus/i.test(verb.stderr)
    ) {
      // The manager died between the pre-check and the verb (or the bus
      // socket vanished): one keeper revival + one verb retry before
      // reporting the manager as down.
      await runKeeper();
      if (!(await userManagerActive())) {
        return {
          ok: false,
          ...empty,
          userManagerDown: true,
          error: "user manager (user@0) is down",
        };
      }
      verb = await runSystemctlCmd([...prefix, args.verb, unit], userScope);
    }
    // Re-read the unit's live state after the verb so the panel row can
    // be updated from reality, not from the verb's exit code alone.
    // is-active / is-enabled exit non-zero for inactive/disabled units
    // but still print the state word on stdout.
    const [act, ena] = await Promise.all([
      runSystemctlCmd([...prefix, "is-active", unit], userScope),
      runSystemctlCmd([...prefix, "is-enabled", unit], userScope),
    ]);
    const status = act.stdout.trim().split(/\s+/)[0] ?? "";
    const enabled = ena.stdout.trim().split(/\s+/)[0] ?? "";
    if (verb.code !== 0) {
      const firstLine = verb.stderr.trim().split("\n")[0] ?? "";
      return {
        ok: false,
        status,
        enabled,
        userManagerDown: false,
        error:
          firstLine || `systemctl ${args.verb} ${unit} gagal (exit ${verb.code})`,
      };
    }
    return { ok: true, status, enabled, error: "", userManagerDown: false };
  },
  async ensureUserManager() {
    if (await userManagerActive()) {
      return { active: true, wasDown: false, keeperRan: false, error: "" };
    }
    const keeper = await runKeeper();
    const active = await userManagerActive();
    return {
      active,
      wasDown: true,
      keeperRan: true,
      error: active ? "" : keeper.error,
    };
  },
  async listUnitFiles() {
    // The two dirs the scan enumerates. The user dir is resolved via
    // homedir(); on this box /root/.config/systemd is a
    // symlink to /home/hatch/.config/systemd, so either home lands on
    // the same unit files.
    const read = async (dir: string): Promise<string[] | null> => {
      try {
        const entries = await readdir(dir);
        return entries
          .filter((e) => e.endsWith(".service"))
          .map((e) => e.slice(0, -".service".length))
          .sort();
      } catch {
        return null;
      }
    };
    const [user, system] = await Promise.all([
      read(join(homedir(), ".config", "systemd", "user")),
      read("/etc/systemd/system"),
    ]);
    return { user, system };
  },
  async listTrash() {
    const root = await trashRoot();
    let names: string[];
    try {
      names = await readdir(root);
    } catch (e) {
      return {
        entries: [],
        error: `Direktori trash tidak bisa dibaca (${root}): ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const ids = names.filter((n) => TRASH_ID_RE.test(n)).slice(0, 1000);
    const entries = (
      await Promise.all(
        ids.map(async (id) => {
          try {
            const info = parseTrashInfo(
              await readFile(join(root, id, ".trashinfo"), "utf8"),
            );
            return {
              trashId: id,
              originalPath: info.originalPath,
              deletionDate: info.deletionDate,
              expiryDate: info.expiryDate,
              status: info.status,
              topLevelEntries: info.topLevelEntries,
            };
          } catch {
            return null;
          }
        }),
      )
    ).filter((e) => e !== null);
    entries.sort((a, b) => b.deletionDate.localeCompare(a.deletionDate));
    return { entries, error: "" };
  },
  async restoreTrash(args) {
    const fail = (error: string, originalPath = "") => ({
      ok: false,
      originalPath,
      restoredPath: "",
      error,
    });
    const found = await resolveTrashEntry(args.trashId);
    if (!found.ok) return fail(found.error);
    const { dir, info } = found;
    if (info.status !== "active") {
      return fail(
        `Entri trash ${args.trashId} berstatus "${info.status || "tidak diketahui"}" — hanya entri aktif yang bisa di-restore.`,
        info.originalPath,
      );
    }
    const names = info.topLevelEntries.filter(
      (n) => n !== "" && n !== "." && n !== ".." && !n.includes("/"),
    );
    if (names.length === 0 || !info.originalPath) {
      return fail(
        `Metadata entri trash ${args.trashId} tidak lengkap (original_path / top_level_entries kosong) — restore dibatalkan.`,
        info.originalPath,
      );
    }
    // Single payload (every real entry): back to original_path exactly.
    // Multiple payloads: back into original_path's parent dir by name.
    const single = names.length === 1;
    let restoredPath = single ? info.originalPath : dirname(info.originalPath);
    try {
      for (const name of names) {
        const src = join(dir, "files", name);
        await lstat(src);
        const wanted = single
          ? info.originalPath
          : join(dirname(info.originalPath), name);
        const dest = await uniqueRestoreDest(wanted);
        await mkdir(dirname(dest), { recursive: true });
        try {
          await rename(src, dest);
        } catch (e) {
          if ((e as { code?: string }).code !== "EXDEV") throw e;
          await cp(src, dest, { recursive: true });
          await rm(src, { recursive: true, force: true });
        }
        if (single) restoredPath = dest;
      }
    } catch (e) {
      return fail(
        `Restore ${args.trashId} gagal: ${e instanceof Error ? e.message : String(e)}`,
        info.originalPath,
      );
    }
    // Stamp the metadata the way the platform restore does: status
    // flips to "restored" and restored_at/restored_path are appended;
    // every other .trashinfo line stays verbatim.
    try {
      const infoPath = join(dir, ".trashinfo");
      const raw = await readFile(infoPath, "utf8");
      const stamped =
        raw.replace(/^status\s*=.*$/m, 'status = "restored"') +
        (raw.endsWith("\n") ? "" : "\n") +
        `restored_at = ${JSON.stringify(new Date().toISOString())}\n` +
        `restored_path = ${JSON.stringify(restoredPath)}\n`;
      await writeFile(infoPath, stamped, "utf8");
    } catch {
      // The payload is already back in place; a metadata stamp failure
      // must not report the restore itself as failed.
    }
    return {
      ok: true,
      originalPath: info.originalPath,
      restoredPath,
      error: "",
    };
  },
  async deleteTrash(args) {
    const found = await resolveTrashEntry(args.trashId);
    if (!found.ok) return { ok: false, originalPath: "", error: found.error };
    try {
      await rm(found.dir, { recursive: true, force: false });
    } catch (e) {
      return {
        ok: false,
        originalPath: found.info.originalPath,
        error: `Hapus permanen ${args.trashId} gagal: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    return { ok: true, originalPath: found.info.originalPath, error: "" };
  },
  async scanHost() {
    return scanHostSnapshot();
  },
});

const execFileAsync = promisify(execFile);

/** True when the root user manager (user@0) is active. */
async function userManagerActive(): Promise<boolean> {
  const mgr = await runSystemctlCmd(
    ["show", "user@0", "--property=ActiveState", "--value"],
    false,
  );
  return mgr.stdout.trim() === "active";
}

/**
 * Runs the host user-manager keeper (repairs dbus, the
 * /root/.config/systemd unit-config link, and user@0, then restarts the
 * enabled user units) and waits until the manager reports active —
 * starting the manager is asynchronous, so poll briefly. Never throws;
 * the last error line comes back for the caller to surface.
 */
async function runKeeper(): Promise<{ error: string }> {
  let error = "";
  try {
    await execFileAsync(KEEPER_PATH, [], { timeout: 90000 });
  } catch (e) {
    const err = e as { stderr?: unknown; stdout?: unknown };
    const text =
      typeof err.stderr === "string" && err.stderr
        ? err.stderr
        : typeof err.stdout === "string"
          ? err.stdout
          : e instanceof Error
            ? e.message
            : String(e);
    error = text.trim().split("\n").filter(Boolean).pop() ?? "";
  }
  for (let i = 0; i < 15; i++) {
    if (await userManagerActive()) return { error: "" };
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { error: error || "user@0 tetap tidak aktif setelah keeper jalan" };
}

/**
 * Runs systemctl with an argv array (no shell) and never rejects: the
 * exit code and captured stdout/stderr come back for the caller to
 * interpret (is-active/is-enabled legitimately exit non-zero). For
 * --user commands the root user manager's runtime dir / bus address are
 * pinned explicitly (user@0 → /run/user/0) so the command finds the bus
 * regardless of the bridge process's own environment.
 */
async function runSystemctlCmd(
  argv: string[],
  userScope: boolean,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = userScope
    ? {
        ...process.env,
        XDG_RUNTIME_DIR: "/run/user/0",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/0/bus",
      }
    : process.env;
  try {
    const { stdout, stderr } = await execFileAsync("systemctl", argv, {
      timeout: 45000,
      env,
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr:
        typeof err.stderr === "string"
          ? err.stderr
          : e instanceof Error
            ? e.message
            : String(e),
    };
  }
}

// ---------------------------------------------------------------------------
// scanHost — the deterministic governance scan.
//
// Every section mirrors the collection rules the old agent scan task
// followed (they are the panel's data contract):
//   services: unit files in ~/.config/systemd/user (scope 'user') and
//     /etc/systemd/system (scope 'system'); description = the unit
//     file's own Description= verbatim; execStart = first ExecStart=
//     line (300 chars); status/enabled from ONE batched
//     `systemctl [--user] is-active/is-enabled` call per scope; user =
//     the unit's User= directive, else root (system) / the user-manager
//     owner's account (user). When the user bus is unreachable even
//     after the keeper ran, user-unit status falls back to live-process
//     inference ('active' when the ExecStart binary is running, else
//     'unknown') and enabled stays ''.
//   hooks: every JSON in ~/hooks/definitions/.
//   ports: live `ss -tulnp` only — one row per socket, deduped on
//     port+bind+protocol, sorted by numeric port.
//   skills: THREE roots — ~/skills (origin 'user',
//     YAML frontmatter), ~/workspace/.agents/skills (origin 'project',
//     project-level skills, same YAML frontmatter), and /opt/muse/skills
//     (origin 'platform', no frontmatter: name = first `# ` heading,
//     description = first paragraph line after it).
//   mcp: BOTH roots, exactly like skills — every dir in
//     ~/workspace/custom-connectors/ (origin 'user') and every dir in
//     /opt/hatch/connectors/ (origin 'platform'), each parsed from its
//     connector.yaml, else the CONNECTOR.md fallback (a missing
//     connector.yaml is normal, never an error). Platform connectors
//     are listed individually, not just counted.
//   crons: every *.md definition under ~/workspace/cron.d/<bucket>/
//     (frontmatter id/title/enabled/owner + schedule/execution blocks);
//     _archive/_invalid dirs are not live definitions and are skipped.
// A source that cannot be read at all yields an empty array for that
// section plus a note in scanError; the rest still saves.
// ---------------------------------------------------------------------------

type ScanService = {
  name: string;
  description: string;
  execStart: string;
  state: string;
  scope: string;
  status: string;
  user: string;
  enabled: string;
};

/** Runs any command with an argv array (no shell); never rejects. */
async function runCmd(
  file: string,
  argv: string[],
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBuffer?: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(file, argv, {
      timeout: opts?.timeoutMs ?? 45000,
      env: opts?.env ?? process.env,
      maxBuffer: opts?.maxBuffer ?? 16 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr:
        typeof err.stderr === "string"
          ? err.stderr
          : e instanceof Error
            ? e.message
            : String(e),
    };
  }
}

/**
 * Resolves a home-relative dir: homedir() first, /home/hatch as the
 * fallback (the bridge process's home is not guaranteed to be the
 * operator's — same reasoning as listUnitFiles' symlink note).
 */
async function pickHomeDir(rel: string): Promise<string> {
  const primary = join(homedir(), rel);
  try {
    await stat(primary);
    return primary;
  } catch {
    return join("/home/hatch", rel);
  }
}

/* ---------------- VM trash (~/.local/share/Trash/hatch) ---------------- */

/** trash_id shape: YYYYMMDD-HHMMSS-<32 hex>. Anything else is refused. */
const TRASH_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{32}$/;

async function trashRoot(): Promise<string> {
  return pickHomeDir(".local/share/Trash/hatch");
}

type TrashInfo = {
  originalPath: string;
  deletionDate: string;
  expiryDate: string;
  status: string;
  topLevelEntries: string[];
};

/**
 * Parses a .trashinfo file: `key = "value"` scalars plus the
 * `top_level_entries = ["name", …]` array. Values are JSON-shaped, so
 * JSON.parse handles quoting/escapes; anything unparsable falls back
 * to the raw text with one layer of quotes stripped.
 */
function parseTrashInfo(text: string): TrashInfo {
  const scalar = (key: string): string => {
    const m = new RegExp(`^${key}\\s*=\\s*(.*)$`, "m").exec(text);
    if (!m) return "";
    const raw = (m[1] ?? "").trim();
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "string" ? parsed : raw;
    } catch {
      return raw.replace(/^"|"$/g, "");
    }
  };
  let topLevelEntries: string[] = [];
  const arr = /^top_level_entries\s*=\s*(\[.*\])\s*$/m.exec(text);
  if (arr) {
    try {
      const parsed: unknown = JSON.parse(arr[1] ?? "[]");
      if (Array.isArray(parsed)) {
        topLevelEntries = parsed.filter(
          (v): v is string => typeof v === "string",
        );
      }
    } catch {
      topLevelEntries = [];
    }
  }
  return {
    originalPath: scalar("original_path"),
    deletionDate: scalar("deletion_date"),
    expiryDate: scalar("expiry_date"),
    status: scalar("status"),
    topLevelEntries,
  };
}

/**
 * Resolves a trash_id to its entry dir + parsed metadata, refusing
 * anything that is not a well-formed id landing directly inside the
 * trash root. A missing .trashinfo yields empty metadata (the dir is
 * still a trash husk the operator may permanently delete; restore
 * refuses it on the incomplete-metadata check).
 */
async function resolveTrashEntry(
  trashId: string,
): Promise<
  | { ok: true; dir: string; info: TrashInfo }
  | { ok: false; error: string }
> {
  if (!TRASH_ID_RE.test(trashId)) {
    return { ok: false, error: `trash_id tidak valid: ${trashId}` };
  }
  const root = resolve(await trashRoot());
  const dir = resolve(root, trashId);
  if (dirname(dir) !== root) {
    return { ok: false, error: `trash_id di luar direktori trash: ${trashId}` };
  }
  try {
    await stat(dir);
  } catch {
    return {
      ok: false,
      error: `Entri trash ${trashId} tidak ditemukan (mungkin sudah di-restore / dihapus / kedaluwarsa).`,
    };
  }
  let info: TrashInfo = {
    originalPath: "",
    deletionDate: "",
    expiryDate: "",
    status: "",
    topLevelEntries: [],
  };
  try {
    info = parseTrashInfo(await readFile(join(dir, ".trashinfo"), "utf8"));
  } catch {
    // Metadata husk without .trashinfo — see docstring.
  }
  return { ok: true, dir, info };
}

/**
 * First free restore destination: the wanted path itself, else with a
 * "-restored" suffix (then "-restored-2", …) — the platform trash
 * restore renames on collision instead of overwriting, and the panel
 * mirrors it so restore never clobbers a live file.
 */
async function uniqueRestoreDest(wanted: string): Promise<string> {
  const taken = async (p: string): Promise<boolean> => {
    try {
      await lstat(p);
      return true;
    } catch {
      return false;
    }
  };
  if (!(await taken(wanted))) return wanted;
  const suffixed = `${wanted}-restored`;
  if (!(await taken(suffixed))) return suffixed;
  for (let n = 2; ; n++) {
    const candidate = `${wanted}-restored-${n}`;
    if (!(await taken(candidate))) return candidate;
  }
}

/** First `key: value` scalar of a simple YAML file (quotes stripped). */
function yamlScalar(text: string, key: string): string {
  for (const line of text.split("\n")) {
    const m = new RegExp(`^${key}:\\s*(.*)$`).exec(line);
    if (m) return unquoteYaml((m[1] ?? "").trim());
  }
  return "";
}

/** Strips one layer of YAML quoting (double quotes get \" unescaped). */
function unquoteYaml(v: string): string {
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(v);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through to the plain strip
    }
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'");
  }
  return v;
}

/**
 * Parses a SKILL.md YAML frontmatter block for the fields the panel
 * stores. Only the shapes these files actually use are handled:
 * single-line scalars (quoted or plain) and block scalars (`>-` folded /
 * `|` literal, e.g. the project-level tailscale skill's description) for
 * name/description/version/source, and tags as a flow list `[a, b]` or a
 * block list under a `tags:` key at any nesting depth
 * (metadata.hermes.tags).
 */
function parseSkillFrontmatter(content: string): {
  name: string;
  description: string;
  version: string;
  source: string;
  tags: string[];
} | null {
  if (!content.startsWith("---")) return null;
  const end = content.indexOf("\n---", 3);
  if (end < 0) return null;
  const lines = content.slice(3, end).split("\n");
  const out = { name: "", description: "", version: "", source: "", tags: [] as string[] };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const top = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (top) {
      const key = top[1] ?? "";
      let val = (top[2] ?? "").trim();
      // Block scalar (`>-`, `>`, `|-`, `|`): the value is the indented
      // lines that follow — folded joins them with spaces, literal keeps
      // line breaks. Without this the stored value is the bare `>-`.
      if (/^[>|][+-]?$/.test(val)) {
        const folded = val.startsWith(">");
        const parts: string[] = [];
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j] ?? "";
          if (next.trim() && !/^\s/.test(next)) break;
          parts.push(next.trim());
        }
        val = parts.join(folded ? " " : "\n").trim();
      } else {
        val = unquoteYaml(val);
      }
      if (key === "name" && !out.name) out.name = val;
      else if (key === "description" && !out.description) out.description = val;
      else if (key === "version" && !out.version) out.version = val;
      else if (key === "source" && !out.source) out.source = val;
      continue;
    }
    const tagLine = /^(\s*)tags:\s*(.*)$/.exec(line);
    if (tagLine) {
      const indent = (tagLine[1] ?? "").length;
      const val = (tagLine[2] ?? "").trim();
      if (val.startsWith("[")) {
        out.tags = val
          .replace(/^\[/, "")
          .replace(/\]$/, "")
          .split(",")
          .map((t) => unquoteYaml(t.trim()))
          .filter(Boolean);
      } else if (val === "") {
        // Block list: following `- item` lines more indented than `tags:`.
        const items: string[] = [];
        for (let j = i + 1; j < lines.length; j++) {
          const item = /^(\s*)-\s+(.*)$/.exec(lines[j] ?? "");
          if (!item || (item[1] ?? "").length <= indent) break;
          items.push(unquoteYaml((item[2] ?? "").trim()));
        }
        out.tags = items.filter(Boolean);
      }
    }
  }
  return out;
}

/** Parses one systemd unit file: [Unit] Description=, first ExecStart=, [Service] User=. */
function parseUnitFile(content: string): {
  description: string;
  execStart: string;
  userDirective: string;
} {
  let section = "";
  let description = "";
  let execStart = "";
  let userDirective = "";
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      section = sec[1] ?? "";
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (section === "Unit" && key === "Description" && !description) {
      description = val;
    } else if (key === "ExecStart" && !execStart) {
      execStart = val.slice(0, 300);
    } else if (section === "Service" && key === "User" && !userDirective) {
      userDirective = val;
    }
  }
  return { description, execStart, userDirective };
}

/**
 * One batched `systemctl [--user] <verb> u1.service u2.service …` call
 * returning the single state word per unit, in order. Returns null
 * when the bus is unreachable (caller falls back); when the batched
 * output does not line up with the unit count it retries per unit.
 */
async function systemctlWords(
  verb: "is-active" | "is-enabled",
  scope: "user" | "system",
  units: string[],
): Promise<string[] | null> {
  if (units.length === 0) return [];
  const userScope = scope === "user";
  const prefix = userScope ? ["--user"] : [];
  const args = [...prefix, verb, ...units.map((u) => `${u}.service`)];
  const batch = await runSystemctlCmd(args, userScope);
  if (/failed to connect to bus/i.test(batch.stderr)) return null;
  const words = batch.stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/)[0] ?? "")
    .filter((l) => l !== "");
  if (words.length === units.length) return words;
  const out: string[] = [];
  for (const u of units) {
    const r = await runSystemctlCmd(
      [...prefix, verb, `${u}.service`],
      userScope,
    );
    if (/failed to connect to bus/i.test(r.stderr)) return null;
    out.push(r.stdout.trim().split(/\s+/)[0] ?? "");
  }
  return out;
}

/** Account name for a uid from /etc/passwd ('' when not found). */
async function passwdName(uid: number): Promise<string> {
  try {
    const text = await readFile("/etc/passwd", "utf8");
    for (const line of text.split("\n")) {
      const parts = line.split(":");
      if (Number(parts[2]) === uid) return parts[0] ?? "";
    }
  } catch {
    // no passwd access — caller falls back
  }
  return "";
}

/**
 * The user-manager owner's account, derived from the manager itself:
 * `systemctl show user@0 --property=User` → uid → /etc/passwd name.
 * Fallbacks: the owner of the user unit dir, then 'root'.
 */
async function managerUserName(userUnitDir: string): Promise<string> {
  const r = await runSystemctlCmd(
    ["show", "user@0", "--property=User", "--value"],
    false,
  );
  const uid = Number.parseInt(r.stdout.trim(), 10);
  if (!Number.isNaN(uid)) {
    const name = await passwdName(uid);
    if (name) return name;
  }
  try {
    const st = await stat(userUnitDir);
    const name = await passwdName(st.uid);
    if (name) return name;
  } catch {
    // fall through
  }
  return "root";
}

/** Set of running process names (comm + argv0 basenames) from /proc. */
async function runningProcessNames(): Promise<Set<string>> {
  const names = new Set<string>();
  let pids: string[] = [];
  try {
    pids = (await readdir("/proc")).filter((e) => /^\d+$/.test(e));
  } catch {
    return names;
  }
  await Promise.all(
    pids.map(async (pid) => {
      try {
        const comm = (await readFile(`/proc/${pid}/comm`, "utf8")).trim();
        if (comm) names.add(comm);
      } catch {
        // process vanished mid-scan — fine
      }
      try {
        const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8");
        const argv0 = cmdline.split("\0")[0] ?? "";
        if (argv0) names.add(basename(argv0.replace(/^[-+@:!]+/, "")));
      } catch {
        // process vanished mid-scan — fine
      }
    }),
  );
  return names;
}

/** Binary name an ExecStart line launches (prefix chars -+@:! stripped). */
function execStartBinary(execStart: string): string {
  const first = execStart.trim().split(/\s+/)[0] ?? "";
  return basename(first.replace(/^[-+@:!]+/, ""));
}

async function scanServices(errors: string[]): Promise<ScanService[]> {
  const out: ScanService[] = [];
  const scopes: { scope: "user" | "system"; dir: string }[] = [
    { scope: "user", dir: await pickHomeDir(".config/systemd/user") },
    { scope: "system", dir: "/etc/systemd/system" },
  ];
  let managerUser = "";
  let procNames: Set<string> | null = null;
  for (const { scope, dir } of scopes) {
    let files: string[];
    try {
      files = (await readdir(dir))
        .filter((e) => e.endsWith(".service"))
        .sort();
    } catch (e) {
      errors.push(
        `services (${scope}): direktori unit tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
      );
      continue;
    }
    const units = files.map((f) => f.slice(0, -".service".length));
    const parsed = new Map<
      string,
      { description: string; execStart: string; userDirective: string }
    >();
    for (const f of files) {
      const name = f.slice(0, -".service".length);
      try {
        parsed.set(name, parseUnitFile(await readFile(join(dir, f), "utf8")));
      } catch {
        parsed.set(name, { description: "", execStart: "", userDirective: "" });
      }
    }
    if (scope === "user" && !managerUser) {
      managerUser = await managerUserName(dir);
    }
    const [statusWords, enabledWords] = await Promise.all([
      systemctlWords("is-active", scope, units),
      systemctlWords("is-enabled", scope, units),
    ]);
    if (statusWords === null && procNames === null) {
      procNames = await runningProcessNames();
    }
    units.forEach((name, i) => {
      const p = parsed.get(name) ?? {
        description: "",
        execStart: "",
        userDirective: "",
      };
      let status = statusWords?.[i] ?? "";
      if (statusWords === null) {
        // Bus unreachable: infer from live processes, like the old scan.
        const bin = execStartBinary(p.execStart);
        status =
          bin &&
          procNames !== null &&
          (procNames.has(bin) || procNames.has(bin.slice(0, 15)))
            ? "active"
            : "unknown";
      }
      out.push({
        name,
        description: p.description,
        execStart: p.execStart,
        state: status,
        scope,
        status,
        user:
          p.userDirective ||
          (scope === "system" ? "root" : managerUser || "root"),
        enabled: enabledWords?.[i] ?? "",
      });
    });
  }
  return out;
}

async function scanHooks(errors: string[]): Promise<
  {
    hookId: string;
    enabled: boolean;
    pollIntervalSecs: number | null;
    scriptPath: string;
    delivery: string;
  }[]
> {
  const dir = await pickHomeDir("hooks/definitions");
  let files: string[];
  try {
    files = (await readdir(dir)).filter((e) => e.endsWith(".json")).sort();
  } catch (e) {
    errors.push(
      `hooks: direktori definisi tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
    );
    return [];
  }
  const out: {
    hookId: string;
    enabled: boolean;
    pollIntervalSecs: number | null;
    scriptPath: string;
    delivery: string;
  }[] = [];
  for (const f of files) {
    try {
      const raw: unknown = JSON.parse(await readFile(join(dir, f), "utf8"));
      if (typeof raw !== "object" || raw === null) continue;
      const d = raw as Record<string, unknown>;
      const hookId = typeof d.id === "string" ? d.id : "";
      if (!hookId) continue;
      const deliveryRaw =
        typeof d.delivery === "object" && d.delivery !== null
          ? (d.delivery as Record<string, unknown>).surface
          : undefined;
      out.push({
        hookId,
        enabled: d.enabled === true,
        pollIntervalSecs:
          typeof d.poll_interval_secs === "number"
            ? d.poll_interval_secs
            : null,
        scriptPath: typeof d.script_path === "string" ? d.script_path : "",
        delivery: typeof deliveryRaw === "string" ? deliveryRaw : "",
      });
    } catch {
      // One unreadable definition is skipped, not a whole-source failure.
    }
  }
  return out;
}

async function scanPorts(errors: string[]): Promise<
  {
    service: string;
    port: string;
    bind: string;
    status: string;
    pid: string;
    protocol: string;
  }[]
> {
  let text = "";
  const combined = await runCmd("ss", ["-tulnp"]);
  if (combined.code === 0 && combined.stdout.trim()) {
    text = combined.stdout;
  } else {
    const [t, u] = await Promise.all([
      runCmd("ss", ["-tlnp"]),
      runCmd("ss", ["-ulnp"]),
    ]);
    text = `${t.stdout}\n${u.stdout}`;
  }
  if (!text.trim()) {
    errors.push("ports: ss tidak menghasilkan output");
    return [];
  }
  const seen = new Set<string>();
  const rows: {
    service: string;
    port: string;
    bind: string;
    status: string;
    pid: string;
    protocol: string;
  }[] = [];
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const protocol = cols[0] ?? "";
    const state = cols[1] ?? "";
    const local = cols[4] ?? "";
    if (!/^(tcp|udp)/.test(protocol)) continue;
    const colon = local.lastIndexOf(":");
    if (colon < 0) continue;
    const bind = local.slice(0, colon);
    const port = local.slice(colon + 1);
    if (!/^\d+$/.test(port)) continue;
    const rest = cols.slice(6).join(" ");
    const proc = /users:\(\("([^"]+)",pid=(\d+)/.exec(rest);
    const key = `${port}|${bind}|${protocol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      service: proc?.[1] ?? "",
      port,
      bind,
      status: state === "LISTEN" ? "LISTEN" : "",
      pid: proc?.[2] ?? "",
      protocol,
    });
  }
  rows.sort(
    (a, b) =>
      Number(a.port) - Number(b.port) || a.bind.localeCompare(b.bind),
  );
  return rows;
}

type ScanSkillRow = {
  slug: string;
  name: string;
  description: string;
  version: string;
  tags: string[];
  source: string;
  origin: "platform" | "user" | "project";
};

async function scanSkills(errors: string[]): Promise<ScanSkillRow[]> {
  const out: ScanSkillRow[] = [];
  // Dedup by slug across roots, first root wins (user → project →
  // platform): api-and-interface-design lives in both ~/skills and
  // .agents/skills, and counts once — as USER, so PROJECT shows the 9
  // net-new project skills (KANBAN #12).
  const seenSlugs = new Set<string>();
  // (a) USER + PROJECT skills — both YAML frontmatter, same parse; only
  // the root and the origin badge differ. User skills live at $MUSE_SKILLS
  // (canonical $MUSE_HOME/skills, moved from workspace/custom-skills
  // 2026-12-10); fall back to ~/skills.
  const userSkillsRoot =
    process.env.MUSE_SKILLS || (await pickHomeDir("skills"));
  const frontmatterRoots: { root: string; origin: "user" | "project" }[] = [
    { root: userSkillsRoot, origin: "user" },
    { root: await pickHomeDir("workspace/.agents/skills"), origin: "project" },
  ];
  for (const { root, origin } of frontmatterRoots) {
    let dirs: string[] | null = null;
    try {
      const entries = await readdir(root, { withFileTypes: true });
      dirs = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch (e) {
      errors.push(
        `skills (${origin}): direktori tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    if (!dirs) continue;
    for (const slug of dirs) {
      if (seenSlugs.has(slug)) continue;
      let content: string;
      try {
        content = await readFile(join(root, slug, "SKILL.md"), "utf8");
      } catch {
        continue; // no SKILL.md — not a skill dir
      }
      seenSlugs.add(slug);
      const fm = parseSkillFrontmatter(content);
      out.push({
        slug,
        name: fm?.name || slug,
        description: (fm?.description ?? "").slice(0, 500),
        version: fm?.version ?? "",
        tags: fm?.tags ?? [],
        source: fm?.source ?? "",
        origin,
      });
    }
  }
  // (b) PLATFORM skills — no frontmatter: heading + first paragraph line.
  const platRoot = "/opt/muse/skills";
  let platDirs: string[] | null = null;
  try {
    const entries = await readdir(platRoot, { withFileTypes: true });
    platDirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (e) {
    errors.push(
      `skills (platform): direktori tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  if (platDirs) {
    for (const slug of platDirs) {
      if (seenSlugs.has(slug)) continue;
      let content: string;
      try {
        content = await readFile(join(platRoot, slug, "SKILL.md"), "utf8");
      } catch {
        continue;
      }
      seenSlugs.add(slug);
      const lines = content.split("\n");
      let name = slug;
      let headingIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i] ?? "";
        if (l.startsWith("# ")) {
          name = l.slice(2).trim() || slug;
          headingIdx = i;
          break;
        }
      }
      let description = "";
      for (let i = headingIdx + 1; i < lines.length; i++) {
        const t = (lines[i] ?? "").trim();
        if (!t || t.startsWith("#") || t.startsWith("<!--")) continue;
        description = t.slice(0, 300);
        break;
      }
      out.push({
        slug,
        name,
        description,
        version: "",
        tags: [],
        source: "",
        origin: "platform",
      });
    }
  }
  return out;
}

type ScanMcpRow = {
  name: string;
  kind: string;
  description: string;
  detail: string;
  origin: "platform" | "user";
};

/**
 * Parses one connector dir into a panel row: connector.yaml scalars
 * (id/title/description) when the file exists, else the CONNECTOR.md
 * fallback (first `# ` heading + first paragraph line — a missing
 * connector.yaml is normal, never an error). Returns null when the dir
 * has neither file. `kind` mirrors `origin` (user / platform) — the
 * panel badges from origin, exactly like skills.
 */
async function parseConnectorDir(
  dirPath: string,
  dirName: string,
  origin: "platform" | "user",
): Promise<ScanMcpRow | null> {
  let yaml: string | null = null;
  try {
    yaml = await readFile(join(dirPath, "connector.yaml"), "utf8");
  } catch {
    yaml = null;
  }
  if (yaml !== null) {
    const id = yamlScalar(yaml, "id");
    const title = yamlScalar(yaml, "title");
    return {
      name: title || id || dirName,
      kind: origin,
      description: yamlScalar(yaml, "description").slice(0, 1000),
      detail: id || dirName,
      origin,
    };
  }
  try {
    const md = await readFile(join(dirPath, "CONNECTOR.md"), "utf8");
    const lines = md.split("\n");
    let name = dirName.replace(/^custom\./, "");
    let headingIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i] ?? "";
      if (l.startsWith("# ")) {
        name = l.slice(2).trim().replace(/^custom\./, "") || name;
        headingIdx = i;
        break;
      }
    }
    let description = "";
    for (let i = headingIdx + 1; i < lines.length; i++) {
      const t = (lines[i] ?? "").trim();
      if (!t || t.startsWith("#") || t.startsWith("<!--")) continue;
      description = t.slice(0, 300);
      break;
    }
    return {
      name,
      kind: origin,
      description,
      detail: dirName.replace(/^custom\./, ""),
      origin,
    };
  } catch {
    // Neither connector.yaml nor CONNECTOR.md — nothing to list.
    return null;
  }
}

async function scanMcp(errors: string[]): Promise<{
  mcpServers: ScanMcpRow[];
  systemConnectorCount: number | null;
}> {
  const out: ScanMcpRow[] = [];
  // (a) USER connectors — ~/workspace/custom-connectors (buatan sendiri).
  const userRoot = await pickHomeDir("workspace/custom-connectors");
  let userDirs: string[] | null = null;
  try {
    const entries = await readdir(userRoot, { withFileTypes: true });
    userDirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (e) {
    errors.push(
      `mcp (user): direktori custom-connectors tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  if (userDirs) {
    for (const dirName of userDirs) {
      const row = await parseConnectorDir(join(userRoot, dirName), dirName, "user");
      if (row) out.push(row);
    }
  }
  // (b) PLATFORM connectors — /opt/hatch/connectors, listed individually
  // like platform skills (previously only counted in a summary line).
  const platRoot = "/opt/hatch/connectors";
  let platDirs: string[] | null = null;
  try {
    const entries = await readdir(platRoot, { withFileTypes: true });
    platDirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (e) {
    errors.push(
      `mcp (platform): /opt/hatch/connectors tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  let systemConnectorCount: number | null = null;
  if (platDirs) {
    systemConnectorCount = platDirs.length;
    for (const dirName of platDirs) {
      const row = await parseConnectorDir(join(platRoot, dirName), dirName, "platform");
      if (row) out.push(row);
    }
  }
  return { mcpServers: out, systemConnectorCount };
}

type ScanCron = {
  cronId: string;
  title: string;
  enabled: boolean;
  schedule: string;
  scheduleKind: string;
  owner: string;
  executionKind: string;
};

/**
 * Parses one cron definition's YAML frontmatter for the fields the
 * panel stores: top-level scalars id/title/enabled/owner, the nested
 * `schedule:` block (kind/timezone/time/every/at/dow/dom/month — flow
 * lists `[Sun]` or block lists), and the nested `execution:` block's
 * kind. Only the shapes these files actually use are handled.
 */
function parseCronFrontmatter(content: string): {
  id: string;
  title: string;
  enabled: boolean;
  owner: string;
  scheduleKind: string;
  scheduleSummary: string;
  executionKind: string;
} | null {
  if (!content.startsWith("---")) return null;
  const end = content.indexOf("\n---", 3);
  if (end < 0) return null;
  const lines = content.slice(3, end).split("\n");
  const top: Record<string, string> = {};
  const sched: Record<string, string> = {};
  const exec: Record<string, string> = {};
  let block = "";
  let lastSchedKey = "";
  const listVal = (v: string): string =>
    v
      .replace(/^\[/, "")
      .replace(/\]$/, "")
      .split(",")
      .map((t) => unquoteYaml(t.trim()))
      .filter(Boolean)
      .join(", ");
  for (const line of lines) {
    const topM = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (topM) {
      block = topM[1] ?? "";
      lastSchedKey = "";
      const val = (topM[2] ?? "").trim();
      if (val) top[block] = unquoteYaml(val);
      continue;
    }
    const itemM = /^\s+-\s+(.*)$/.exec(line);
    if (itemM && block === "schedule" && lastSchedKey) {
      const cur = sched[lastSchedKey] ?? "";
      const item = unquoteYaml((itemM[1] ?? "").trim());
      sched[lastSchedKey] = cur ? `${cur}, ${item}` : item;
      continue;
    }
    const subM = /^\s{2}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (subM) {
      const key = subM[1] ?? "";
      const val = (subM[2] ?? "").trim();
      if (block === "schedule") {
        sched[key] = val.startsWith("[") ? listVal(val) : unquoteYaml(val);
        lastSchedKey = key;
      } else if (block === "execution") {
        exec[key] = unquoteYaml(val);
      }
    }
  }
  const id = top.id ?? "";
  if (!id) return null;
  const kind = sched.kind ?? "";
  const time = sched.time ?? "";
  const parts: string[] = [];
  switch (kind) {
    case "interval":
      parts.push(`interval ${sched.every ?? ""}`.trim());
      if (sched.at) parts.push(`mulai ${sched.at}`);
      break;
    case "runonce":
      parts.push(`runonce ${sched.at ?? ""}`.trim());
      break;
    case "daily":
      parts.push(`daily ${time}`.trim());
      break;
    case "weekly":
      parts.push(`weekly ${sched.dow ?? ""} ${time}`.trim());
      break;
    case "monthly":
      parts.push(`monthly tgl ${sched.dom ?? ""} ${time}`.trim());
      break;
    case "yearly":
      parts.push(`yearly ${sched.dom ?? ""}/${sched.month ?? ""} ${time}`.trim());
      break;
    default:
      parts.push(kind || "—");
  }
  if (sched.timezone) parts.push(sched.timezone);
  return {
    id,
    title: top.title ?? "",
    enabled: (top.enabled ?? "").toLowerCase() === "true",
    owner: top.owner ?? "",
    scheduleKind: kind,
    scheduleSummary: parts.join(" · "),
    executionKind: exec.kind ?? "",
  };
}

/**
 * Cron definitions: every *.md under ~/workspace/cron.d/<bucket>/
 * (bucket = secondly/minutely/hourly/daily/weekly/monthly/yearly/
 * runonce). Dirs starting with "_" (_archive, _invalid) are NOT live
 * definitions and are skipped. One unreadable/unparseable file is
 * skipped, not a whole-source failure. The frontmatter `owner:` scalar
 * is mapped verbatim onto the row ('' only when the definition itself
 * declares no owner). Roots: the homedir-resolved cron.d first, the
 * canonical /home/hatch cron.d as fallback whenever the first yields
 * zero definitions; zero definitions overall is reported as a scan
 * error, never a silent empty result.
 */
async function scanCrons(errors: string[]): Promise<ScanCron[]> {
  const byId = new Map<string, ScanCron>();
  const readDir = async (dir: string) => {
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
    } catch {
      return;
    }
    for (const f of files) {
      try {
        const parsed = parseCronFrontmatter(await readFile(join(dir, f), "utf8"));
        if (!parsed || byId.has(parsed.id)) continue;
        byId.set(parsed.id, {
          cronId: parsed.id,
          title: parsed.title,
          enabled: parsed.enabled,
          schedule: parsed.scheduleSummary,
          scheduleKind: parsed.scheduleKind,
          owner: parsed.owner,
          executionKind: parsed.executionKind,
        });
      } catch {
        // One unreadable definition is skipped.
      }
    }
  };
  const scanRoot = async (root: string): Promise<boolean> => {
    let entries: { name: string; isDir: boolean }[];
    try {
      const raw = await readdir(root, { withFileTypes: true });
      entries = raw.map((e) => ({ name: e.name, isDir: e.isDirectory() }));
    } catch {
      return false;
    }
    await readDir(root);
    for (const e of entries) {
      if (!e.isDir || e.name.startsWith("_")) continue;
      await readDir(join(root, e.name));
    }
    return true;
  };
  // The definitions live in the operator's home. The privileged worker's
  // homedir() normally IS that home, but if it ever resolves elsewhere
  // (service environment, redeploy), a stat-able-but-wrong/empty cron.d
  // there would silently yield zero rows — and an empty OWNER column for
  // every job. So: scan the resolved root first, and whenever it yields
  // nothing, also scan the canonical /home/hatch root and merge by id.
  const primary = await pickHomeDir("workspace/cron.d");
  const canonical = "/home/hatch/workspace/cron.d";
  const primaryOk = await scanRoot(primary);
  if (byId.size === 0 && primary !== canonical) {
    await scanRoot(canonical);
  }
  if (!primaryOk && byId.size === 0) {
    errors.push("crons: direktori cron.d tidak bisa dibaca");
  } else if (byId.size === 0) {
    // Zero definitions read is a scan failure, never a silent success:
    // surface it so applyScan keeps the previous cron rows instead of
    // replacing them with an empty, owner-less snapshot.
    errors.push(
      "crons: tidak ada definisi terbaca di ~/workspace/cron.d (scan cron kosong — baris lama dipertahankan)",
    );
  }
  return [...byId.values()].sort((a, b) => a.cronId.localeCompare(b.cronId));
}

/**
 * The full scan: keeper first (so user-unit state comes from the real
 * bus), then every section in parallel. Never throws — a section that
 * fails wholesale comes back empty with a scanError note.
 */
async function scanHostSnapshot(): Promise<{
  services: ScanService[];
  hooks: Awaited<ReturnType<typeof scanHooks>>;
  ports: Awaited<ReturnType<typeof scanPorts>>;
  skills: Awaited<ReturnType<typeof scanSkills>>;
  mcpServers: ScanMcpRow[];
  crons: ScanCron[];
  systemConnectorCount: number | null;
  scanError: string | null;
}> {
  if (!(await userManagerActive())) {
    await runKeeper();
  }
  const errors: string[] = [];
  const [services, hooks, ports, skills, mcp, crons] = await Promise.all([
    scanServices(errors),
    scanHooks(errors),
    scanPorts(errors),
    scanSkills(errors),
    scanMcp(errors),
    scanCrons(errors),
  ]);
  return {
    services,
    hooks,
    ports,
    skills,
    mcpServers: mcp.mcpServers,
    crons,
    systemConnectorCount: mcp.systemConnectorCount,
    scanError: errors.length > 0 ? errors.join("; ") : null,
  };
}
