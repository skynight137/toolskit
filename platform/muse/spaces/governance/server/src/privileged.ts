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
//
// fm* bridges are the File Manager tab (moved in from the standalone
// File Manager space, 2026-12-12; itself a port of the toolskit
// file-manager.js v1.0.0 feature set): every handler works on the REAL
// host filesystem rooted at /home/hatch. Paths arriving from the
// actions are root-relative ("workspace/notes.md"); each handler
// resolves them against the root and refuses anything that escapes it
// — lexically (`..`) or via a symlink (realpath check). Nothing inside
// the root is otherwise locked: at the owner's explicit request
// (2026-12-08) there is no secret-path gate, so .ssh contents, .env
// files, keys and credentials are fully readable, editable,
// downloadable and deletable like any other file — this is the owner's
// own VM and their own files. fm* handlers never throw: failures come
// back in the `error` field (Indonesian, operator-facing) and the
// action layer turns a non-empty error into a thrown action error.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import {
cp,
lstat,
mkdir,
open,
readFile,
readdir,
realpath,
rename,
rm,
rmdir,
stat,
unlink,
writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";

/** Host keeper that repairs dbus + the user-manager config link + user@0. */
const KEEPER_PATH = "/usr/local/sbin/user-manager-keeper.sh";

// ---------- File Manager (fm*) constants & helpers ----------

const FM_ROOT = "/home/hatch";

/** Text previews are capped so a huge log cannot freeze the page. */
const FM_TEXT_PREVIEW_MAX = 512 * 1024;
/** Media/PDF previews and downloads cross the action boundary as base64. */
const FM_BINARY_MAX = 20 * 1024 * 1024;
const FM_DOWNLOAD_MAX = 32 * 1024 * 1024;
/** Uploads / saves: decoded byte cap for one writeFile call. */
const FM_WRITE_MAX = 32 * 1024 * 1024;
/** sha256 is streamed, but still capped to keep the call bounded. */
const FM_HASH_MAX = 256 * 1024 * 1024;

const fmEntrySchema = z.object({
  name: z.string(),
  kind: z.enum(["dir", "file"]),
  size: z.number(),
  mtimeMs: z.number(),
  category: z.string(),
  secret: z.boolean(),
});

// ---------- path safety ----------

/**
 * Resolves a root-relative path to an absolute path inside FM_ROOT.
 * Returns an Indonesian error string when the path escapes the root.
 */
function fmResolveRel(rel: string): { abs: string } | { error: string } {
  const clean = rel.replace(/^\/+/, "");
  const abs = resolve(FM_ROOT, clean);
  if (abs !== FM_ROOT && !abs.startsWith(FM_ROOT + sep)) {
    return { error: "Jalur di luar root /home/hatch ditolak." };
  }
  return { abs };
}

/**
 * Symlink-escape check: the real path of an existing target (or of the
 * parent, for not-yet-created files) must stay inside the real root.
 */
async function fmConfined(abs: string): Promise<boolean> {
  const realRoot = await realpath(FM_ROOT).catch(() => FM_ROOT);
  let target = abs;
  for (;;) {
    try {
      const real = await realpath(target);
      return real === realRoot || real.startsWith(realRoot + sep);
    } catch {
      const parent = dirname(target);
      if (parent === target) return false;
      target = parent;
    }
  }
}

// ---------- file typing (mirrors file-manager.js tables) ----------

const FM_IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif", ".svg"]);
const FM_VIDEO_EXT = new Set([".mp4", ".webm", ".ogv", ".mov"]);
const FM_AUDIO_EXT = new Set([".mp3", ".wav", ".ogg", ".m4a", ".flac"]);
const FM_ARCHIVE_EXT = new Set([".zip", ".tar", ".gz", ".tgz", ".rar", ".7z", ".bz2"]);
const FM_CODE_EXT = new Set([
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".py", ".rb", ".go", ".rs",
  ".java", ".c", ".h", ".cpp", ".cc", ".hpp", ".cs", ".php", ".swift", ".kt",
  ".kts", ".scala", ".lua", ".pl", ".r", ".dart", ".vue", ".sh", ".bash",
  ".zsh", ".ps1", ".sql", ".graphql", ".gql", ".dockerfile",
]);
const FM_TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".log", ".csv", ".json", ".jsonc", ".yaml",
  ".yml", ".toml", ".ini", ".conf", ".cfg", ".xml", ".html", ".htm", ".css",
  ".scss", ".less", ".properties", ".gitignore", ".editorconfig", ".pub",
  // systemd units + friends (INI-shaped text; a .service must never
  // be classified binary — see also the content sniff in fmReadFile,
  // which is the actual guarantee for unknown extensions).
  ".service", ".timer", ".socket", ".mount", ".automount", ".target",
  ".path", ".slice", ".scope", ".desktop", ".rules", ".list", ".sources",
  ".text", ".asc", ".pem", ".crt",
]);
const FM_CODE_NAMES = new Set(["dockerfile", "makefile", "brewfile", "gradlew"]);
/** Extensionless names that are plain text (SSH config/keys, dot-env style). */
const FM_TEXT_NAMES = new Set([
  "config", "authorized_keys", "known_hosts",
  "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
]);

