// File Manager tab — browse and manage the real files under /home/hatch.
//
// Moved in from the standalone File Manager space (2026-12-12) as a tab
// of the Governance panel; feature set unchanged (itself a port of the
// toolskit file-manager.js v1.0.0): breadcrumb + go-to-path bar, folder
// listing with sorting and in-folder search, inline preview for
// text/code/images/audio/video/PDF with inline text editing, download,
// upload (with overwrite prompt), rename, delete, mkdir, SHA-256.
// All data comes from the fm* typed actions (live host filesystem via
// the privileged bridge); nothing is cached as a local copy except
// in-flight form input. The section stays mounted while other tabs are
// open (App hides it), so path / preview / edit draft survive tab
// switches.
//
// Features added 2026-12-12 (operator): (1) word-wrap toggle in the
// text preview / editor (persisted in localStorage, default on);
// (2) bookmarks — full root-relative paths persisted server-side in
// the fm_bookmarks table; a dir bookmark navigates, a file bookmark
// opens its preview directly (the click re-stats via the same go-to
// path flow); (3) archive — create a .zip / .tar.gz of any file or
// folder next to the target (fmCreateArchive bridge), then download
// it or find it in the refreshed listing; (4) line numbers + syntax
// highlighting in the text/code preview AND editor (highlight.js
// core + selected grammars, language by extension/shebang; the
// editor is a transparent textarea over the highlighted lines, so
// numbers stay aligned with wrap on or off; both toggles persist
// in localStorage, default on; very large files fall back to the
// plain rendering to stay responsive); (5) preview-by-size rule —
// every non-media file at or under the 512 KB preview limit is
// reviewable inline whatever its extension (server content-sniffs:
// text renders/edits as text, true binary renders as a hex dump);
// above the limit the preview is truncated at 512 KB with a clear
// notice + full-download button, and editing is disabled so a
// save can never overwrite the file with its truncated head;
// (6) copy to clipboard — "Salin isi" copies a text file's full
// content (from the preview action row and the per-item ⋯ menu;
// a truncated preview fetches the whole file via the download
// action first, capped at 8 MB, and binary/media content is
// refused with a notice instead of copying a hex dump), and
// "Salin path absolut" copies /home/hatch/<rel> for a file or
// folder (same two places). Both confirm via the notice toast,
// and the preview buttons briefly flip to "Tersalin".
// (7) checklist multi-file action (2026-12-17, operator): a
// checkbox on every row + "Semua" for the visible listing;
// checks live in the current folder only (cleared on navigation,
// kept when a search filter hides them). The bottom action bar
// offers Unduh .zip (one archive, then download), Arsipkan…
// (.zip/.tar.gz), Salin path (absolute, one per line), Bookmark,
// and Hapus… (exact names listed, explicit recursive centang,
// per-item results — failures stay checked and visible).
// Server: fmDeleteEntries / fmCreateArchiveEntries bridges.
//
// Panel integration (2026-12-12, operator review): there is NO refresh
// button of its own anymore — the panel's global Refresh is the only
// one, and on this tab App scopes it to the fm-listDir / fm-preview
// queries only (no governance scan, other tabs untouched). The search
// box, New Folder, Unggah, and show/hidden-hidden buttons live in the
// panel's menu-bar toolbar (the slot other tabs use for the table/board
// toggle), and the "serving: /home/hatch/…" line is the subtitle under
// the FILE MANAGER tab name. That is why `path` / `showHidden` are
// owned by App and passed in, and folder-new / upload are triggered
// through the imperative handle below (dialog + file input stay here).

import {
useDeferredValue,
useEffect,
useImperativeHandle,
useMemo,
useRef,
useState,
type Dispatch,
type ReactNode,
type Ref,
type SetStateAction,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
bytesToBase64,
fileToBase64,
setFailureNoticeText,
} from "@hatch/space-sdk/client";
import { PdfViewer } from "@hatch/space-sdk/pdf";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import {
Archive,
ArrowLeft,
ArrowUp,
Bookmark,
BookmarkCheck,
Check,
ChevronRight,
ClipboardCopy,
Download,
Eye,
File,
FileCode,
FileText,
Film,
Folder,
FolderPlus,
Hash,
Image as ImageIcon,
ListOrdered,
MoreVertical,
Music,
Palette,
Pencil,
Route,
Trash2,
WrapText,
X,
} from "lucide-react";
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
// Syntax highlighting: highlight.js CORE + only the grammars this
// panel previews (not the full/common bundle — keeps the client
// small). Token colors live in theme.css (--code-* + .hljs-*).
import hljs from "highlight.js/lib/core";
import langBash from "highlight.js/lib/languages/bash";
import langC from "highlight.js/lib/languages/c";
import langCpp from "highlight.js/lib/languages/cpp";
import langCsharp from "highlight.js/lib/languages/csharp";
import langCss from "highlight.js/lib/languages/css";
import langDart from "highlight.js/lib/languages/dart";
import langDiff from "highlight.js/lib/languages/diff";
import langDockerfile from "highlight.js/lib/languages/dockerfile";
import langGo from "highlight.js/lib/languages/go";
import langGraphql from "highlight.js/lib/languages/graphql";
import langIni from "highlight.js/lib/languages/ini";
import langJava from "highlight.js/lib/languages/java";
import langJavascript from "highlight.js/lib/languages/javascript";
import langJson from "highlight.js/lib/languages/json";
import langKotlin from "highlight.js/lib/languages/kotlin";
import langLess from "highlight.js/lib/languages/less";
import langLua from "highlight.js/lib/languages/lua";
import langMakefile from "highlight.js/lib/languages/makefile";
import langMarkdown from "highlight.js/lib/languages/markdown";
import langPerl from "highlight.js/lib/languages/perl";
import langPhp from "highlight.js/lib/languages/php";
import langPowershell from "highlight.js/lib/languages/powershell";
import langPython from "highlight.js/lib/languages/python";
import langR from "highlight.js/lib/languages/r";
import langRuby from "highlight.js/lib/languages/ruby";
import langRust from "highlight.js/lib/languages/rust";
import langScala from "highlight.js/lib/languages/scala";
import langScss from "highlight.js/lib/languages/scss";
import langSql from "highlight.js/lib/languages/sql";
import langSwift from "highlight.js/lib/languages/swift";
import langTypescript from "highlight.js/lib/languages/typescript";
import langXml from "highlight.js/lib/languages/xml";
import langYaml from "highlight.js/lib/languages/yaml";

for (const [name, grammar] of [
  ["bash", langBash],
  ["c", langC],
  ["cpp", langCpp],
  ["csharp", langCsharp],
  ["css", langCss],
  ["dart", langDart],
  ["diff", langDiff],
  ["dockerfile", langDockerfile],
  ["go", langGo],
  ["graphql", langGraphql],
  ["ini", langIni],
  ["java", langJava],
  ["javascript", langJavascript],
  ["json", langJson],
  ["kotlin", langKotlin],
  ["less", langLess],
  ["lua", langLua],
  ["makefile", langMakefile],
  ["markdown", langMarkdown],
  ["perl", langPerl],
  ["php", langPhp],
  ["powershell", langPowershell],
  ["python", langPython],
  ["r", langR],
  ["ruby", langRuby],
  ["rust", langRust],
  ["scala", langScala],
  ["scss", langScss],
  ["sql", langSql],
  ["swift", langSwift],
  ["typescript", langTypescript],
  ["xml", langXml],
  ["yaml", langYaml],
] as const) {
  hljs.registerLanguage(name, grammar);
}

const FIELDS = actionFields<typeof Actions>();

setFailureNoticeText((error) =>
  error instanceof Error ? error.message : undefined,
);

type Entry = ApiResponse<typeof api, "fmListDir">["entries"][number];
type Preview = ApiResponse<typeof api, "fmPreviewFile">;
type SortField = "name" | "size" | "modified";

function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

function parentPath(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(0, i) : "";
}

function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

function formatDate(ms: number): string {
  if (!ms) return "—";
  return new Intl.DateTimeFormat("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

/** Absolute host path for a root-relative FM path ('' = the root). */
function absPath(rel: string): string {
  return rel ? `/home/hatch/${rel}` : "/home/hatch";
}

/** Copy text to the clipboard; false when the browser refuses
 *  (sandboxed iframe without clipboard permission, non-secure
 *  context, …). Falls back to a hidden textarea + execCommand
 *  for contexts where the async Clipboard API is unavailable. */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the execCommand path.
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Copy text that still has to be fetched. ClipboardItem accepts a
 *  promise, which keeps the click's user activation alive while
 *  the fetch runs (a plain writeText after an await can be
 *  refused for losing activation). A fetch failure is rethrown so
 *  the caller can show its real message; only a clipboard refusal
 *  returns false. */
async function copyPromiseToClipboard(p: Promise<string>): Promise<boolean> {
  let fetchError: unknown = null;
  const tracked = p.catch((e: unknown) => {
    fetchError = e;
    throw e;
  });
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": tracked.then(
            (t) => new Blob([t], { type: "text/plain" }),
          ),
        }),
      ]);
      return true;
    }
  } catch {
    if (fetchError) throw fetchError;
    // ClipboardItem path refused — try the plain write below.
  }
  try {
    return await copyToClipboard(await p);
  } catch (e) {
    if (fetchError) throw fetchError;
    throw e;
  }
}

/** Cap for "Salin isi": past this, clipboard payloads get unwieldy
 *  on a phone — the notice points at Unduh instead. */
const FM_COPY_MAX_BYTES = 8 * 1024 * 1024;

/** Full text content of a file for "Salin isi". The preview action
 *  decides text-vs-binary by content (same sniff as the preview
 *  rule), so a hex dump is never copied as if it were the file;
 *  a truncated preview (>512 KB) fetches the whole file through
 *  the download action and decodes it as UTF-8. Throws with an
 *  operator-facing message when there is nothing sensible to copy. */
async function fetchTextContent(relPath: string): Promise<string> {
  const prev = await api.fmPreviewFile({ path: relPath });
  if (prev.encoding !== "text" || prev.category === "binary") {
    throw new Error(
      "Isi berkas ini bukan teks (biner/media) — tidak ada yang disalin. Gunakan Unduh untuk mengambil berkasnya.",
    );
  }
  if (!prev.truncated) {
    if (!prev.content)
      throw new Error("Berkas kosong — tidak ada isi untuk disalin.");
    return prev.content;
  }
  if (prev.size > FM_COPY_MAX_BYTES) {
    throw new Error(
      `Isi berkas ini ${humanSize(prev.size)} — terlalu besar untuk disalin ke clipboard (maks ${humanSize(FM_COPY_MAX_BYTES)}). Gunakan Unduh.`,
    );
  }
  const full = await api.fmDownloadFile({ path: relPath });
  let text: string;
  try {
    const bin = atob(full.content);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(
      "Isi berkas ini bukan teks UTF-8 yang valid — tidak ada yang disalin. Gunakan Unduh untuk mengambil berkasnya.",
    );
  }
  if (!text) throw new Error("Berkas kosong — tidak ada isi untuk disalin.");
  if (text.includes("\0")) {
    throw new Error(
      "Isi berkas ini biner — tidak ada yang disalin. Gunakan Unduh untuk mengambil berkasnya.",
    );
  }
  return text;
}