const FM_MIME: Record<string, string> = {
  ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".js": "application/javascript", ".mjs": "application/javascript",
  ".json": "application/json", ".xml": "application/xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp",
  ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/plain",
  ".mp4": "video/mp4", ".webm": "video/webm", ".ogv": "video/ogg",
  ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".wav": "audio/wav",
  ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".flac": "audio/flac",
  ".zip": "application/zip", ".csv": "text/csv",
};

function fmExtOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i).toLowerCase() : "";
}

function fmCategoryOf(name: string, isDir: boolean): string {
  if (isDir) return "folder";
  const lower = name.toLowerCase();
  // .env / .env.local / … are plain text and must open in the text editor.
  if (lower === ".env" || lower.startsWith(".env.")) return "text";
  if (FM_TEXT_NAMES.has(lower)) return "text";
  const ext = fmExtOf(name);
  if (FM_IMAGE_EXT.has(ext)) return "image";
  if (FM_VIDEO_EXT.has(ext)) return "video";
  if (FM_AUDIO_EXT.has(ext)) return "audio";
  if (ext === ".pdf") return "pdf";
  if (FM_ARCHIVE_EXT.has(ext)) return "archive";
  if (FM_CODE_EXT.has(ext) || FM_CODE_NAMES.has(name.toLowerCase())) return "code";
  if (FM_TEXT_EXT.has(ext)) return "text";
  return "file";
}

function fmMimeOf(name: string): string {
  return FM_MIME[fmExtOf(name)] ?? "application/octet-stream";
}

/** Content sniff for the preview rule (operator, 2026-12-12): every
 *  file at or under the preview size limit can be reviewed, whatever
 *  its extension — classification by name must never refuse a
 *  preview under that limit (a museagent-worker.service was shown
 *  as "binary, no inline preview"). So preview decides by CONTENT:
 *  valid UTF-8 without NUL/control bytes renders as text (and is
 *  editable); anything else renders as a hex dump (reviewable, not
 *  editable — the client keys that off category "binary"). */
function fmLooksBinary(buf: Buffer): boolean {
  let controls = 0;
  for (const byte of buf) {
    if (byte === 0) return true;
    // Allowed controls: tab, LF, VT, FF, CR, ESC (ANSI-colored logs).
    if (
      byte < 0x20 &&
      byte !== 0x09 &&
      byte !== 0x0a &&
      byte !== 0x0b &&
      byte !== 0x0c &&
      byte !== 0x0d &&
      byte !== 0x1b
    ) {
      controls++;
    } else if (byte === 0x7f) {
      controls++;
    }
  }
  if (buf.length > 0 && controls / buf.length > 0.01) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

/** Classic 16-bytes-per-line hex dump with ASCII gutter, so a true
 *  binary under the preview limit is still reviewable inline. */
function fmHexDump(buf: Buffer): string {
  const lines: string[] = [];
  for (let off = 0; off < buf.length; off += 16) {
    const chunk = buf.subarray(off, off + 16);
    const hex = [...chunk]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(" ");
    const ascii = [...chunk]
      .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "."))
      .join("");
    lines.push(
      `${off.toString(16).padStart(8, "0")}  ${hex.padEnd(47)}  |${ascii}|`,
    );
  }
  return lines.join("\n");
}

/** Drop a trailing incomplete UTF-8 sequence (a truncated preview
 *  can cut a multi-byte character in half; without this the sniff
 *  would misread a big text file as binary). */