function EntryIcon({ entry, className }: { entry: Entry; className?: string }) {
  const cls = className ?? "h-5 w-5 shrink-0";
  if (entry.kind === "dir")
    return <Folder className={cls} style={{ color: "var(--accent)" }} aria-hidden />;
  switch (entry.category) {
    case "image":
      return <ImageIcon className={cls} aria-hidden />;
    case "video":
      return <Film className={cls} aria-hidden />;
    case "audio":
      return <Music className={cls} aria-hidden />;
    case "code":
      return <FileCode className={cls} aria-hidden />;
    case "text":
    case "pdf":
      return <FileText className={cls} aria-hidden />;
    case "archive":
      return <Archive className={cls} aria-hidden />;
    default:
      return <File className={cls} aria-hidden />;
  }
}

/** Centered modal shell (bottom sheet on phones). */
function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-[var(--surface)] p-4 pb-safe shadow-xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-semibold text-[var(--text)]">{title}</h2>
          <button
            type="button"
            aria-label="Tutup"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--dim)]"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function RenameDialog({
  entry,
  fullPath,
  onClose,
  onDone,
  onError,
}: {
  entry: Entry;
  fullPath: string;
  onClose: () => void;
  onDone: () => void;
  onError: (msg: string) => void;
}) {
  const [name, setName] = useState(entry.name);
  const [nameError, setNameError] = useState("");
  const mut = useMutation({
    mutationFn: async (v: { path: string; newName: string }) =>
      api.fmRenameEntry(v),
    onSuccess: () => {
      onDone();
      onClose();
    },
    onError: (e) => onError(e instanceof Error ? e.message : String(e)),
  });
  return (
    <Dialog title="Ganti nama" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) {
            setNameError("Nama tidak boleh kosong.");
            return;
          }
          setNameError("");
          mut.mutate({ path: fullPath, newName: name.trim() });
        }}
      >
        <label htmlFor="fm-rename-name" className="text-sm text-[var(--dim)]">
          Nama baru untuk item ini
        </label>
        <input
          id="fm-rename-name"
          {...FIELDS.fmRenameEntry.newName}
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          className="mt-1 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 font-data text-sm text-[var(--text)]"
        />
        {nameError ? (
          <p className="mt-1 text-sm" style={{ color: "var(--stop)" }}>
            {nameError}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={mut.isPending}
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-[var(--on-accent)] disabled:opacity-50"
          style={{ backgroundColor: "var(--accent)" }}
        >
          <Check className="h-4 w-4" aria-hidden />
          {mut.isPending ? "Menyimpan…" : "Simpan nama baru"}
        </button>
      </form>
    </Dialog>
  );
}