function fmTrimIncompleteUtf8(buf: Buffer): Buffer {
  for (let back = 1; back <= 4 && back <= buf.length; back++) {
    const byte = buf[buf.length - back] ?? 0;
    if (byte < 0x80) return buf;
    if ((byte & 0xc0) === 0xc0) {
      const expected =
        (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : 4;
      return back < expected ? buf.subarray(0, buf.length - back) : buf;
    }
  }
  return buf;
}

/** Read at most `max` bytes from the head of a file (truncated
 *  preview of an oversized file without loading it whole). */
async function fmReadHead(abs: string, max: number): Promise<Buffer> {
  const handle = await open(abs, "r");
  try {
    const buf = Buffer.alloc(max);
    const { bytesRead } = await handle.read(buf, 0, max, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function fmErrText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Delete one entry; shared by the single and checklist (multi)
 *  delete handlers so confinement and recursive rules never drift. */
async function fmDeleteOne(
  path: string,
  recursive: boolean,
): Promise<{ error: string }> {
  const r = fmResolveRel(path);
  if ("error" in r) return { error: r.error };
  if (r.abs === FM_ROOT) return { error: "Root tidak bisa dihapus." };
  if (!(await fmConfined(r.abs))) {
    return { error: "Jalur keluar dari root lewat symlink ditolak." };
  }
  try {
    const st = await stat(r.abs);
    if (st.isDirectory()) {
      if (recursive) await rm(r.abs, { recursive: true, force: true });
      else await rmdir(r.abs);
    } else {
      await unlink(r.abs);
    }
    return { error: "" };
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENOTEMPTY") {
      return {
        error:
          "Folder tidak kosong — hapus rekursif untuk menghapus beserta isinya.",
      };
    }
    return { error: `Gagal menghapus: ${fmErrText(e)}` };
  }
}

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
    // Host-scanned sections only (services/ports/skills/mcp, from the
    // enabled scan-paths.json checklist rows). CRON and HOOKS are NOT
    // scanned from directories: they come from the agent tools
    // cron.list / hooks.list via the refresh agent task (or HEARTBEAT).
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
      systemConnectorCount: z.number().nullable(),
      scanError: z.string().nullable(),
    }),
    capabilities: ["fs.read", "process.exec"],
    // The scan itself is seconds; the headroom covers a keeper revival
    // of a down user manager (dbus + user@0 + unit restarts) first.
    timeoutMs: 180000,
  },
  readScanPaths: {
    request: z.object({}),
    response: z.object({
      // The scan-path checklist (scan-paths.json), defaults filled in
      // for any category the file does not declare yet.
      paths: z.object({
        services: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
        skills: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
        mcp: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
      }),
      file: z.string(),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 15000,
  },
  writeScanPaths: {
    request: z.object({ paths: z.object({
        services: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
        skills: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
        mcp: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
      }) }),
    response: z.object({
      error: z.string(),
      paths: z.object({
        services: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
        skills: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
        mcp: z.array(z.object({ path: z.string().min(1).max(1024), origin: z.string().min(1).max(50), enabled: z.boolean() })).max(100),
      }),
      file: z.string(),
    }),
    capabilities: ["fs.read", "fs.write"],
    timeoutMs: 15000,
  },
  fmListDir: {
    request: z.object({
      path: z.string().max(1024),
      showHidden: z.boolean(),
    }),
    response: z.object({
      error: z.string(),
      path: z.string(),
      entries: z.array(
        z.object({
          name: z.string(),
          kind: z.enum(["dir", "file"]),
          size: z.number(),
          mtimeMs: z.number(),
          category: z.string(),
          secret: z.boolean(),
        }),
      ),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 20000,
  },
  fmStatPath: {
    request: z.object({ path: z.string().max(1024) }),
    response: z.object({
      error: z.string(),
      kind: z.enum(["dir", "file", "missing"]),
      name: z.string(),
      size: z.number(),
      mtimeMs: z.number(),
      category: z.string(),
      secret: z.boolean(),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 15000,
  },
  fmReadFile: {
    request: z.object({
      path: z.string().max(1024),
      mode: z.enum(["preview", "download"]),
    }),
    response: z.object({
      error: z.string(),
      name: z.string(),
      size: z.number(),
      mtimeMs: z.number(),
      category: z.string(),
      mimeType: z.string(),
      encoding: z.enum(["text", "base64", "none"]),
      content: z.string(),
      tooLarge: z.boolean(),
      // Preview only: content is the first FM_TEXT_PREVIEW_MAX
      // bytes of a larger file (client shows a truncation notice,
      // offers the full download, and disables editing).
      truncated: z.boolean(),
      secret: z.boolean(),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 60000,
  },
  fmWriteFile: {
    request: z.object({
      path: z.string().max(1024),
      base64: z.string().max(48_000_000),
      overwrite: z.boolean(),
    }),
    response: z.object({ error: z.string(), size: z.number() }),
    capabilities: ["fs.write"],
    timeoutMs: 120000,
  },
  fmDeleteEntry: {
    request: z.object({
      path: z.string().max(1024),
      recursive: z.boolean(),
    }),
    response: z.object({ error: z.string() }),
    capabilities: ["fs.write"],
    timeoutMs: 60000,
  },
  fmRenameEntry: {
    request: z.object({
      path: z.string().max(1024),
      newName: z.string().min(1).max(255),
    }),
    response: z.object({ error: z.string() }),
    capabilities: ["fs.write"],
    timeoutMs: 20000,
  },
  fmMakeDir: {
    request: z.object({
      dirPath: z.string().max(1024),
      name: z.string().min(1).max(255),
    }),
    response: z.object({ error: z.string() }),
    capabilities: ["fs.write"],
    timeoutMs: 20000,
  },
  fmSha256File: {
    request: z.object({ path: z.string().max(1024) }),
    response: z.object({
      error: z.string(),
      sha256: z.string(),
      size: z.number(),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 120000,
  },
  fmCreateArchive: {
    request: z.object({
      path: z.string().max(1024),
      format: z.enum(["zip", "tar.gz"]),
    }),
    response: z.object({
      error: z.string(),
      // Root-relative path + name + byte size of the archive created
      // next to the target ('' / 0 when error is set).
      archivePath: z.string(),
      name: z.string(),
      size: z.number(),
    }),
    capabilities: ["fs.write", "process.exec"],
    // A large folder can take a while to compress.
    timeoutMs: 300000,
  },
  fmDeleteEntries: {
    request: z.object({
      paths: z.array(z.string().min(1).max(1024)).min(1).max(500),
      recursive: z.boolean(),
    }),
    response: z.object({
      results: z.array(z.object({ path: z.string(), error: z.string() })),
    }),
    capabilities: ["fs.write"],
    timeoutMs: 300000,
  },
  fmCreateArchiveEntries: {
    request: z.object({
      paths: z.array(z.string().min(1).max(1024)).min(1).max(500),
      format: z.enum(["zip", "tar.gz"]),
    }),
    response: z.object({
      error: z.string(),
      archivePath: z.string(),
      name: z.string(),
      size: z.number(),
    }),
    capabilities: ["fs.write", "process.exec"],
    timeoutMs: 300000,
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
    // The enabled SERVICE dirs of the scan-path checklist, unioned per
    // scope — the same dirs the scan enumerates. A scope with no enabled
    // dir is [] (its rows are filtered out); a scope whose enabled dirs
    // are ALL unreadable is null (rows left unfiltered, not blanked).
    const { paths } = await readScanPathsConfig();
    const perScope = async (scope: string): Promise<string[] | null> => {
      const dirs = paths.services.filter(
        (e) => e.enabled && e.origin === scope,
      );
      if (dirs.length === 0) return [];
      const names = new Set<string>();
      let readAny = false;
      for (const entry of dirs) {
        try {
          for (const e of await readdir(expandScanPath(entry.path))) {
            if (e.endsWith(".service"))
              names.add(e.slice(0, -".service".length));
          }
          readAny = true;
        } catch {
          // one unreadable dir does not blank the scope
        }
      }
      return readAny ? [...names].sort() : null;
    };
    const [user, system] = await Promise.all([
      perScope("user"),
      perScope("system"),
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
  async readScanPaths() {
    return readScanPathsConfig();
  },
  async writeScanPaths(args) {
    const file = await scanPathsFile();
    const paths: ScanPathsConfig = {
      services: normalizeScanPathRows(args.paths.services, "services"),
      skills: normalizeScanPathRows(args.paths.skills, "skills"),
      mcp: normalizeScanPathRows(args.paths.mcp, "mcp"),
    };
    // normalize drops rows it cannot accept; a count change means the
    // caller sent something invalid — refuse loudly instead of saving
    // a silently shortened checklist.
    for (const category of ["services", "skills", "mcp"] as const) {
      if (paths[category].length !== args.paths[category].length) {
        return {
          error:
            "Ada path yang tidak valid atau duplikat (path harus diawali ~/ atau /, dan asal harus sesuai kategorinya) — checklist tidak disimpan.",
          paths: (await readScanPathsConfig()).paths,
          file,
        };
      }
    }
    try {
      await writeFile(
        file,
        JSON.stringify(
          {
            comment:
              "Governance scan path checklist (Xi 2026-12-14): default paths, user checks/unchecks and adds new paths in the SCAN PATHS menu; the host scan reads enabled entries only. Agent-tool lists (cron.list, hooks.list) are NOT here — Refresh wakes the agent via an agent task, and HEARTBEAT can save the same lists with agent tools.",
            ...paths,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
    } catch (e) {
      return {
        error: `Checklist path gagal disimpan (${file}): ${e instanceof Error ? e.message : String(e)}`,
        paths: (await readScanPathsConfig()).paths,
        file,
      };
    }
    return { error: "", paths, file };
  },
  async fmListDir(args) {
    const empty = { path: args.path, entries: [] as z.infer<typeof fmEntrySchema>[] };
    const r = fmResolveRel(args.path);
    if ("error" in r) return { error: r.error, ...empty };
    if (!(await fmConfined(r.abs))) {
      return { error: "Jalur keluar dari root lewat symlink ditolak.", ...empty };
    }
    let dirents: Dirent[];
    try {
      dirents = await readdir(r.abs, { withFileTypes: true });
    } catch (e) {
      return { error: `Folder tidak bisa dibaca: ${fmErrText(e)}`, ...empty };
    }
    const entries: z.infer<typeof fmEntrySchema>[] = [];
    for (const d of dirents) {
      if (!args.showHidden && d.name.startsWith(".")) continue;
      const childAbs = join(r.abs, d.name);
      let isDir = d.isDirectory();
      let size = 0;
      let mtimeMs = 0;
      try {
        const st = await stat(childAbs);
        isDir = st.isDirectory();
        size = isDir ? 0 : st.size;
        mtimeMs = st.mtimeMs;
      } catch {
        try {
          const lst = await lstat(childAbs);
          mtimeMs = lst.mtimeMs;
        } catch {
          // Vanished mid-listing — keep the row with zeroed metadata.
        }
      }
      entries.push({
        name: d.name,
        kind: isDir ? "dir" : "file",
        size,
        mtimeMs,
        category: fmCategoryOf(d.name, isDir),
        secret: false,
      });
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const norm = relative(FM_ROOT, r.abs).split(sep).join("/");
    return { error: "", path: norm, entries };
  },

  async fmStatPath(args) {
    const missing = {
      kind: "missing" as const,
      name: basename(args.path) || "~",
      size: 0,
      mtimeMs: 0,
      category: "file",
      secret: false,
    };
    const r = fmResolveRel(args.path);
    if ("error" in r) return { error: r.error, ...missing };
    if (!(await fmConfined(r.abs))) {
      return { error: "Jalur keluar dari root lewat symlink ditolak.", ...missing };
    }
    try {
      const st = await stat(r.abs);
      const isDir = st.isDirectory();
      return {
        error: "",
        kind: isDir ? ("dir" as const) : ("file" as const),
        name: basename(r.abs) || "~",
        size: isDir ? 0 : st.size,
        mtimeMs: st.mtimeMs,
        category: fmCategoryOf(basename(r.abs), isDir),
        secret: false,
      };
    } catch {
      return { error: "", ...missing };
    }
  },

  async fmReadFile(args) {
    const blank = {
      name: basename(args.path),
      size: 0,
      mtimeMs: 0,
      category: "file",
      mimeType: "application/octet-stream",
      encoding: "none" as const,
      content: "",
      tooLarge: false,
      truncated: false,
      secret: false,
    };
    const r = fmResolveRel(args.path);
    if ("error" in r) return { error: r.error, ...blank };
    if (!(await fmConfined(r.abs))) {
      return { error: "Jalur keluar dari root lewat symlink ditolak.", ...blank };
    }
    let st;
    try {
      st = await stat(r.abs);
    } catch (e) {
      return { error: `Berkas tidak bisa dibaca: ${fmErrText(e)}`, ...blank };
    }
    if (st.isDirectory()) {
      return { error: "Itu folder, bukan berkas.", ...blank };
    }
    const name = basename(r.abs);
    const category = fmCategoryOf(name, false);
    const base = {
      error: "",
      ...blank,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      category,
      mimeType: fmMimeOf(name),
    };
    const textLike = category === "text" || category === "code";
    const previewableMedia =
      category === "image" ||
      category === "video" ||
      category === "audio" ||
      category === "pdf";
    if (args.mode === "preview" && !previewableMedia) {
      // Preview rule (operator, 2026-12-12): the SIZE limit is the
      // only gate — every file at or under FM_TEXT_PREVIEW_MAX
      // (512 KB, the anti-lag limit for numbered/highlighted
      // rendering on a phone) can be reviewed inline whatever its
      // type/extension. Content decides the rendering: text-like
      // bytes come back as text (category normalized to "text"
      // when the name did not say so, e.g. .service or an unknown
      // extension — editable in the client); true binary comes
      // back as a hex dump with category "binary" (reviewable,
      // not editable). Above the limit the preview is TRUNCATED
      // at the limit (truncated: true) instead of refused — the
      // client shows a clear notice, offers the full download,
      // and disables editing so a save can never overwrite the
      // whole file with its first 512 KB.
      const truncated = st.size > FM_TEXT_PREVIEW_MAX;
      try {
        const buf = truncated
          ? fmTrimIncompleteUtf8(
              await fmReadHead(r.abs, FM_TEXT_PREVIEW_MAX),
            )
          : await readFile(r.abs);
        if (fmLooksBinary(buf)) {
          return {
            ...base,
            category: "binary",
            encoding: "text" as const,
            content: fmHexDump(buf),
            truncated,
          };
        }
        return {
          ...base,
          category: textLike ? category : "text",
          encoding: "text" as const,
          content: buf.toString("utf8"),
          truncated,
        };
      } catch (e) {
        return { error: `Berkas tidak bisa dibaca: ${fmErrText(e)}`, ...blank };
      }
    }
    const cap = args.mode === "download" ? FM_DOWNLOAD_MAX : FM_BINARY_MAX;
    if (st.size > cap) return { ...base, tooLarge: true };
    try {
      const buf = await readFile(r.abs);
      return { ...base, encoding: "base64" as const, content: buf.toString("base64") };
    } catch (e) {
      return { error: `Berkas tidak bisa dibaca: ${fmErrText(e)}`, ...blank };
    }
  },

  async fmWriteFile(args) {
    const r = fmResolveRel(args.path);
    if ("error" in r) return { error: r.error, size: 0 };
    if (!(await fmConfined(r.abs))) {
      return { error: "Jalur keluar dari root lewat symlink ditolak.", size: 0 };
    }
    const buf = Buffer.from(args.base64, "base64");
    if (buf.length > FM_WRITE_MAX) {
      return { error: `Ukuran melebihi batas tulis ${FM_WRITE_MAX} byte.`, size: 0 };
    }
    try {
      await writeFile(r.abs, buf, { flag: args.overwrite ? "w" : "wx" });
      return { error: "", size: buf.length };
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "EEXIST") {
        return { error: `Berkas "${basename(r.abs)}" sudah ada.`, size: 0 };
      }
      return { error: `Gagal menulis berkas: ${fmErrText(e)}`, size: 0 };
    }
  },

  async fmDeleteEntry(args) {
    return fmDeleteOne(args.path, args.recursive);
  },

  async fmRenameEntry(args) {
    const newName = args.newName.trim();
    if (!newName || newName.includes("/") || newName === "." || newName === "..") {
      return { error: "Nama baru tidak valid." };
    }
    const r = fmResolveRel(args.path);
    if ("error" in r) return { error: r.error };
    if (r.abs === FM_ROOT) return { error: "Root tidak bisa diganti nama." };
    if (!(await fmConfined(r.abs))) {
      return { error: "Jalur keluar dari root lewat symlink ditolak." };
    }
    const dest = join(dirname(r.abs), newName);
    try {
      await stat(dest);
      return { error: `Sudah ada item bernama "${newName}".` };
    } catch {
      // Destination free — proceed.
    }
    try {
      await rename(r.abs, dest);
      return { error: "" };
    } catch (e) {
      return { error: `Gagal mengganti nama: ${fmErrText(e)}` };
    }
  },

  async fmMakeDir(args) {
    const name = args.name.trim();
    if (!name || name.includes("/") || name === "." || name === "..") {
      return { error: "Nama folder tidak valid." };
    }
    const parent = fmResolveRel(args.dirPath);
    if ("error" in parent) return { error: parent.error };
    if (!(await fmConfined(parent.abs))) {
      return { error: "Jalur keluar dari root lewat symlink ditolak." };
    }
    try {
      await mkdir(join(parent.abs, name));
      return { error: "" };
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "EEXIST") return { error: `Sudah ada item bernama "${name}".` };
      return { error: `Gagal membuat folder: ${fmErrText(e)}` };
    }
  },

  async fmSha256File(args) {
    const r = fmResolveRel(args.path);
    if ("error" in r) return { error: r.error, sha256: "", size: 0 };
    if (!(await fmConfined(r.abs))) {
      return { error: "Jalur keluar dari root lewat symlink ditolak.", sha256: "", size: 0 };
    }
    let st;
    try {
      st = await stat(r.abs);
    } catch (e) {
      return { error: `Berkas tidak bisa dibaca: ${fmErrText(e)}`, sha256: "", size: 0 };
    }
    if (st.isDirectory()) return { error: "Itu folder, bukan berkas.", sha256: "", size: 0 };
    if (st.size > FM_HASH_MAX) {
      return { error: "Berkas terlalu besar untuk di-hash dari sini.", sha256: "", size: st.size };
    }
    try {
      const hash = createHash("sha256");
      await new Promise<void>((resolvePromise, reject) => {
        const stream = createReadStream(r.abs);
        stream.on("data", (chunk) => hash.update(chunk as Buffer));
        stream.on("end", () => resolvePromise());
        stream.on("error", reject);
      });
      return { error: "", sha256: hash.digest("hex"), size: st.size };
    } catch (e) {
      return { error: `Gagal menghitung hash: ${fmErrText(e)}`, sha256: "", size: st.size };
    }
  },

  async fmCreateArchive(args) {
    const blank = { archivePath: "", name: "", size: 0 };
    const r = fmResolveRel(args.path);
    if ("error" in r) return { error: r.error, ...blank };
    if (r.abs === FM_ROOT) return { error: "Root tidak bisa diarsipkan.", ...blank };
    if (!(await fmConfined(r.abs))) {
      return { error: "Jalur keluar dari root lewat symlink ditolak.", ...blank };
    }
    try {
      await stat(r.abs);
    } catch (e) {
      return { error: `Target tidak bisa dibaca: ${fmErrText(e)}`, ...blank };
    }
    const parentAbs = dirname(r.abs);
    const base = basename(r.abs);
    const ext = args.format === "zip" ? ".zip" : ".tar.gz";
    // First free name: <base>.zip, then <base>-2.zip, <base>-3.zip, …
    let outName = `${base}${ext}`;
    for (let n = 2; ; n++) {
      try {
        await stat(join(parentAbs, outName));
        outName = `${base}-${n}${ext}`;
      } catch {
        break;
      }
    }
    const outAbs = join(parentAbs, outName);
    try {
      if (args.format === "zip") {
        await execFileAsync("zip", ["-r", "-q", outAbs, base], {
          cwd: parentAbs,
          timeout: 280000,
          maxBuffer: 16 * 1024 * 1024,
        });
      } else {
        await execFileAsync("tar", ["-czf", outAbs, "-C", parentAbs, base], {
          timeout: 280000,
          maxBuffer: 16 * 1024 * 1024,
        });
      }
    } catch (e) {
      // Drop a partial archive so a failed run leaves no broken file.
      await unlink(outAbs).catch(() => undefined);
      return { error: `Gagal membuat arsip: ${fmErrText(e)}`, ...blank };
    }
    try {
      const st = await stat(outAbs);
      const rel = relative(FM_ROOT, outAbs).split(sep).join("/");
      return { error: "", archivePath: rel, name: outName, size: st.size };
    } catch (e) {
      return { error: `Arsip dibuat tapi tidak bisa dibaca ulang: ${fmErrText(e)}`, ...blank };
    }
  },

  async fmDeleteEntries(args) {
    // Sequential, per-item results: one failure (non-empty folder
    // without recursive, vanished file) never hides the rest.
    const results: { path: string; error: string }[] = [];
    for (const path of [...new Set(args.paths)]) {
      const r = await fmDeleteOne(path, args.recursive);
      results.push({ path, error: r.error });
    }
    return { results };
  },

  async fmCreateArchiveEntries(args) {
    const blank = { archivePath: "", name: "", size: 0 };
    const paths = [...new Set(args.paths)];
    const absList: string[] = [];
    for (const path of paths) {
      const r = fmResolveRel(path);
      if ("error" in r) return { error: r.error, ...blank };
      if (r.abs === FM_ROOT)
        return { error: "Root tidak bisa diarsipkan.", ...blank };
      if (!(await fmConfined(r.abs))) {
        return {
          error: `Jalur keluar dari root lewat symlink ditolak: ${path}`,
          ...blank,
        };
      }
      try {
        await stat(r.abs);
      } catch {
        return { error: `Target tidak bisa dibaca: ${path}`, ...blank };
      }
      absList.push(r.abs);
    }
    const parentAbs = dirname(absList[0] ?? FM_ROOT);
    if (absList.some((a) => dirname(a) !== parentAbs)) {
      return {
        error: "Semua item tercentang harus berada di folder yang sama.",
        ...blank,
      };
    }
    const folder = parentAbs === FM_ROOT ? "home-hatch" : basename(parentAbs);
    const base = `${folder}-pilihan`;
    const ext = args.format === "zip" ? ".zip" : ".tar.gz";
    let outName = `${base}${ext}`;
    for (let n = 2; ; n++) {
      try {
        await stat(join(parentAbs, outName));
        outName = `${base}-${n}${ext}`;
      } catch {
        break;
      }
    }
    const outAbs = join(parentAbs, outName);
    // ./ prefix: a name starting with "-" can never read as a flag.
    const names = absList.map((a) => `./${basename(a)}`);
    try {
      if (args.format === "zip") {
        await execFileAsync("zip", ["-r", "-q", outAbs, ...names], {
          cwd: parentAbs,
          timeout: 280000,
          maxBuffer: 16 * 1024 * 1024,
        });
      } else {
        await execFileAsync(
          "tar",
          ["-czf", outAbs, "-C", parentAbs, ...names],
          { timeout: 280000, maxBuffer: 16 * 1024 * 1024 },
        );
      }
    } catch (e) {
      await unlink(outAbs).catch(() => undefined);
      return { error: `Gagal membuat arsip: ${fmErrText(e)}`, ...blank };
    }
    try {
      const st = await stat(outAbs);
      const rel = relative(FM_ROOT, outAbs).split(sep).join("/");
      return { error: "", archivePath: rel, name: outName, size: st.size };
    } catch (e) {
      return {
        error: `Arsip dibuat tapi tidak bisa dibaca ulang: ${fmErrText(e)}`,
        ...blank,
      };
    }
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
//   ports: live `ss -tulnp` only — one row per socket, deduped on
//     port+bind+protocol, sorted by numeric port.
//   skills / mcp / services dirs: the ENABLED rows of the scan-path
//     checklist (scan-paths.json, edited in the SCAN PATHS menu —
//     defaults ~/skills user, ~/workspace/custom-skills project,
//     /opt/muse/skills platform; ~/workspace/custom-connectors user,
//     /opt/hatch/connectors platform; systemd user/system unit dirs).
//     Skills parse YAML frontmatter when present, else the first `# `
//     heading + paragraph line; connectors parse connector.yaml, else
//     the CONNECTOR.md fallback. CRON and HOOKS are not scanned here:
//     the agent lists them with cron.list / hooks.list (refresh agent
//     task, or HEARTBEAT) and saves them through saveAgentLists.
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

/* ---------------- Scan path checklist (scan-paths.json) ----------------
 * Operator, 2026-12-14: the scan no longer hardcodes its directories.
 * scan-paths.json (next to this Space) holds the DEFAULT path list per
 * scanned category; the SCAN PATHS menu checks/unchecks rows and adds
 * new paths, and the host scan reads enabled rows only. Menus the agent
 * can list with its own tools (CRON via cron.list, HOOKS via hooks.list)
 * are deliberately not here — Refresh wakes the agent with an agent task
 * to save those lists, and HEARTBEAT can do the same with agent tools.
 * PORT is live `ss`, TRASH is the platform trash store read live. */

type ScanPathEntry = { path: string; origin: string; enabled: boolean };
type ScanPathsConfig = {
  services: ScanPathEntry[];
  skills: ScanPathEntry[];
  mcp: ScanPathEntry[];
};
type ScanPathCategory = keyof ScanPathsConfig;

const SCAN_PATH_DEFAULTS: ScanPathsConfig = {
  services: [
    { path: "~/.config/systemd/user", origin: "user", enabled: true },
    { path: "/etc/systemd/system", origin: "system", enabled: true },
  ],
  skills: [
    { path: "~/skills", origin: "user", enabled: true },
    { path: "~/workspace/custom-skills", origin: "project", enabled: true },
    { path: "/opt/muse/skills", origin: "platform", enabled: true },
  ],
  mcp: [
    { path: "~/workspace/custom-connectors", origin: "user", enabled: true },
    { path: "/opt/hatch/connectors", origin: "platform", enabled: true },
  ],
};

const SCAN_PATH_ORIGINS: Record<ScanPathCategory, string[]> = {
  services: ["user", "system"],
  skills: ["user", "project", "platform"],
  mcp: ["user", "platform"],
};

const SCAN_PATHS_CANONICAL =
  "/home/hatch/workspace/ts-spaces/governance/scan-paths.json";

/** scan-paths.json location: the bridge cwd first, else the Space dir. */
async function scanPathsFile(): Promise<string> {
  for (const candidate of [
    join(process.cwd(), "scan-paths.json"),
    SCAN_PATHS_CANONICAL,
  ]) {
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  return SCAN_PATHS_CANONICAL;
}

/** One category from untrusted JSON: valid rows only, deduped by path.
 *  A category the file does not declare falls back to the defaults; a
 *  declared empty list is respected (nothing scanned for it). */
function normalizeScanPathRows(
  raw: unknown,
  category: ScanPathCategory,
): ScanPathEntry[] {
  if (!Array.isArray(raw)) return SCAN_PATH_DEFAULTS[category];
  const seen = new Set<string>();
  const out: ScanPathEntry[] = [];
  for (const row of raw) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const path = typeof r.path === "string" ? r.path.trim() : "";
    const origin = typeof r.origin === "string" ? r.origin : "";
    if (!path || seen.has(path)) continue;
    if (!SCAN_PATH_ORIGINS[category].includes(origin)) continue;
    if (path !== "~" && !path.startsWith("~/") && !path.startsWith("/"))
      continue;
    seen.add(path);
    out.push({ path, origin, enabled: r.enabled !== false });
  }
  return out;
}

async function readScanPathsConfig(): Promise<{
  paths: ScanPathsConfig;
  file: string;
}> {
  const file = await scanPathsFile();
  let parsed: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof raw === "object" && raw !== null)
      parsed = raw as Record<string, unknown>;
  } catch {
    // Missing/unreadable file: every category shows its defaults.
  }
  return {
    file,
    paths: {
      services: normalizeScanPathRows(parsed.services, "services"),
      skills: normalizeScanPathRows(parsed.skills, "skills"),
      mcp: normalizeScanPathRows(parsed.mcp, "mcp"),
    },
  };
}

/** Checklist path → absolute (~ is the operator home, /home/hatch). */
function expandScanPath(path: string): string {
  if (path === "~") return FM_ROOT;
  if (path.startsWith("~/")) return join(FM_ROOT, path.slice(2));
  return path;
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

async function scanServices(
  errors: string[],
  entries: ScanPathEntry[],
): Promise<ScanService[]> {
  const out: ScanService[] = [];
  // Enabled checklist rows only; a unit in two dirs of one scope counts
  // once (first dir wins).
  const scopes = entries
    .filter((e) => e.enabled)
    .map((e) => ({
      scope: (e.origin === "system" ? "system" : "user") as
        | "user"
        | "system",
      dir: expandScanPath(e.path),
      label: e.path,
    }));
  const seenUnits = new Set<string>();
  let managerUser = "";
  let procNames: Set<string> | null = null;
  for (const { scope, dir, label } of scopes) {
    let files: string[];
    try {
      files = (await readdir(dir))
        .filter((e) => e.endsWith(".service"))
        .sort()
        .filter((f) => {
          const key = `${scope}|${f}`;
          if (seenUnits.has(key)) return false;
          seenUnits.add(key);
          return true;
        });
    } catch (e) {
      errors.push(
        `services (${scope} ${label}): direktori unit tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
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

async function scanSkills(
  errors: string[],
  entries: ScanPathEntry[],
): Promise<ScanSkillRow[]> {
  const out: ScanSkillRow[] = [];
  // Enabled checklist rows in list order; dedup by slug across roots,
  // first root wins (defaults: user -> project -> platform).
  const seenSlugs = new Set<string>();
  for (const entry of entries.filter((e) => e.enabled)) {
    const root = expandScanPath(entry.path);
    const origin = entry.origin as "platform" | "user" | "project";
    let dirs: string[] | null = null;
    try {
      const found = await readdir(root, { withFileTypes: true });
      dirs = found.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch (e) {
      errors.push(
        `skills (${origin} ${entry.path}): direktori tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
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
      if (fm && (fm.name || fm.description)) {
        out.push({
          slug,
          name: fm.name || slug,
          description: fm.description.slice(0, 500),
          version: fm.version,
          tags: fm.tags,
          source: fm.source,
          origin,
        });
        continue;
      }
      // No frontmatter (platform skills): first `# ` heading + first
      // paragraph line after it.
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
      out.push({ slug, name, description, version: "", tags: [], source: "", origin });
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

async function scanMcp(
  errors: string[],
  entries: ScanPathEntry[],
): Promise<{
  mcpServers: ScanMcpRow[];
  systemConnectorCount: number | null;
}> {
  const out: ScanMcpRow[] = [];
  const seen = new Set<string>();
  let systemConnectorCount: number | null = null;
  for (const entry of entries.filter((e) => e.enabled)) {
    const root = expandScanPath(entry.path);
    const origin = entry.origin as "platform" | "user";
    let dirs: string[] | null = null;
    try {
      const found = await readdir(root, { withFileTypes: true });
      dirs = found.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch (e) {
      errors.push(
        `mcp (${origin} ${entry.path}): direktori tidak bisa dibaca (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    if (!dirs) continue;
    if (origin === "platform")
      systemConnectorCount = (systemConnectorCount ?? 0) + dirs.length;
    for (const dirName of dirs) {
      const key = `${origin}|${dirName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = await parseConnectorDir(join(root, dirName), dirName, origin);
      if (row) out.push(row);
    }
  }
  return { mcpServers: out, systemConnectorCount };
}

/**
 * The host scan: keeper first (so user-unit state comes from the real
 * bus), then every host section in parallel, reading the enabled
 * scan-path checklist rows. Never throws — a section that fails
 * wholesale comes back empty with a scanError note. CRON/HOOKS are not
 * here (agent tools, see the checklist comment above).
 */
async function scanHostSnapshot(): Promise<{
  services: ScanService[];
  ports: Awaited<ReturnType<typeof scanPorts>>;
  skills: Awaited<ReturnType<typeof scanSkills>>;
  mcpServers: ScanMcpRow[];
  systemConnectorCount: number | null;
  scanError: string | null;
}> {
  if (!(await userManagerActive())) {
    await runKeeper();
  }
  const errors: string[] = [];
  const { paths } = await readScanPathsConfig();
  const [services, ports, skills, mcp] = await Promise.all([
    scanServices(errors, paths.services),
    scanPorts(errors),
    scanSkills(errors, paths.skills),
    scanMcp(errors, paths.mcp),
  ]);
  return {
    services,
    ports,
    skills,
    mcpServers: mcp.mcpServers,
    systemConnectorCount: mcp.systemConnectorCount,
    scanError: errors.length > 0 ? errors.join("; ") : null,
  };
}