function MkdirDialog({
  dirPath,
  onClose,
  onDone,
  onError,
}: {
  dirPath: string;
  onClose: () => void;
  onDone: () => void;
  onError: (msg: string) => void;
}) {
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState("");
  const mut = useMutation({
    mutationFn: async (v: { dirPath: string; name: string }) =>
      api.fmMakeDir(v),
    onSuccess: () => {
      onDone();
      onClose();
    },
    onError: (e) => onError(e instanceof Error ? e.message : String(e)),
  });
  return (
    <Dialog title="Folder baru" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) {
            setNameError("Nama folder tidak boleh kosong.");
            return;
          }
          setNameError("");
          mut.mutate({ dirPath, name: name.trim() });
        }}
      >
        <label htmlFor="fm-mkdir-name" className="text-sm text-[var(--dim)]">
          Nama folder di{" "}
          <span className="font-data">{dirPath ? `~/${dirPath}` : "~"}</span>
        </label>
        <input
          id="fm-mkdir-name"
          {...FIELDS.fmMakeDir.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          className="mt-1 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 font-data text-sm text-[var(--text)]"
        />
        {nameError ? (
          <p className="mt-1 text-sm" style={{ color: "var(--stop)" }}>
            {nameError}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={mut.isPending}
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-[var(--on-accent)] disabled:opacity-50"
          style={{ backgroundColor: "var(--accent)" }}
        >
          <FolderPlus className="h-4 w-4" aria-hidden />
          {mut.isPending ? "Membuat…" : "Buat folder"}
        </button>
      </form>
    </Dialog>
  );
}

function DeleteDialog({
  entry,
  fullPath,
  onClose,
  onDone,
  onError,
}: {
  entry: Entry;
  fullPath: string;
  onClose: () => void;
  onDone: () => void;
  onError: (msg: string) => void;
}) {
  const [recursive, setRecursive] = useState(false);
  const mut = useMutation({
    mutationFn: async (v: { path: string; recursive: boolean }) =>
      api.fmDeleteEntry(v),
    onSuccess: () => {
      onDone();
      onClose();
    },
    onError: (e) => onError(e instanceof Error ? e.message : String(e)),
  });
  return (
    <Dialog title="Hapus item" onClose={onClose}>
      <p className="text-sm text-[var(--text)]">
        Hapus{" "}
        <span className="font-data font-medium">{entry.name}</span>
        {entry.kind === "dir" ? " (folder)" : ""}? Tindakan ini tidak bisa
        dibatalkan.
      </p>
      {entry.kind === "dir" ? (
        <label className="mt-3 flex min-h-9 items-center gap-2 text-sm text-[var(--text)]">
          <input
            type="checkbox"
            checked={recursive}
            onChange={(e) => setRecursive(e.target.checked)}
            className="h-4 w-4"
          />
          Hapus beserta seluruh isinya
        </label>
      ) : null}
      <div className="mt-4 flex gap-2">
        <button
          type="button"
          onClick={onClose}
          className="flex-1 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
        >
          Batal
        </button>
        <button
          type="button"
          disabled={mut.isPending}
          onClick={() => mut.mutate({ path: fullPath, recursive })}
          className="flex flex-1 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-white disabled:opacity-50"
          style={{ backgroundColor: "var(--stop)" }}
        >
          <Trash2 className="h-4 w-4" aria-hidden />
          {mut.isPending ? "Menghapus…" : "Hapus"}
        </button>
      </div>
    </Dialog>
  );
}

function ArchiveDialog({
  entry,
  fullPath,
  onClose,
  onDone,
  onDownloadPath,
  onError,
}: {
  entry: Entry;
  fullPath: string;
  onClose: () => void;
  onDone: () => void;
  onDownloadPath: (path: string) => void;
  onError: (msg: string) => void;
}) {
  const [format, setFormat] = useState<"zip" | "tar.gz">("zip");
  const [result, setResult] = useState<{
    archivePath: string;
    name: string;
    size: number;
  } | null>(null);
  const mut = useMutation({
    mutationFn: async (v: { path: string; format: "zip" | "tar.gz" }) =>
      api.fmCreateArchive(v),
    onSuccess: (r) => {
      setResult(r);
      onDone();
    },
    onError: (e) => onError(e instanceof Error ? e.message : String(e)),
  });
  return (
    <Dialog title="Buat arsip" onClose={onClose}>
      {result ? (
        <div>
          <p className="text-sm text-[var(--text)]">
            Arsip dibuat:{" "}
            <span className="font-data font-medium">{result.name}</span> (
            {humanSize(result.size)}) — tersimpan di folder yang sama
            dengan item aslinya dan muncul di daftar berkas.
          </p>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
            >
              Tutup
            </button>
            <button
              type="button"
              onClick={() => onDownloadPath(result.archivePath)}
              className="flex flex-1 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-[var(--on-accent)]"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Download className="h-4 w-4" aria-hidden />
              Unduh arsip
            </button>
          </div>
        </div>
      ) : (
        <div>
          <p className="text-sm text-[var(--text)]">
            Arsipkan{" "}
            <span className="font-data font-medium">{entry.name}</span>
            {entry.kind === "dir" ? " (folder beserta seluruh isinya)" : ""}.
            Berkas arsip dibuat di folder yang sama.
          </p>
          <div
            className="mt-3 flex gap-2"
            role="radiogroup"
            aria-label="Format arsip"
          >
            {(["zip", "tar.gz"] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="radio"
                aria-checked={format === f}
                onClick={() => setFormat(f)}
                className="flex-1 rounded-[var(--radius)] border px-4 py-2 font-data text-sm font-medium"
                style={{
                  borderColor:
                    format === f ? "var(--accent)" : "var(--border)",
                  color:
                    format === f ? "var(--accent-ink)" : "var(--text)",
                  backgroundColor:
                    format === f ? "var(--surface2)" : undefined,
                }}
              >
                .{f}
              </button>
            ))}
          </div>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={mut.isPending}
              onClick={() => mut.mutate({ path: fullPath, format })}
              className="flex flex-1 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-[var(--on-accent)] disabled:opacity-50"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Archive className="h-4 w-4" aria-hidden />
              {mut.isPending ? "Mengarsipkan…" : "Buat arsip"}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** Checklist (multi) delete: exact checked names are listed first,
 *  recursive is an explicit centang when folders are included, and
 *  per-item failures stay visible in the dialog instead of a toast
 *  that scrolls away. */
function MultiDeleteDialog({
  entries: initialEntries,
  dirPath,
  onClose,
  onDone,
  onError,
}: {
  entries: Entry[];
  dirPath: string;
  onClose: () => void;
  onDone: (results: { path: string; error: string }[]) => void;
  onError: (msg: string) => void;
}) {
  // Snapshot: onDone prunes the parent checks to failures only,
  // and this dialog's title/counts must stay about the original set.
  const [entries] = useState(initialEntries);
  const [recursive, setRecursive] = useState(false);
  const [failures, setFailures] = useState<
    { path: string; error: string }[] | null
  >(null);
  const dirs = entries.filter((e) => e.kind === "dir").length;
  const mut = useMutation({
    mutationFn: async () =>
      api.fmDeleteEntries({
        paths: entries.map((e) => joinPath(dirPath, e.name)),
        recursive,
      }),
    onSuccess: (r) => {
      onDone(r.results);
      const failed = r.results.filter((x) => x.error);
      if (failed.length === 0) onClose();
      else setFailures(failed);
    },
    onError: (e) => onError(e instanceof Error ? e.message : String(e)),
  });
  return (
    <Dialog title={`Hapus ${entries.length} item tercentang`} onClose={onClose}>
      {failures ? (
        <div>
          <p className="text-sm text-[var(--text)]">
            {entries.length - failures.length} item terhapus,{" "}
            {failures.length} gagal dan tetap tercentang:
          </p>
          <ul className="mt-2 max-h-48 overflow-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-2 text-xs">
            {failures.map((f) => (
              <li key={f.path} className="py-1">
                <span className="font-data text-[var(--text)]">{f.path}</span>
                <span className="block" style={{ color: "var(--stop)" }}>
                  {f.error}
                </span>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={onClose}
            className="mt-4 w-full rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
          >
            Tutup
          </button>
        </div>
      ) : (
        <div>
          <p className="text-sm text-[var(--text)]">
            Hapus {entries.length} item ini
            {dirs > 0 ? ` (${dirs} folder)` : ""}? Tindakan ini tidak bisa
            dibatalkan.
          </p>
          <ul className="mt-2 max-h-48 overflow-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-2 font-data text-xs text-[var(--text)]">
            {entries.map((e) => (
              <li key={e.name} className="truncate py-0.5">
                {e.name}
                {e.kind === "dir" ? "/" : ""}
              </li>
            ))}
          </ul>
          {dirs > 0 ? (
            <label className="mt-3 flex min-h-9 items-center gap-2 text-sm text-[var(--text)]">
              <input
                type="checkbox"
                checked={recursive}
                onChange={(e) => setRecursive(e.target.checked)}
                className="h-4 w-4"
              />
              Hapus folder beserta seluruh isinya
            </label>
          ) : null}
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={mut.isPending}
              onClick={() => mut.mutate()}
              className="flex flex-1 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-white disabled:opacity-50"
              style={{ backgroundColor: "var(--stop)" }}
            >
              <Trash2 className="h-4 w-4" aria-hidden />
              {mut.isPending ? "Menghapus…" : `Hapus ${entries.length} item`}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** Checklist (multi) archive: one .zip / .tar.gz holding every
 *  checked item, written in the current folder. */
function MultiArchiveDialog({
  entries,
  dirPath,
  onClose,
  onDone,
  onDownloadPath,
  onError,
}: {
  entries: Entry[];
  dirPath: string;
  onClose: () => void;
  onDone: () => void;
  onDownloadPath: (path: string) => void;
  onError: (msg: string) => void;
}) {
  const [format, setFormat] = useState<"zip" | "tar.gz">("zip");
  const [result, setResult] = useState<{
    archivePath: string;
    name: string;
    size: number;
  } | null>(null);
  const mut = useMutation({
    mutationFn: async () =>
      api.fmCreateArchiveEntries({
        paths: entries.map((e) => joinPath(dirPath, e.name)),
        format,
      }),
    onSuccess: (r) => {
      setResult(r);
      onDone();
    },
    onError: (e) => onError(e instanceof Error ? e.message : String(e)),
  });
  return (
    <Dialog title={`Arsipkan ${entries.length} item tercentang`} onClose={onClose}>
      {result ? (
        <div>
          <p className="text-sm text-[var(--text)]">
            Arsip dibuat:{" "}
            <span className="font-data font-medium">{result.name}</span> (
            {humanSize(result.size)}) — tersimpan di folder ini dan muncul
            di daftar berkas.
          </p>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
            >
              Tutup
            </button>
            <button
              type="button"
              onClick={() => onDownloadPath(result.archivePath)}
              className="flex flex-1 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-[var(--on-accent)]"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Download className="h-4 w-4" aria-hidden />
              Unduh arsip
            </button>
          </div>
        </div>
      ) : (
        <div>
          <p className="text-sm text-[var(--text)]">
            Satu berkas arsip berisi {entries.length} item tercentang
            (folder beserta seluruh isinya), dibuat di folder ini.
          </p>
          <div
            className="mt-3 flex gap-2"
            role="radiogroup"
            aria-label="Format arsip massal"
          >
            {(["zip", "tar.gz"] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="radio"
                aria-checked={format === f}
                onClick={() => setFormat(f)}
                className="flex-1 rounded-[var(--radius)] border px-4 py-2 font-data text-sm font-medium"
                style={{
                  borderColor: format === f ? "var(--accent)" : "var(--border)",
                  color: format === f ? "var(--accent-ink)" : "var(--text)",
                  backgroundColor:
                    format === f ? "var(--surface2)" : undefined,
                }}
              >
                .{f}
              </button>
            ))}
          </div>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={mut.isPending}
              onClick={() => mut.mutate()}
              className="flex flex-1 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-[var(--on-accent)] disabled:opacity-50"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Archive className="h-4 w-4" aria-hidden />
              {mut.isPending ? "Mengarsipkan…" : "Buat arsip"}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** Extension (or well-known name) → highlight.js language + label.
 *  Plain text (.txt/.log/.csv/…) deliberately maps to null: line
 *  numbers still show, but no grammar colors it. */
const FM_LANGUAGE: Record<string, { lang: string; label: string }> = {
  ts: { lang: "typescript", label: "TypeScript" },
  mts: { lang: "typescript", label: "TypeScript" },
  cts: { lang: "typescript", label: "TypeScript" },
  tsx: { lang: "typescript", label: "TSX" },
  js: { lang: "javascript", label: "JavaScript" },
  mjs: { lang: "javascript", label: "JavaScript" },
  cjs: { lang: "javascript", label: "JavaScript" },
  jsx: { lang: "javascript", label: "JSX" },
  py: { lang: "python", label: "Python" },
  sh: { lang: "bash", label: "Shell" },
  bash: { lang: "bash", label: "Bash" },
  zsh: { lang: "bash", label: "Zsh" },
  ps1: { lang: "powershell", label: "PowerShell" },
  json: { lang: "json", label: "JSON" },
  jsonc: { lang: "json", label: "JSONC" },
  yaml: { lang: "yaml", label: "YAML" },
  yml: { lang: "yaml", label: "YAML" },
  toml: { lang: "ini", label: "TOML" },
  ini: { lang: "ini", label: "INI" },
  conf: { lang: "ini", label: "Config" },
  cfg: { lang: "ini", label: "Config" },
  properties: { lang: "ini", label: "Properties" },
  editorconfig: { lang: "ini", label: "EditorConfig" },
  md: { lang: "markdown", label: "Markdown" },
  markdown: { lang: "markdown", label: "Markdown" },
  html: { lang: "xml", label: "HTML" },
  htm: { lang: "xml", label: "HTML" },
  xml: { lang: "xml", label: "XML" },
  svg: { lang: "xml", label: "SVG" },
  vue: { lang: "xml", label: "Vue" },
  css: { lang: "css", label: "CSS" },
  scss: { lang: "scss", label: "SCSS" },
  less: { lang: "less", label: "Less" },
  sql: { lang: "sql", label: "SQL" },
  rs: { lang: "rust", label: "Rust" },
  go: { lang: "go", label: "Go" },
  java: { lang: "java", label: "Java" },
  c: { lang: "c", label: "C" },
  h: { lang: "c", label: "C" },
  cpp: { lang: "cpp", label: "C++" },
  cc: { lang: "cpp", label: "C++" },
  hpp: { lang: "cpp", label: "C++" },
  cs: { lang: "csharp", label: "C#" },
  php: { lang: "php", label: "PHP" },
  rb: { lang: "ruby", label: "Ruby" },
  swift: { lang: "swift", label: "Swift" },
  kt: { lang: "kotlin", label: "Kotlin" },
  kts: { lang: "kotlin", label: "Kotlin" },
  scala: { lang: "scala", label: "Scala" },
  lua: { lang: "lua", label: "Lua" },
  pl: { lang: "perl", label: "Perl" },
  r: { lang: "r", label: "R" },
  dart: { lang: "dart", label: "Dart" },
  graphql: { lang: "graphql", label: "GraphQL" },
  gql: { lang: "graphql", label: "GraphQL" },
  dockerfile: { lang: "dockerfile", label: "Dockerfile" },
  diff: { lang: "diff", label: "Diff" },
  patch: { lang: "diff", label: "Diff" },
  // systemd units are INI-shaped ([Unit]/[Service]/Key=Value).
  service: { lang: "ini", label: "systemd unit" },
  timer: { lang: "ini", label: "systemd timer" },
  socket: { lang: "ini", label: "systemd socket" },
  mount: { lang: "ini", label: "systemd mount" },
  automount: { lang: "ini", label: "systemd automount" },
  target: { lang: "ini", label: "systemd target" },
  path: { lang: "ini", label: "systemd path" },
  slice: { lang: "ini", label: "systemd slice" },
  scope: { lang: "ini", label: "systemd scope" },
  desktop: { lang: "ini", label: "Desktop entry" },
};

function languageOf(
  name: string,
  content: string,
): { lang: string; label: string } | null {
  const lower = name.toLowerCase();
  if (lower === "dockerfile") return FM_LANGUAGE.dockerfile ?? null;
  if (lower === "makefile" || lower === "brewfile")
    return { lang: "makefile", label: "Makefile" };
  if (lower === "gradlew") return { lang: "bash", label: "Shell" };
  if (lower === ".env" || lower.startsWith(".env."))
    return { lang: "ini", label: "Env" };
  if (lower === ".gitignore") return { lang: "ini", label: "Gitignore" };
  const dot = lower.lastIndexOf(".");
  if (dot > 0) {
    const byExt = FM_LANGUAGE[lower.slice(dot + 1)];
    if (byExt) return byExt;
  }
  // Extensionless script: fall back to the shebang line.
  const first = content.slice(0, 128);
  if (first.startsWith("#!")) {
    if (/python/.test(first)) return { lang: "python", label: "Python" };
    if (/\b(bash|sh|zsh)\b/.test(first))
      return { lang: "bash", label: "Shell" };
    if (/\b(node|bun|deno)\b/.test(first))
      return { lang: "javascript", label: "JavaScript" };
    if (/ruby/.test(first)) return { lang: "ruby", label: "Ruby" };
    if (/perl/.test(first)) return { lang: "perl", label: "Perl" };
  }
  return null;
}

/** Split highlight.js HTML into per-line HTML. A token can span
 *  lines (block comment, template string), so open <span>s are
 *  closed at each newline and reopened on the next line — every
 *  returned line is balanced HTML on its own. highlight.js output
 *  contains only <span> tags + escaped text, which is what makes
 *  this safe to render and simple to split. */
function splitHighlightedLines(html: string): string[] {
  const lines: string[] = [];
  const open: string[] = [];
  const tagOrNewline = /<span[^>]*>|<\/span>|\n/g;
  let cur = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tagOrNewline.exec(html)) != null) {
    cur += html.slice(last, m.index);
    const tok = m[0];
    if (tok === "\n") {
      cur += "</span>".repeat(open.length);
      lines.push(cur);
      cur = open.join("");
    } else if (tok === "</span>") {
      open.pop();
      cur += tok;
    } else {
      open.push(tok);
      cur += tok;
    }
    last = m.index + tok.length;
  }
  cur += html.slice(last);
  lines.push(cur);
  return lines;
}

/** Above this, per-line DOM + highlighting costs more than it
 *  helps: the preview/editor fall back to the plain rendering. */
const FM_RICH_MAX_CHARS = 262_144;
const FM_RICH_MAX_LINES = 4_000;

function isRichSize(content: string): boolean {
  if (content.length > FM_RICH_MAX_CHARS) return false;
  let lines = 1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10 && ++lines > FM_RICH_MAX_LINES)
      return false;
  }
  return true;
}

/** Gutter width in ch for a line count (digits + breathing room).
 *  Shared by the line rows and the editor's textarea offset, so the
 *  two always agree. */
function gutterCh(lineCount: number, showLines: boolean): number {
  return showLines ? String(Math.max(lineCount, 1)).length + 2 : 0;
}

/**
 * Numbered, optionally highlighted lines. One flex row per logical
 * line: the gutter number stays at the top of its row, so wrapped
 * lines (wrap on) keep their number aligned; with wrap off the
 * rows are as wide as the longest line and the gutter sticks to
 * the left edge while scrolling sideways.
 */
function CodeLines({
  content,
  lang,
  wrap,
  showLines,
  highlight,
}: {
  content: string;
  lang: string | null;
  wrap: boolean;
  showLines: boolean;
  highlight: boolean;
}) {
  const lines = useMemo(() => {
    const normalized = content.replace(/\r\n?/g, "\n");
    if (highlight && lang) {
      try {
        const html = hljs.highlight(normalized, {
          language: lang,
          ignoreIllegals: true,
        }).value;
        // Blank-line check reads the source text line, never strips tags
        // from the highlighted HTML (that is not a sanitizer).
        const textLines = normalized.split("\n");
        return splitHighlightedLines(html).map((htmlLine, i) => {
          const text = textLines[i];
          return {
            html:
              text != null && text.trim() === ""
                ? `${htmlLine}&nbsp;`
                : htmlLine,
          };
        });
      } catch {
        // Grammar blew up on this input — plain lines still render.
      }
    }
    return normalized
      .split("\n")
      .map((text) => ({ html: null as string | null, text }));
  }, [content, lang, highlight]);

  const gutter = gutterCh(lines.length, showLines);
  return (
    <div
      className={`py-3 font-data text-[13px] leading-5 text-[var(--text)] ${
        wrap ? "" : "w-max min-w-full"
      }`}
      style={{ tabSize: 4 }}
    >
      {lines.map((line, i) => (
        <div key={i} className="flex">
          {showLines ? (
            <span
              aria-hidden
              className="sticky left-0 shrink-0 select-none border-r border-[var(--border)] bg-[var(--surface)] pr-2 text-right text-[var(--dim)]"
              style={{ width: `${gutter}ch` }}
            >
              {i + 1}
            </span>
          ) : null}
          {line.html != null ? (
            <code
              className={`min-w-0 flex-1 px-3 font-data ${
                wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
              }`}
              // highlight.js escapes the source; only its <span>s
              // reach the DOM (see splitHighlightedLines).
              dangerouslySetInnerHTML={{ __html: line.html }}
            />
          ) : (
            <code
              className={`min-w-0 flex-1 px-3 font-data ${
                wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
              }`}
            >
              {"text" in line && line.text ? line.text : "\u00a0"}
            </code>
          )}
        </div>
      ))}
    </div>
  );
}

function PreviewPane({
  entry,
  dirPath,
  onBack,
  onDownload,
  onRename,
  onDelete,
  onSaved,
  onError,
  onNotice,
  bookmarked,
  onToggleBookmark,
  onArchive,
}: {
  entry: Entry;
  dirPath: string;
  onBack: () => void;
  onDownload: (entry: Entry) => void;
  onRename: (entry: Entry) => void;
  onDelete: (entry: Entry) => void;
  onSaved: () => void;
  onError: (msg: string) => void;
  /** Success/info toast (same surface as onError). */
  onNotice: (msg: string) => void;
  bookmarked: boolean;
  onToggleBookmark: () => void;
  onArchive: (entry: Entry) => void;
}) {
  const fullPath = joinPath(dirPath, entry.name);
  const queryClient = useQueryClient();
  const q = useQuery({
    queryKey: ["fm-preview", fullPath],
    queryFn: () => api.fmPreviewFile({ path: fullPath }),
  });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [hash, setHash] = useState<string | null>(null);
  // Word wrap for the text preview + editor; a viewer preference, kept
  // in localStorage so it survives reloads. Default on (the historical
  // rendering wrapped).
  const [wrap, setWrap] = useState<boolean>(() => {
    try {
      return localStorage.getItem("gov-fm-wrap") !== "off";
    } catch {
      return true;
    }
  });
  const toggleWrap = () =>
    setWrap((w) => {
      try {
        localStorage.setItem("gov-fm-wrap", w ? "off" : "on");
      } catch {
        // Preference just won't persist; the toggle still works.
      }
      return !w;
    });
  // Line numbers + syntax highlighting: same persisted-preference
  // pattern as wrap, both default on.
  const [showLines, setShowLines] = useState<boolean>(() => {
    try {
      return localStorage.getItem("gov-fm-lines") !== "off";
    } catch {
      return true;
    }
  });
  const [highlight, setHighlight] = useState<boolean>(() => {
    try {
      return localStorage.getItem("gov-fm-highlight") !== "off";
    } catch {
      return true;
    }
  });
  const togglePref = (
    key: string,
    set: Dispatch<SetStateAction<boolean>>,
  ) =>
    set((v) => {
      try {
        localStorage.setItem(key, v ? "off" : "on");
      } catch {
        // Preference just won't persist; the toggle still works.
      }
      return !v;
    });
  // Editor highlighting follows the draft; for big files it trails
  // a render behind typing instead of blocking each keystroke.
  const deferredDraft = useDeferredValue(draft);

  const saveMut = useMutation({
    mutationFn: async (text: string) =>
      api.fmUploadFile({
        path: fullPath,
        base64: bytesToBase64(new TextEncoder().encode(text)),
        overwrite: true,
      }),
    onSuccess: () => {
      setEditing(false);
      void queryClient.invalidateQueries({ queryKey: ["fm-preview", fullPath] });
      onSaved();
    },
    onError: (e) => onError(e instanceof Error ? e.message : String(e)),
  });

  const hashMut = useMutation({
    mutationFn: async () => api.fmSha256File({ path: fullPath }),
    onSuccess: (r) => setHash(r.sha256),
    onError: (e) => onError(e instanceof Error ? e.message : String(e)),
  });

  const data: Preview | undefined = q.data;
  // Preview rule: size is the only gate — the server returns text
  // for every non-media file under the limit (content-sniffed:
  // real text, or a hex dump with category "binary"). textLike =
  // "renders as lines" (wrap/number toggles); editable excludes
  // the hex dump, whose content is a rendering, not the file.
  const textLike = data != null && data.encoding === "text";
  // A truncated preview must never be editable: saving it would
  // overwrite the whole file with its first 512 KB.
  const editable =
    data != null &&
    !data.truncated &&
    (data.category === "text" || data.category === "code");
  const isBinaryDump = data?.category === "binary";
  const dataUrl =
    data != null && data.encoding === "base64"
      ? `data:${data.mimeType};base64,${data.content}`
      : null;
  const textContent =
    data != null && data.encoding === "text" ? data.content : null;
  const language =
    textContent != null && !isBinaryDump
      ? languageOf(entry.name, textContent)
      : null;
  const lineCount =
    textContent != null
      ? textContent.replace(/\r\n?/g, "\n").split("\n").length
      : 0;
  // Rich rendering (numbers + colors, incl. the editor overlay)
  // only below the size guard; bigger files keep the plain
  // preview/textarea so opening and typing stay responsive.
  const rich = textContent != null && isRichSize(textContent);
  const editorContent = draft.length > 65_536 ? deferredDraft : draft;
  const editorLines = editorContent.replace(/\r\n?/g, "\n").split("\n").length;

  // Copy feedback: the clicked button flips to "Tersalin" for a
  // couple of seconds, on top of the notice toast.
  const [copied, setCopied] = useState<"content" | "path" | null>(null);
  const [copyingContent, setCopyingContent] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    },
    [],
  );
  const flashCopied = (kind: "content" | "path") => {
    setCopied(kind);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(null), 2000);
  };

  const handleCopyPath = async () => {
    const abs = absPath(fullPath);
    if (await copyToClipboard(abs)) {
      flashCopied("path");
      onNotice(`Path absolut tersalin: ${abs}`);
    } else {
      onNotice(
        "Gagal menyalin path ke clipboard — peramban menolak akses clipboard.",
      );
    }
  };

  const handleCopyContent = async () => {
    if (copyingContent) return;
    setCopyingContent(true);
    try {
      let ok: boolean;
      if (editing) {
        // Copy what is on screen: the unsaved draft.
        if (!draft) {
          onNotice("Draf kosong — tidak ada isi untuk disalin.");
          return;
        }
        ok = await copyToClipboard(draft);
      } else if (data?.truncated) {
        // The preview only holds the first 512 KB; fetch the
        // whole file so the clipboard never gets a silent head.
        ok = await copyPromiseToClipboard(fetchTextContent(fullPath));
      } else {
        if (!textContent) {
          onNotice("Berkas kosong — tidak ada isi untuk disalin.");
          return;
        }
        ok = await copyToClipboard(textContent);
      }
      if (ok) {
        flashCopied("content");
        onNotice(
          editing
            ? `Isi draf ${entry.name} tersalin ke clipboard (belum disimpan).`
            : `Isi ${entry.name} tersalin ke clipboard.`,
        );
      } else {
        onNotice(
          "Gagal menyalin isi ke clipboard — peramban menolak akses clipboard.",
        );
      }
    } catch (e) {
      onNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setCopyingContent(false);
    }
  };

  return (
    <section aria-label={`Pratinjau ${entry.name}`}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Kembali ke daftar berkas"
          className="flex h-9 items-center gap-1 rounded-[var(--radius)] border border-[var(--border)] px-3 text-sm font-medium text-[var(--text)]"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Kembali
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate font-data text-sm font-medium text-[var(--text)]">
            {entry.name}
          </p>
          <p className="text-xs text-[var(--dim)]">
            {humanSize(entry.size)} • diubah {formatDate(entry.mtimeMs)}
            {textContent != null
              ? ` • ${language ? `${language.label} • ` : isBinaryDump ? "Biner (hex dump) • " : ""}${lineCount} baris${data?.truncated ? " pertama" : ""}`
              : ""}
          </p>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => onDownload(entry)}
          className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] px-3 text-sm font-medium text-[var(--on-accent)]"
          style={{ backgroundColor: "var(--accent)" }}
        >
          <Download className="h-4 w-4" aria-hidden />
          Unduh
        </button>
        {textLike && !isBinaryDump ? (
          <button
            type="button"
            onClick={() => void handleCopyContent()}
            disabled={copyingContent}
            aria-label={`Salin isi berkas ${entry.name} ke clipboard`}
            className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-sm font-medium disabled:opacity-50"
            style={{
              borderColor:
                copied === "content" ? "var(--go)" : "var(--border)",
              color: copied === "content" ? "var(--go)" : "var(--text)",
            }}
          >
            {copied === "content" ? (
              <Check className="h-4 w-4" aria-hidden />
            ) : (
              <ClipboardCopy className="h-4 w-4" aria-hidden />
            )}
            {copyingContent
              ? "Menyalin…"
              : copied === "content"
                ? "Tersalin"
                : "Salin isi"}
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => void handleCopyPath()}
          aria-label={`Salin path absolut ${entry.name} ke clipboard`}
          title={absPath(fullPath)}
          className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-sm font-medium"
          style={{
            borderColor: copied === "path" ? "var(--go)" : "var(--border)",
            color: copied === "path" ? "var(--go)" : "var(--text)",
          }}
        >
          {copied === "path" ? (
            <Check className="h-4 w-4" aria-hidden />
          ) : (
            <Route className="h-4 w-4" aria-hidden />
          )}
          {copied === "path" ? "Tersalin" : "Salin path"}
        </button>
        <button
          type="button"
          onClick={onToggleBookmark}
          aria-pressed={bookmarked}
          aria-label={
            bookmarked
              ? `Hapus bookmark ${entry.name}`
              : `Bookmark berkas ${entry.name}`
          }
          className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-sm font-medium"
          style={{
            borderColor: bookmarked ? "var(--accent)" : "var(--border)",
            color: bookmarked ? "var(--accent-ink)" : "var(--text)",
          }}
        >
          {bookmarked ? (
            <BookmarkCheck className="h-4 w-4" aria-hidden />
          ) : (
            <Bookmark className="h-4 w-4" aria-hidden />
          )}
          {bookmarked ? "Di-bookmark" : "Bookmark"}
        </button>
        <button
          type="button"
          onClick={() => onArchive(entry)}
          className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-3 text-sm font-medium text-[var(--text)]"
        >
          <Archive className="h-4 w-4" aria-hidden />
          Arsipkan…
        </button>
        {textLike ? (
          <button
            type="button"
            onClick={toggleWrap}
            aria-pressed={wrap}
            aria-label={`Word wrap ${wrap ? "aktif" : "nonaktif"} — ketuk untuk ${wrap ? "menonaktifkan" : "mengaktifkan"}`}
            className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-sm font-medium"
            style={{
              borderColor: wrap ? "var(--accent)" : "var(--border)",
              color: wrap ? "var(--accent-ink)" : "var(--text)",
            }}
          >
            <WrapText className="h-4 w-4" aria-hidden />
            Wrap {wrap ? "on" : "off"}
          </button>
        ) : null}
        {textLike && rich ? (
          <button
            type="button"
            onClick={() => togglePref("gov-fm-lines", setShowLines)}
            aria-pressed={showLines}
            aria-label={`Nomor baris ${showLines ? "aktif" : "nonaktif"} — ketuk untuk ${showLines ? "menonaktifkan" : "mengaktifkan"}`}
            className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-sm font-medium"
            style={{
              borderColor: showLines ? "var(--accent)" : "var(--border)",
              color: showLines ? "var(--accent-ink)" : "var(--text)",
            }}
          >
            <ListOrdered className="h-4 w-4" aria-hidden />
            Baris {showLines ? "on" : "off"}
          </button>
        ) : null}
        {textLike && rich && language ? (
          <button
            type="button"
            onClick={() => togglePref("gov-fm-highlight", setHighlight)}
            aria-pressed={highlight}
            aria-label={`Syntax highlighting ${highlight ? "aktif" : "nonaktif"} — ketuk untuk ${highlight ? "menonaktifkan" : "mengaktifkan"}`}
            className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-sm font-medium"
            style={{
              borderColor: highlight ? "var(--accent)" : "var(--border)",
              color: highlight ? "var(--accent-ink)" : "var(--text)",
            }}
          >
            <Palette className="h-4 w-4" aria-hidden />
            Warna {highlight ? "on" : "off"}
          </button>
        ) : null}
        {editable && !editing ? (
          <button
            type="button"
            onClick={() => {
              setDraft(data?.content ?? "");
              setEditing(true);
            }}
            className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-3 text-sm font-medium text-[var(--text)]"
          >
            <Pencil className="h-4 w-4" aria-hidden />
            Sunting
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => hashMut.mutate()}
          disabled={hashMut.isPending}
          className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-3 text-sm font-medium text-[var(--text)] disabled:opacity-50"
        >
          <Hash className="h-4 w-4" aria-hidden />
          {hashMut.isPending ? "Menghitung…" : "SHA-256"}
        </button>
        <button
          type="button"
          onClick={() => onRename(entry)}
          className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-3 text-sm font-medium text-[var(--text)]"
        >
          <Pencil className="h-4 w-4" aria-hidden />
          Ganti nama
        </button>
        <button
          type="button"
          onClick={() => onDelete(entry)}
          className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-sm font-medium"
          style={{ borderColor: "var(--stop)", color: "var(--stop)" }}
        >
          <Trash2 className="h-4 w-4" aria-hidden />
          Hapus
        </button>
      </div>

      {hash ? (
        <p className="mt-3 break-all rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 font-data text-xs text-[var(--text)]">
          SHA-256: {hash}
        </p>
      ) : null}

      {data?.truncated ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-2 rounded-[var(--radius)] border p-3 text-sm text-[var(--text)]"
          style={{ borderColor: "var(--accent)", backgroundColor: "var(--surface2)" }}
          role="note"
        >
          <span className="min-w-0 flex-1">
            Pratinjau terpotong: hanya 512 KB pertama dari{" "}
            {humanSize(data.size)} yang ditampilkan (batas pratinjau agar
            tetap ringan). Isi terpotong tidak bisa disunting dari sini.
          </span>
          <button
            type="button"
            onClick={() => onDownload(entry)}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-[var(--radius)] px-3 text-sm font-medium text-[var(--on-accent)]"
            style={{ backgroundColor: "var(--accent)" }}
          >
            <Download className="h-4 w-4" aria-hidden />
            Unduh isi penuh
          </button>
        </div>
      ) : null}

      <div className="mt-3">
        {q.isPending ? (
          <p className="py-8 text-center text-sm text-[var(--dim)]">
            Memuat pratinjau…
          </p>
        ) : q.isError ? (
          <p
            className="py-8 text-center text-sm"
            style={{ color: "var(--stop)" }}
          >
            {q.error instanceof Error
              ? q.error.message
              : "Pratinjau gagal dimuat."}
          </p>
        ) : data == null ? null : editing ? (
          <div>
            {rich ? (
              // Editor overlay: the highlighted, numbered lines
              // render underneath and the textarea on top is
              // transparent (only caret + selection show), with
              // identical font metrics, padding, and wrap — so
              // numbers and colors stay aligned while typing,
              // wrap on or off. One scroll container for both.
              <div className="max-h-[65vh] min-h-[40vh] overflow-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] focus-within:border-[var(--accent)]">
                <div
                  className={`relative ${wrap ? "" : "w-max min-w-full"}`}
                >
                  <div aria-hidden>
                    <CodeLines
                      content={editorContent}
                      lang={language?.lang ?? null}
                      wrap={wrap}
                      showLines={showLines}
                      highlight={highlight}
                    />
                  </div>
                  <textarea
                    aria-label={`Sunting isi ${entry.name}`}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Tab" || e.shiftKey) return;
                      e.preventDefault();
                      const el = e.currentTarget;
                      const { selectionStart: s, selectionEnd: en } = el;
                      const next = `${draft.slice(0, s)}  ${draft.slice(en)}`;
                      setDraft(next);
                      requestAnimationFrame(() => {
                        el.selectionStart = el.selectionEnd = s + 2;
                      });
                    }}
                    wrap={wrap ? "soft" : "off"}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    className={`absolute top-0 bottom-0 resize-none overflow-hidden border-0 bg-transparent px-3 py-3 font-data text-[13px] leading-5 text-transparent caret-[var(--text)] outline-none selection:bg-[color-mix(in_srgb,var(--accent)_35%,transparent)] selection:text-transparent ${
                      wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                    }`}
                    style={{
                      left: `${gutterCh(editorLines, showLines)}ch`,
                      width: `calc(100% - ${gutterCh(editorLines, showLines)}ch)`,
                      tabSize: 4,
                    }}
                  />
                </div>
              </div>
            ) : (
              <textarea
                aria-label={`Sunting isi ${entry.name}`}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={18}
                wrap={wrap ? "soft" : "off"}
                spellCheck={false}
                className={`w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 font-data text-[13px] leading-5 text-[var(--text)] ${wrap ? "" : "whitespace-pre"}`}
              />
            )}
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="flex-1 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={saveMut.isPending}
                onClick={() => saveMut.mutate(draft)}
                className="flex flex-1 items-center justify-center gap-2 rounded-[var(--radius)] px-4 py-2 font-medium text-[var(--on-accent)] disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                <Check className="h-4 w-4" aria-hidden />
                {saveMut.isPending ? "Menyimpan…" : "Simpan berkas"}
              </button>
            </div>
          </div>
        ) : data.tooLarge ? (
          <p className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-sm text-[var(--dim)]">
            Berkas ini terlalu besar untuk pratinjau sebaris (
            {humanSize(data.size)}). Gunakan tombol Unduh untuk mengambilnya
            utuh.
          </p>
        ) : data.encoding === "text" ? (
          rich ? (
            <div className="max-h-[65vh] overflow-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
              <CodeLines
                content={data.content}
                lang={language?.lang ?? null}
                wrap={wrap}
                showLines={showLines}
                highlight={highlight}
              />
            </div>
          ) : (
            <div>
              <p className="mb-2 text-xs text-[var(--dim)]">
                Berkas besar ({lineCount} baris) — nomor baris dan syntax
                highlighting dimatikan agar pratinjau tetap ringan.
              </p>
              <pre
                className={`max-h-[65vh] overflow-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 font-data text-[13px] leading-5 text-[var(--text)] ${wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"}`}
              >
                {data.content}
              </pre>
            </div>
          )
        ) : data.category === "image" && dataUrl ? (
          <img
            src={dataUrl}
            alt={`Pratinjau gambar ${entry.name}`}
            className="max-h-[65vh] w-full rounded-[var(--radius)] border border-[var(--border)] object-contain"
          />
        ) : data.category === "video" && dataUrl ? (
          <video
            src={dataUrl}
            controls
            aria-label={`Pratinjau video ${entry.name}`}
            className="max-h-[65vh] w-full rounded-[var(--radius)] border border-[var(--border)]"
          />
        ) : data.category === "audio" && dataUrl ? (
          <audio
            src={dataUrl}
            controls
            aria-label={`Pratinjau audio ${entry.name}`}
            className="w-full"
          />
        ) : data.category === "pdf" && dataUrl ? (
          <div className="overflow-hidden rounded-[var(--radius)] border border-[var(--border)]">
            <PdfViewer
              src={dataUrl}
              ariaLabel={`Dokumen PDF ${entry.name}`}
              labels={{
                loading: "Memuat PDF…",
                loadError: "PDF tidak bisa dimuat.",
                pageError: "Halaman tidak bisa ditampilkan.",
                previousPage: "Sebelumnya",
                nextPage: "Berikutnya",
                pageIndicator: (p, t) => `Halaman ${p} dari ${t}`,
                navigationAriaLabel: "Navigasi halaman PDF",
                pageAriaLabel: (p, t) => `Halaman ${p} dari ${t}`,
              }}
            />
          </div>
        ) : (
          <p className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-sm text-[var(--dim)]">
            Tidak ada pratinjau sebaris untuk berkas ini (
            {humanSize(data.size)}). Gunakan tombol Unduh untuk mengambilnya.
          </p>
        )}
      </div>
    </section>
  );
}

/** Aksi yang dipanggil tombol toolbar panel (folder baru / unggah). */
export type FileManagerHandle = {
  openMkdir: () => void;
  openUpload: () => void;
};

export function FileManagerSection(props: {
  tools: { q: string; onQChange: (v: string) => void };
  // Path folder aktif + tampilkan-tersembunyi dimiliki App: keduanya
  // tampil di baris nama menu (subtitle serving + ikon mata toolbar).
  path: string;
  onPathChange: (v: string) => void;
  showHidden: boolean;
  ref?: Ref<FileManagerHandle>;
}) {
  const queryClient = useQueryClient();
  const path = props.path;
  const setPath = props.onPathChange;
  const showHidden = props.showHidden;
  // In-folder search lives in the panel toolbar (tools.q).
  const filter = props.tools.q;
  const setFilter = props.tools.onQChange;
  const [sortField, setSortField] = useState<SortField>("name");
  const [sortDir, setSortDir] = useState<1 | -1>(1);
  const [selected, setSelected] = useState<Entry | null>(null);
  const [menuFor, setMenuFor] = useState<Entry | null>(null);
  const [renameFor, setRenameFor] = useState<Entry | null>(null);
  const [deleteFor, setDeleteFor] = useState<Entry | null>(null);
  const [archiveFor, setArchiveFor] = useState<Entry | null>(null);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  // Checklist: names checked in the CURRENT folder (cleared on
  // navigation; a search filter does not drop checks it hides).
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [multiDeleteOpen, setMultiDeleteOpen] = useState(false);
  const [multiArchiveOpen, setMultiArchiveOpen] = useState(false);
  useEffect(() => {
    setChecked(new Set());
  }, [path]);
  const [gotoText, setGotoText] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingOverwrite, setPendingOverwrite] = useState<{
    name: string;
    base64: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Tombol folder-baru / unggah ada di toolbar panel; dialog mkdir dan
  // input berkasnya tetap di sini, dipicu lewat handle ini.
  useImperativeHandle(props.ref, () => ({
    openMkdir: () => setMkdirOpen(true),
    openUpload: () => fileInputRef.current?.click(),
  }));

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const showError = (msg: string) => setNotice(msg);
  const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const listQ = useQuery({
    queryKey: ["fm-listDir", path, showHidden],
    queryFn: () => api.fmListDir({ path, showHidden }),
  });

  const invalidateList = () =>
    void queryClient.invalidateQueries({ queryKey: ["fm-listDir"] });

  const downloadPathMut = useMutation({
    mutationFn: async (p: string) => api.fmDownloadFile({ path: p }),
    onSuccess: (res) => {
      const a = document.createElement("a");
      a.href = `data:${res.mimeType};base64,${res.content}`;
      a.download = res.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
    onError: (e) => showError(errMsg(e)),
  });

  const downloadEntry = (entry: Entry) =>
    downloadPathMut.mutate(joinPath(path, entry.name));

  // Copy actions (menu ⋯): absolute path for file/folder, full
  // text content for files. Feedback is the notice toast (the
  // menu closes on click, so there is no button left to flip).
  const copyAbsPathEntry = async (entry: Entry) => {
    const abs = absPath(joinPath(path, entry.name));
    if (await copyToClipboard(abs)) {
      setNotice(`Path absolut tersalin: ${abs}`);
    } else {
      setNotice(
        "Gagal menyalin path ke clipboard — peramban menolak akses clipboard.",
      );
    }
  };
  const copyContentEntry = async (entry: Entry) => {
    try {
      const ok = await copyPromiseToClipboard(
        fetchTextContent(joinPath(path, entry.name)),
      );
      if (ok) {
        setNotice(`Isi ${entry.name} tersalin ke clipboard.`);
      } else {
        setNotice(
          "Gagal menyalin isi ke clipboard — peramban menolak akses clipboard.",
        );
      }
    } catch (e) {
      showError(errMsg(e));
    }
  };

  // Bookmarks: full root-relative paths persisted server-side
  // (fm_bookmarks). Toggle = add when absent, remove when present.
  const bookmarksQ = useQuery({
    queryKey: ["fm-bookmarks"],
    queryFn: () => api.fmListBookmarks({}),
  });
  const bookmarks = bookmarksQ.data?.bookmarks ?? [];
  const bookmarkByPath = new Map(bookmarks.map((b) => [b.path, b]));
  const invalidateBookmarks = () =>
    void queryClient.invalidateQueries({ queryKey: ["fm-bookmarks"] });
  const addBookmarkMut = useMutation({
    mutationFn: async (p: string) => api.fmAddBookmark({ path: p }),
    onSuccess: (r) => {
      invalidateBookmarks();
      setNotice(`Bookmark ditambahkan: ${r.path ? `~/${r.path}` : "~"}`);
    },
    onError: (e) => showError(errMsg(e)),
  });
  const removeBookmarkMut = useMutation({
    mutationFn: async (id: number) => api.fmRemoveBookmark({ id }),
    onSuccess: () => {
      invalidateBookmarks();
      setNotice("Bookmark dihapus.");
    },
    onError: (e) => showError(errMsg(e)),
  });
  const toggleBookmark = (p: string) => {
    const existing = bookmarkByPath.get(p);
    if (existing) removeBookmarkMut.mutate(existing.id);
    else addBookmarkMut.mutate(p);
  };

  const uploadMut = useMutation({
    mutationFn: async (v: { name: string; base64: string; overwrite: boolean }) =>
      api.fmUploadFile({
        path: joinPath(path, v.name),
        base64: v.base64,
        overwrite: v.overwrite,
      }),
    onSuccess: (_res, v) => {
      setNotice(`Berkas "${v.name}" terunggah.`);
      invalidateList();
    },
    onError: (e, v) => {
      if (!v.overwrite && errMsg(e).includes("sudah ada")) {
        setPendingOverwrite({ name: v.name, base64: v.base64 });
      } else {
        showError(errMsg(e));
      }
    },
  });

  const gotoMut = useMutation({
    mutationFn: async (raw: string) => {
      let p = raw.trim();
      if (p === "~") p = "";
      else if (p.startsWith("~/")) p = p.slice(2);
      if (p.startsWith("/home/hatch")) p = p.slice("/home/hatch".length);
      p = p.replace(/^\/+|\/+$/g, "");
      const res = await api.fmStatPath({ path: p });
      return { rel: p, res };
    },
    onSuccess: ({ rel, res }) => {
      if (res.kind === "missing") {
        showError(`Tidak ditemukan: ${rel ? `~/${rel}` : "~"}`);
        return;
      }
      setGotoText("");
      setFilter("");
      if (res.kind === "dir") {
        setSelected(null);
        setPath(rel);
      } else {
        setPath(parentPath(rel));
        setSelected({
          name: res.name,
          kind: "file",
          size: res.size,
          mtimeMs: res.mtimeMs,
          category: res.category,
          secret: res.secret,
        });
      }
    },
    onError: (e) => showError(errMsg(e)),
  });

  const navigate = (next: string) => {
    setSelected(null);
    setFilter("");
    setPath(next);
  };

  const openEntry = (entry: Entry) => {
    if (entry.kind === "dir") {
      navigate(joinPath(path, entry.name));
    } else {
      setSelected(entry);
    }
  };

  const onFilesChosen = async (files: FileList | null) => {
    if (!files) return;
    for (const f of Array.from(files)) {
      try {
        const { dataBase64 } = await fileToBase64(f);
        uploadMut.mutate({ name: f.name, base64: dataBase64, overwrite: false });
      } catch (e) {
        showError(errMsg(e));
      }
    }
  };

  const entries = listQ.data?.entries ?? [];
  const visible = entries
    .filter(
      (e) =>
        !filter || e.name.toLowerCase().includes(filter.trim().toLowerCase()),
    )
    .slice()
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      let c = 0;
      if (sortField === "name") c = a.name.localeCompare(b.name);
      else if (sortField === "size") c = a.size - b.size;
      else c = a.mtimeMs - b.mtimeMs;
      return c * sortDir;
    });
  const totalFileSize = entries
    .filter((e) => e.kind === "file")
    .reduce((sum, e) => sum + e.size, 0);
  const checkedEntries = entries.filter((e) => checked.has(e.name));
  const checkedFileSize = checkedEntries
    .filter((e) => e.kind === "file")
    .reduce((sum, e) => sum + e.size, 0);
  const allVisibleChecked =
    visible.length > 0 && visible.every((e) => checked.has(e.name));
  const toggleChecked = (name: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  const toggleAllVisible = () =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (allVisibleChecked) visible.forEach((e) => next.delete(e.name));
      else visible.forEach((e) => next.add(e.name));
      return next;
    });

  const copyCheckedPaths = async () => {
    const text = checkedEntries
      .map((e) => absPath(joinPath(path, e.name)))
      .join("\n");
    setNotice(
      (await copyToClipboard(text))
        ? `${checkedEntries.length} path absolut tersalin (satu per baris).`
        : "Gagal menyalin path ke clipboard — peramban menolak akses clipboard.",
    );
  };
  const bookmarkCheckedMut = useMutation({
    mutationFn: async () => {
      let added = 0;
      for (const e of checkedEntries) {
        const p = joinPath(path, e.name);
        if (bookmarkByPath.has(p)) continue;
        await api.fmAddBookmark({ path: p });
        added++;
      }
      return added;
    },
    onSuccess: (added) => {
      invalidateBookmarks();
      setNotice(
        added > 0
          ? `${added} bookmark ditambahkan.`
          : "Semua item tercentang sudah di-bookmark.",
      );
    },
    onError: (e) => showError(errMsg(e)),
  });
  // Unduh .zip: one archive of the checked items, then the normal
  // download. The archive stays in the folder (named in the notice).
  const downloadCheckedMut = useMutation({
    mutationFn: async () =>
      api.fmCreateArchiveEntries({
        paths: checkedEntries.map((e) => joinPath(path, e.name)),
        format: "zip" as const,
      }),
    onSuccess: (r) => {
      invalidateList();
      setNotice(`Arsip ${r.name} dibuat di folder ini — mengunduh…`);
      downloadPathMut.mutate(r.archivePath);
    },
    onError: (e) => showError(errMsg(e)),
  });

  const crumbs: { label: string; target: string }[] = [{ label: "~", target: "" }];
  if (path) {
    const segs = path.split("/");
    segs.forEach((seg, i) => {
      crumbs.push({ label: seg, target: segs.slice(0, i + 1).join("/") });
    });
  }

  const sortButton = (field: SortField, label: string) => (
    <button
      key={field}
      type="button"
      aria-label={`Urutkan menurut ${label}`}
      aria-pressed={sortField === field}
      onClick={() => {
        if (sortField === field) setSortDir((d) => (d === 1 ? -1 : 1));
        else {
          setSortField(field);
          setSortDir(1);
        }
      }}
      className="flex h-9 items-center gap-1 rounded-[var(--radius)] border px-3 font-data text-xs"
      style={{
        borderColor: "var(--border)",
        color: sortField === field ? "var(--accent-ink)" : "var(--dim)",
      }}
    >
      {label}
      {sortField === field ? (sortDir === 1 ? " ▲" : " ▼") : ""}
    </button>
  );

  return (
    <section aria-label="File Manager — berkas di /home/hatch" className="mx-auto w-full max-w-6xl">
      {/* Path bar: breadcrumb + go-to-path, sticky while the listing scrolls */}
      <div className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--bg)] pb-3">
          {/* Breadcrumb selalu tampil, termasuk di root ("~"). */}
          <nav
            aria-label="Jalur folder saat ini"
            className="flex flex-wrap items-center gap-x-1 gap-y-1 pt-1 font-data text-sm"
          >
            {crumbs.map((c, i) => (
              <span key={c.target || "root"} className="flex items-center gap-1">
                {i > 0 ? (
                  <ChevronRight
                    className="h-3.5 w-3.5 text-[var(--dim)]"
                    aria-hidden
                  />
                ) : null}
                <button
                  type="button"
                  onClick={() => navigate(c.target)}
                  aria-label={`Buka folder ${c.label === "~" ? "/home/hatch" : c.label}`}
                  aria-current={i === crumbs.length - 1 ? "page" : undefined}
                  className="rounded px-1 py-0.5"
                  style={{
                    color:
                      i === crumbs.length - 1
                        ? "var(--accent-ink)"
                        : "var(--text)",
                    fontWeight: i === crumbs.length - 1 ? 600 : 400,
                  }}
                >
                  {c.label}
                </button>
              </span>
            ))}
            <button
              type="button"
              onClick={() => toggleBookmark(path)}
              aria-pressed={bookmarkByPath.has(path)}
              aria-label={
                bookmarkByPath.has(path)
                  ? `Hapus bookmark folder ${path ? `~/${path}` : "~"}`
                  : `Bookmark folder ${path ? `~/${path}` : "~"}`
              }
              title={
                bookmarkByPath.has(path)
                  ? "Folder ini sudah di-bookmark — ketuk untuk menghapus"
                  : "Bookmark folder ini"
              }
              className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
              style={{
                color: bookmarkByPath.has(path)
                  ? "var(--accent-ink)"
                  : "var(--dim)",
              }}
            >
              {bookmarkByPath.has(path) ? (
                <BookmarkCheck className="h-4.5 w-4.5" aria-hidden />
              ) : (
                <Bookmark className="h-4.5 w-4.5" aria-hidden />
              )}
            </button>
          </nav>

          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (gotoText.trim()) gotoMut.mutate(gotoText);
            }}
          >
            <label htmlFor="fm-goto-path" className="sr-only">
              Ke jalur (folder atau berkas)
            </label>
            <input
              id="fm-goto-path"
              {...FIELDS.fmStatPath.path}
              value={gotoText}
              onChange={(e) => setGotoText(e.target.value)}
              placeholder="Ke jalur… mis. workspace/ts-spaces"
              className="min-w-0 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 font-data text-sm text-[var(--text)]"
            />
            <button
              type="submit"
              disabled={gotoMut.isPending || !gotoText.trim()}
              className="rounded-[var(--radius)] px-4 py-2 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
              style={{ backgroundColor: "var(--accent)" }}
            >
              Ke
            </button>
          </form>
      </div>

        {/* Input berkas tersembunyi untuk tombol Unggah di toolbar panel;
            selalu dirender supaya unggah jalan juga saat pratinjau terbuka. */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          aria-label="Pilih berkas untuk diunggah"
          onChange={(e) => {
            void onFilesChosen(e.target.files);
            e.target.value = "";
          }}
        />

        {selected ? (
          <div className="pt-4">
            <PreviewPane
              entry={selected}
              dirPath={path}
              onBack={() => setSelected(null)}
              onDownload={(e) => downloadEntry(e)}
              bookmarked={bookmarkByPath.has(joinPath(path, selected.name))}
              onToggleBookmark={() =>
                toggleBookmark(joinPath(path, selected.name))
              }
              onArchive={(e) => setArchiveFor(e)}
              onRename={(e) => setRenameFor(e)}
              onDelete={(e) => setDeleteFor(e)}
              onSaved={invalidateList}
              onError={showError}
              onNotice={setNotice}
            />
          </div>
        ) : (
          <>
            {bookmarks.length > 0 ? (
              <div className="pt-4" aria-label="Bookmark tersimpan">
                <p className="flex items-center gap-1.5 text-xs font-medium text-[var(--dim)]">
                  <Bookmark className="h-3.5 w-3.5" aria-hidden />
                  BOOKMARK
                </p>
                <ul className="mt-2 flex flex-wrap gap-2">
                  {bookmarks.map((b) => (
                    <li
                      key={b.id}
                      className="flex max-w-full items-center rounded-full border border-[var(--border)] bg-[var(--surface)]"
                    >
                      <button
                        type="button"
                        onClick={() => gotoMut.mutate(b.path)}
                        aria-label={
                          b.kind === "dir"
                            ? `Buka folder bookmark ${b.path ? `~/${b.path}` : "~"}`
                            : `Buka berkas bookmark ~/${b.path}`
                        }
                        title={b.path ? `/home/hatch/${b.path}` : "/home/hatch"}
                        className="flex min-w-0 items-center gap-1.5 py-1.5 pl-3 pr-1 font-data text-xs text-[var(--text)]"
                      >
                        {b.kind === "dir" ? (
                          <Folder
                            className="h-3.5 w-3.5 shrink-0"
                            style={{ color: "var(--accent)" }}
                            aria-hidden
                          />
                        ) : (
                          <File className="h-3.5 w-3.5 shrink-0" aria-hidden />
                        )}
                        <span className="truncate">
                          {b.path ? `~/${b.path}` : "~"}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeBookmarkMut.mutate(b.id)}
                        aria-label={`Hapus bookmark ${b.path ? `~/${b.path}` : "~"}`}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--dim)]"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div
              className={`flex flex-wrap items-center gap-2 ${bookmarks.length > 0 ? "pt-3" : "pt-4"}`}
            >
              <label className="flex h-9 shrink-0 items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-2.5 text-xs text-[var(--dim)]">
                <input
                  type="checkbox"
                  checked={allVisibleChecked}
                  disabled={visible.length === 0}
                  onChange={toggleAllVisible}
                  aria-label="Centang semua item yang tampil"
                  className="h-4.5 w-4.5"
                />
                Semua
              </label>
              {sortButton("name", "Nama")}
              {sortButton("size", "Ukuran")}
              {sortButton("modified", "Diubah")}
              <span className="ml-auto font-data text-xs text-[var(--dim)]">
                {listQ.data
                  ? `${entries.length} item • ${humanSize(totalFileSize)}`
                  : ""}
              </span>
            </div>

            <div className="mt-2">
              {path ? (
                <button
                  type="button"
                  onClick={() => navigate(parentPath(path))}
                  className="flex w-full items-center gap-3 border-b border-[var(--border)] py-2.5 text-left"
                >
                  <ArrowUp
                    className="h-5 w-5 shrink-0 text-[var(--dim)]"
                    aria-hidden
                  />
                  <span className="font-data text-sm text-[var(--dim)]">
                    .. (folder induk)
                  </span>
                </button>
              ) : null}

              {listQ.isPending ? (
                <p className="py-10 text-center text-sm text-[var(--dim)]">
                  Memuat folder…
                </p>
              ) : listQ.isError ? (
                <div className="py-10 text-center">
                  <p
                    className="text-sm"
                    style={{ color: "var(--stop)" }}
                  >
                    {listQ.error instanceof Error
                      ? listQ.error.message
                      : "Folder gagal dimuat."}
                  </p>
                  <button
                    type="button"
                    onClick={() => void listQ.refetch()}
                    className="mt-3 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm font-medium text-[var(--text)]"
                  >
                    Coba lagi
                  </button>
                </div>
              ) : visible.length === 0 ? (
                <p className="py-10 text-center text-sm text-[var(--dim)]">
                  {filter
                    ? "Tidak ada item yang cocok dengan saringan."
                    : "Folder ini kosong."}
                </p>
              ) : (
                <ul>
                  {visible.map((entry) => (
                    <li
                      key={entry.name}
                      className="flex items-center border-b border-[var(--border)]"
                      style={{
                        backgroundColor: checked.has(entry.name)
                          ? "var(--surface2)"
                          : undefined,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked.has(entry.name)}
                        onChange={() => toggleChecked(entry.name)}
                        aria-label={`Centang ${entry.name} untuk aksi massal`}
                        className="ml-1 mr-3 h-4.5 w-4.5 shrink-0"
                      />
                      <button
                        type="button"
                        onClick={() => openEntry(entry)}
                        aria-label={
                          entry.kind === "dir"
                            ? `Buka folder ${entry.name}`
                            : `Pratinjau berkas ${entry.name}`
                        }
                        className="flex min-w-0 flex-1 items-center gap-3 py-2.5 text-left"
                      >
                        <EntryIcon entry={entry} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate font-data text-sm text-[var(--text)]">
                              {entry.name}
                            </span>
                          </span>
                          <span className="block text-xs text-[var(--dim)]">
                            {entry.kind === "dir"
                              ? "Folder"
                              : humanSize(entry.size)}
                            {" • "}
                            {formatDate(entry.mtimeMs)}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setMenuFor(entry)}
                        aria-label={`Tindakan untuk ${entry.name}`}
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[var(--dim)]"
                      >
                        <MoreVertical className="h-5 w-5" aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}


      {checkedEntries.length > 0 && !selected ? (
        <>
          <div className="h-32" aria-hidden />
          <div className="fixed inset-x-0 bottom-0 z-40 px-3 pb-safe">
            <div
              role="toolbar"
              aria-label="Aksi massal untuk item tercentang"
              className="mx-auto mb-3 max-w-3xl rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-2.5 shadow-lg"
            >
              <div className="flex items-center gap-2 px-1">
                <span className="min-w-0 flex-1 font-data text-xs text-[var(--text)]">
                  {checkedEntries.length} tercentang
                  {checkedFileSize > 0
                    ? ` • berkas ${humanSize(checkedFileSize)}`
                    : ""}
                  {checkedEntries.some((e) => e.kind === "dir")
                    ? " • + folder"
                    : ""}
                </span>
                <button
                  type="button"
                  onClick={() => setChecked(new Set())}
                  aria-label="Bersihkan centang"
                  className="flex h-8 items-center gap-1 rounded-[var(--radius)] px-2 text-xs font-medium text-[var(--dim)]"
                >
                  <X className="h-4 w-4" aria-hidden />
                  Bersihkan
                </button>
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={downloadCheckedMut.isPending}
                  onClick={() => downloadCheckedMut.mutate()}
                  className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] px-3 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
                  style={{ backgroundColor: "var(--accent)" }}
                >
                  <Download className="h-4 w-4" aria-hidden />
                  {downloadCheckedMut.isPending ? "Menyiapkan…" : "Unduh .zip"}
                </button>
                <button
                  type="button"
                  onClick={() => setMultiArchiveOpen(true)}
                  className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-3 text-sm font-medium text-[var(--text)]"
                >
                  <Archive className="h-4 w-4" aria-hidden />
                  Arsipkan…
                </button>
                <button
                  type="button"
                  onClick={() => void copyCheckedPaths()}
                  className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-3 text-sm font-medium text-[var(--text)]"
                >
                  <Route className="h-4 w-4" aria-hidden />
                  Salin path
                </button>
                <button
                  type="button"
                  disabled={bookmarkCheckedMut.isPending}
                  onClick={() => bookmarkCheckedMut.mutate()}
                  className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border border-[var(--border)] px-3 text-sm font-medium text-[var(--text)] disabled:opacity-50"
                >
                  <Bookmark className="h-4 w-4" aria-hidden />
                  Bookmark
                </button>
                <button
                  type="button"
                  onClick={() => setMultiDeleteOpen(true)}
                  className="flex h-9 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-sm font-medium"
                  style={{ borderColor: "var(--stop)", color: "var(--stop)" }}
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                  Hapus…
                </button>
              </div>
            </div>
          </div>
        </>
      ) : null}

      {multiDeleteOpen && checkedEntries.length > 0 ? (
        <MultiDeleteDialog
          entries={checkedEntries}
          dirPath={path}
          onClose={() => setMultiDeleteOpen(false)}
          onDone={(results) => {
            invalidateList();
            const failed = new Set(
              results
                .filter((r) => r.error)
                .map((r) => r.path.split("/").pop() ?? r.path),
            );
            setChecked(failed);
            const ok = results.length - failed.size;
            if (ok > 0) setNotice(`${ok} item terhapus.`);
          }}
          onError={showError}
        />
      ) : null}

      {multiArchiveOpen && checkedEntries.length > 0 ? (
        <MultiArchiveDialog
          entries={checkedEntries}
          dirPath={path}
          onClose={() => setMultiArchiveOpen(false)}
          onDone={invalidateList}
          onDownloadPath={(p) => downloadPathMut.mutate(p)}
          onError={showError}
        />
      ) : null}

      {menuFor ? (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label={`Tindakan untuk ${menuFor.name}`}
          onClick={() => setMenuFor(null)}
        >
          <div
            className="w-full max-w-md bg-[var(--surface)] p-3 pb-safe shadow-xl sm:rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="truncate px-2 pb-2 font-data text-sm font-medium text-[var(--text)]">
              {menuFor.name}
            </p>
            {(
              [
                {
                  label: menuFor.kind === "dir" ? "Buka folder" : "Pratinjau",
                  icon: <Eye className="h-4 w-4" aria-hidden />,
                  run: () => openEntry(menuFor),
                  danger: false,
                },
                ...(menuFor.kind === "file"
                  ? [
                      {
                        label: "Unduh",
                        icon: <Download className="h-4 w-4" aria-hidden />,
                        run: () => downloadEntry(menuFor),
                        danger: false,
                      },
                    ]
                  : []),
                // "Salin isi" only where the content can be text:
                // text/code by name, plus unknown extensions
                // (category "file" — the content sniff in
                // fetchTextContent decides, binary is refused
                // with a notice). Known media/archive/pdf never.
                ...(menuFor.kind === "file" &&
                !["image", "video", "audio", "pdf", "archive"].includes(
                  menuFor.category,
                )
                  ? [
                      {
                        label: "Salin isi",
                        icon: (
                          <ClipboardCopy className="h-4 w-4" aria-hidden />
                        ),
                        run: () => void copyContentEntry(menuFor),
                        danger: false,
                      },
                    ]
                  : []),
                {
                  label: "Salin path absolut",
                  icon: <Route className="h-4 w-4" aria-hidden />,
                  run: () => void copyAbsPathEntry(menuFor),
                  danger: false,
                },
                {
                  label: bookmarkByPath.has(joinPath(path, menuFor.name))
                    ? "Hapus bookmark"
                    : "Bookmark",
                  icon: bookmarkByPath.has(joinPath(path, menuFor.name)) ? (
                    <BookmarkCheck className="h-4 w-4" aria-hidden />
                  ) : (
                    <Bookmark className="h-4 w-4" aria-hidden />
                  ),
                  run: () =>
                    toggleBookmark(joinPath(path, menuFor.name)),
                  danger: false,
                },
                {
                  label: "Arsipkan…",
                  icon: <Archive className="h-4 w-4" aria-hidden />,
                  run: () => setArchiveFor(menuFor),
                  danger: false,
                },
                {
                  label: "Ganti nama…",
                  icon: <Pencil className="h-4 w-4" aria-hidden />,
                  run: () => setRenameFor(menuFor),
                  danger: false,
                },
                {
                  label: "Hapus…",
                  icon: <Trash2 className="h-4 w-4" aria-hidden />,
                  run: () => setDeleteFor(menuFor),
                  danger: true,
                },
              ] as {
                label: string;
                icon: ReactNode;
                run: () => void;
                danger: boolean;
              }[]
            ).map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => {
                  setMenuFor(null);
                  item.run();
                }}
                className="flex w-full items-center gap-3 rounded-[var(--radius)] px-3 py-3 text-left text-sm font-medium"
                style={{
                  color: item.danger ? "var(--stop)" : "var(--text)",
                }}
              >
                {item.icon}
                {item.label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setMenuFor(null)}
              className="mt-1 w-full rounded-[var(--radius)] border border-[var(--border)] px-3 py-2.5 text-sm font-medium text-[var(--text)]"
            >
              Batal
            </button>
          </div>
        </div>
      ) : null}

      {renameFor ? (
        <RenameDialog
          entry={renameFor}
          fullPath={joinPath(path, renameFor.name)}
          onClose={() => setRenameFor(null)}
          onDone={() => {
            invalidateList();
            if (selected?.name === renameFor.name) setSelected(null);
          }}
          onError={showError}
        />
      ) : null}

      {deleteFor ? (
        <DeleteDialog
          entry={deleteFor}
          fullPath={joinPath(path, deleteFor.name)}
          onClose={() => setDeleteFor(null)}
          onDone={() => {
            invalidateList();
            if (selected?.name === deleteFor.name) setSelected(null);
          }}
          onError={showError}
        />
      ) : null}

      {archiveFor ? (
        <ArchiveDialog
          entry={archiveFor}
          fullPath={joinPath(path, archiveFor.name)}
          onClose={() => setArchiveFor(null)}
          onDone={invalidateList}
          onDownloadPath={(p) => downloadPathMut.mutate(p)}
          onError={showError}
        />
      ) : null}

      {mkdirOpen ? (
        <MkdirDialog
          dirPath={path}
          onClose={() => setMkdirOpen(false)}
          onDone={invalidateList}
          onError={showError}
        />
      ) : null}

      {pendingOverwrite ? (
        <Dialog
          title="Berkas sudah ada"
          onClose={() => setPendingOverwrite(null)}
        >
          <p className="text-sm text-[var(--text)]">
            Berkas{" "}
            <span className="font-data font-medium">
              {pendingOverwrite.name}
            </span>{" "}
            sudah ada di folder ini. Timpa dengan berkas yang baru diunggah?
          </p>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={() => setPendingOverwrite(null)}
              className="flex-1 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 font-medium text-[var(--text)]"
            >
              Lewati
            </button>
            <button
              type="button"
              onClick={() => {
                const p = pendingOverwrite;
                setPendingOverwrite(null);
                uploadMut.mutate({
                  name: p.name,
                  base64: p.base64,
                  overwrite: true,
                });
              }}
              className="flex-1 rounded-[var(--radius)] px-4 py-2 font-medium text-[var(--on-accent)]"
              style={{ backgroundColor: "var(--accent)" }}
            >
              Timpa
            </button>
          </div>
        </Dialog>
      ) : null}

      {notice ? (
        <div className="fixed inset-x-0 bottom-0 z-50 px-4 pb-safe">
          <div
            role="status"
            className="mx-auto mb-3 flex max-w-md items-start gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm text-[var(--text)] shadow-lg"
          >
            <span className="min-w-0 flex-1 break-words">{notice}</span>
            <button
              type="button"
              aria-label="Tutup pemberitahuan"
              onClick={() => setNotice(null)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--dim)]"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
