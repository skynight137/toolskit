import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ChevronRight, ChevronsLeftRight, ChevronsRightLeft, CircleHelp, Eye, EyeOff, FolderPlus, Info, LayoutGrid, Maximize2, RefreshCw, Search, Table2, Upload, X } from "lucide-react";
import { useIsFetching, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { FileManagerSection, type FileManagerHandle } from "./FileManagerSection";

const FIELDS = actionFields<typeof Actions>();

// Versioned in git from here on; bump GOV_VERSION on every change
// (footer shows it, main.tsx logs it). 1.1.0: File Manager tab moved
// in from the standalone File Manager space. 1.1.1: File Manager
// toolbar consolidation — single (global) Refresh, serving path as
// the subtitle under the tab name, New Folder / Unggah / show-hidden
// moved into the menu-bar toolbar. 1.2.0: File Manager word-wrap
// toggle, persistent bookmarks (full path; folder navigates, file
// opens its preview), and zip / tar.gz archive creation. 1.3.0:
// File Manager line numbers + syntax highlighting in the text/code
// preview and editor (highlight.js core + selected grammars), and
// the preview-by-size rule (any file ≤512 KB reviewable inline:
// text as text, true binary as hex dump; above 512 KB a truncated
// preview with notice + full download, editing disabled). 1.3.1:
// blank-line check from source text (CodeQL). 1.4.0: File Manager
// copy to clipboard — "Salin isi" (full text content) and "Salin
// path absolut" (/home/hatch/…) from the preview action row and
// the per-item ⋯ menu, with toast + "Tersalin" feedback. 1.4.1:
// 1.4.0 copy features merged onto the 1.3.1 template (zod 4.6.6).
// 1.5.0: SCAN PATHS menu — default path checklist (scan-paths.json)
// the user checks/unchecks and extends; the host scan reads enabled
// rows only, no hardcoded dirs. CRON/HOOKS leave the directory scan:
// Refresh wakes the agent (agent task) to save cron.list / hooks.list,
// and HEARTBEAT can save the same lists with agent tools. 1.6.0:
// CRON/HOOKS full detail in the table (cron.list+status+view,
// hooks.list+view+logs) and an ACTION column with Enable/Disable
// only — run by the woken agent through its tools, system crons
// view-only. 1.6.1: toggle agent task is no longer blind — the
// spawnTask handle is stored and ctx.agent.status is read on every
// load (queued/running shown, a terminal task that never saved its
// result fails with the runtime's reason), the constant dedupeKey
// that could return a recently-terminal handle without running
// anything is gone, and a spawn that throws records failed.
// 1.6.2: cron toggle chat_id is the Main chat, explicitly —
// spawnTask has no chat parameter, so the woken agent resolves the
// Main UUID with chat.list and sends cron.update delivery
// [{chat_id: Main}], naming the sent prefix in the saved result.
// Proven 2026-12-14: the runtime still refuses ("execution has no
// durable presentation chat owner") — delivery does not substitute
// for the execution's chat owner, and the banner says so plainly.
// 1.6.3: CRON ACTION removed on the operator's word — only the HOOKS
// toggle works; cron mutation from a Space agent task is not
// supported (runtime: no durable presentation chat owner, Main
// delivery included). CRON is view-only, the reason stated in the
// menu; the server toggle accepts hooks only.
export const GOV_VERSION = "1.7.0";

type State = ApiResponse<typeof api, "getState">;
type Approval = State["approvals"][number];
type SectionId =
  | "approvals"
  | "services"
  | "hooks"
  | "crons"
  | "ports"
  | "skills"
  | "mcp"
  | "paths"
  | "files"
  | "trash";

type ViewMode = "table" | "board";

/**
 * State toolbar milik section yang sedang aktif (pencarian + mode
 * tampilan). State-nya dipegang App karena toolbar kini dirender di baris
 * nama menu (di luar section); tiap section menerima potongan state-nya
 * lewat prop ini. State per section dipertahankan App selama panel
 * terbuka, jadi berpindah menu tidak menghapus pencarian / mode tampil.
 */
type SectionTools = {
  q: string;
  onQChange: (v: string) => void;
  view: ViewMode;
  onViewChange: (v: ViewMode) => void;
};

/* ---------------- Column sorting (semua tabel) ---------------- */

type SortDir = "asc" | "desc";
type SortState = { key: string; dir: SortDir } | null;
type SortGetter<T> = (row: T) => string | number | null | undefined;

/** Klik header: asc → desc → kembali ke urutan bawaan. */
function useSortState() {
  const [sort, setSort] = useState<SortState>(null);
  const toggle = (key: string) =>
    setSort((prev) =>
      prev?.key === key
        ? prev.dir === "asc"
          ? { key, dir: "desc" as SortDir }
          : null
        : { key, dir: "asc" as SortDir },
    );
  return { sort, toggle };
}

function sortRows<T>(
  rows: T[],
  sort: SortState,
  getters: Record<string, SortGetter<T>>,
): T[] {
  if (!sort) return rows;
  const get = getters[sort.key];
  if (!get) return rows;
  const dir = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = get(a);
    const vb = get(b);
    const ea = va === null || va === undefined || va === "";
    const eb = vb === null || vb === undefined || vb === "";
    if (ea && eb) return 0;
    if (ea) return 1; // nilai kosong selalu di bawah
    if (eb) return -1;
    if (typeof va === "number" && typeof vb === "number")
      return (va - vb) * dir;
    return String(va).localeCompare(String(vb), "id", { numeric: true }) * dir;
  });
}

/** Header kolom yang bisa diklik untuk mengurutkan tabelnya. */
function SortTh(props: {
  label: string;
  sortKey: string;
  sort: SortState;
  onToggle: (key: string) => void;
  className?: string;
  textCls?: string;
}) {
  const active = props.sort?.key === props.sortKey;
  const dir = active ? props.sort?.dir : undefined;
  return (
    <th
      className={props.className}
      aria-sort={
        active ? (dir === "asc" ? "ascending" : "descending") : undefined
      }
    >
      <button
        type="button"
        onClick={() => props.onToggle(props.sortKey)}
        aria-label={`Urutkan kolom ${props.label}${active ? (dir === "asc" ? " (naik)" : " (turun)") : ""}`}
        className={`font-data inline-flex min-h-0 items-center gap-1 font-semibold tracking-widest ${props.textCls ?? "text-[10px]"}`}
        style={{ color: active ? "var(--accent-ink)" : "var(--dim)" }}
      >
        {props.label}
        {active ? (
          dir === "asc" ? (
            <ArrowUp size={11} strokeWidth={2.5} aria-hidden />
          ) : (
            <ArrowDown size={11} strokeWidth={2.5} aria-hidden />
          )
        ) : (
          <ArrowUpDown size={11} strokeWidth={2} className="opacity-40" aria-hidden />
        )}
      </button>
    </th>
  );
}

function ViewToggle(props: {
  view: ViewMode;
  onChange: (v: ViewMode) => void;
}) {
  const btn = (mode: ViewMode, label: string, Icon: typeof Table2) => {
    const active = props.view === mode;
    return (
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        title={label}
        onClick={() => props.onChange(mode)}
        className="flex items-center justify-center px-2.5 py-1.5"
        style={{
          background: active ? "var(--accent)" : "transparent",
          color: active ? "var(--on-accent)" : "var(--dim)",
        }}
      >
        <Icon size={16} strokeWidth={2.2} aria-hidden />
      </button>
    );
  };
  return (
    <div
      className="flex overflow-hidden border border-[var(--border)]"
      style={{ borderRadius: "var(--radius)" }}
      role="group"
      aria-label="Ganti tampilan tabel atau board"
    >
      {btn("table", "Tampilan tabel", Table2)}
      {btn("board", "Tampilan board", LayoutGrid)}
    </div>
  );
}

/* ---------------- Teks panjang di tabel: potong rapi + overlay penuh ----------------
 * Hanya untuk TABLE view. Teks panjang dipotong sesuai ukuran sel
 * (1 baris untuk field mono/singkat, 2 baris untuk deskripsi) supaya
 * tinggi baris tetap seragam dan tabel rapi. Klik teks yang terpotong
 * membuka overlay berisi teks lengkap. BOARD / card view TIDAK memakai
 * komponen ini — di sana teks memang tampil terbuka penuh per kartu. */

function TextOverlay(props: {
  title: string;
  text: string;
  onClose: () => void;
  onEdit?: () => void;
  editLabel?: string;
}) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={props.title}
    >
      <button
        type="button"
        aria-label="Tutup overlay"
        className="absolute inset-0 min-h-0 bg-black/60"
        onClick={props.onClose}
      />
      <div
        className="relative flex max-h-[85vh] w-full max-w-2xl flex-col border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        style={{ borderRadius: "var(--radius)" }}
      >
        <div className="flex items-start gap-3 border-b border-[var(--border)] px-4 py-3">
          <p className="font-data min-w-0 flex-1 break-words text-xs font-bold tracking-widest text-[var(--dim)]">
            {props.title.toUpperCase()}
          </p>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Tutup"
            className="flex shrink-0 items-center justify-center border border-[var(--border)] px-2 py-1 text-[var(--dim)]"
            style={{ borderRadius: "var(--radius)" }}
          >
            <X size={15} aria-hidden />
          </button>
        </div>
        <div className="overflow-y-auto px-4 py-3">
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--text)]">
            {props.text}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-4 py-3">
          <button
            type="button"
            onClick={props.onClose}
            className="border border-[var(--border)] bg-[var(--surface2)] px-3 py-2 text-sm font-medium"
            style={{ borderRadius: "var(--radius)" }}
          >
            Tutup
          </button>
          {props.onEdit && (
            <button
              type="button"
              onClick={props.onEdit}
              className="px-3 py-2 text-sm font-bold text-[var(--on-accent)]"
              style={{ background: "var(--accent)", borderRadius: "var(--radius)" }}
            >
              {props.editLabel ?? "Edit"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------------- Overlay info (!) / panduan (?) ----------------
 * Semua teks deskripsi & panduan yang dulu tampil sebagai paragraf di
 * halaman kini dilipat ke dua ikon di toolbar nama menu: (!) info menu
 * dan (?) panduan. Klik ikon membuka overlay ini dengan isi lengkap
 * yang sama seperti teks penuh sebelumnya — halaman utama hanya
 * menyisakan baris ringkasan hitungan yang ringkas. */

function InfoOverlay(props: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={props.title}
    >
      <button
        type="button"
        aria-label="Tutup overlay"
        className="absolute inset-0 min-h-0 bg-black/60"
        onClick={props.onClose}
      />
      <div
        className="relative flex max-h-[85vh] w-full max-w-2xl flex-col border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        style={{ borderRadius: "var(--radius)" }}
      >
        <div className="flex items-start gap-3 border-b border-[var(--border)] px-4 py-3">
          <p className="font-data min-w-0 flex-1 break-words text-xs font-bold tracking-widest text-[var(--dim)]">
            {props.title.toUpperCase()}
          </p>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Tutup"
            className="flex shrink-0 items-center justify-center border border-[var(--border)] px-2 py-1 text-[var(--dim)]"
            style={{ borderRadius: "var(--radius)" }}
          >
            <X size={15} aria-hidden />
          </button>
        </div>
        <div className="space-y-3 overflow-y-auto px-4 py-3 text-sm leading-relaxed text-[var(--text)]">
          {props.children}
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-4 py-3">
          <button
            type="button"
            onClick={props.onClose}
            className="border border-[var(--border)] bg-[var(--surface2)] px-3 py-2 text-sm font-medium"
            style={{ borderRadius: "var(--radius)" }}
          >
            Tutup
          </button>
        </div>
      </div>
    </div>
  );
}

/** Judul sub-bagian di dalam overlay info / panduan. */
function GuideH(props: { children: ReactNode }) {
  return (
    <h3 className="font-data pt-1 text-[11px] font-bold tracking-widest text-[var(--dim)]">
      {props.children}
    </h3>
  );
}

/** Tombol ikon kecil di toolbar nama menu (info / panduan / lipat toolbar). */
function ToolIconBtn(props: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-label={props.label}
      aria-pressed={props.pressed}
      title={props.label}
      className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-[var(--dim)] hover:text-[var(--accent-ink)]"
      style={{ borderRadius: "var(--radius)" }}
    >
      {props.children}
    </button>
  );
}

/* ---------------- Baris nama menu + toolbar ----------------
 * Satu baris untuk nama menu dan SEMUA alat bantunya: ikon (!) info,
 * ikon (?) panduan, pencarian, toggle tabel/board, dan Refresh. Grup
 * alat TIDAK menempel ke nama menu — ia ter-anchor ke KANAN (ml-auto),
 * berdampingan langsung dengan Refresh dan tombol lipat, jadi seluruh
 * alat membentuk satu klaster kanan tanpa jarak kosong di antaranya.
 * Grup alat bisa dilipat / dibentangkan ke kanan lewat tombol panah
 * ganda di ujung baris (hide/show toolbar); nama menu dan Refresh
 * selalu tampil. Baris ini tidak membungkus (flex-nowrap) kecuali tab
 * ber-alat-khas di lebar ponsel (lihat `stacked` di bawah): nama
 * menu yang panjang dipotong ellipsis, dan pencarian tampil sebagai
 * ikon kaca pembesar saja — ketuk ikonnya baru kolom input mengembang
 * ke kiri (mengambil ruang nama menu, bukan mendorong Refresh /
 * tombol lipat ke baris bawah). Tombol X di kolom yang mengembang /
 * Escape menutup pencarian kembali jadi ikon (query ikut dibersihkan).
 * Tiap tab boleh mengisi slotnya sendiri: `subtitle` = baris deskripsi
 * kecil tepat di bawah nama menu (FILE MANAGER: path yang sedang
 * di-serving), `extraTools` = tombol ikon khas tab itu di klaster alat
 * (FILE MANAGER: folder baru / unggah / tampilkan tersembunyi, sebagai
 * pengganti toggle tabel/board yang memang tidak ada di tab itu). */

function SectionMenuBar(props: {
  title: string;
  subtitle?: ReactNode;
  toolsOpen: boolean;
  onToggleTools: () => void;
  onInfo: () => void;
  onHelp: () => void;
  search: {
    label: string;
    placeholder: string;
    value: string;
    onChange: (v: string) => void;
  } | null;
  // null = section has no table/board toggle (FILE MANAGER).
  view: ViewMode | null;
  onViewChange: (v: ViewMode) => void;
  // Tombol ikon khas section aktif, dirender di klaster alat setelah
  // pencarian (sebelum toggle tabel/board bila ada).
  extraTools?: ReactNode;
  refreshDisabled: boolean;
  // Ikon Refresh berputar tanpa menonaktifkan tombolnya (FILE MANAGER:
  // daftar folder / pratinjau sedang dimuat ulang).
  refreshSpinning?: boolean;
  onRefresh: () => void;
  refreshLabel?: string;
  meta: ReactNode;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // Toolbar dilipat → pencarian ikut kembali jadi ikon.
  useEffect(() => {
    if (!props.toolsOpen) setSearchOpen(false);
  }, [props.toolsOpen]);
  // Kolom input yang baru mengembang langsung dapat fokus.
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);
  const closeSearch = () => {
    props.search?.onChange("");
    setSearchOpen(false);
  };
  // Tab dengan alat khas (FILE MANAGER: +3 tombol ikon dan subtitle
  // serving) tidak muat satu baris di lebar ponsel — klaster alatnya
  // turun ke baris kedua (rata kanan) di bawah nama menu + Refresh,
  // dan kembali satu baris mulai breakpoint sm. Tab lain tetap satu
  // baris seperti semula di semua lebar.
  const stacked = Boolean(props.extraTools);
  return (
    <div
      className={`flex items-center gap-2 ${
        stacked ? "flex-wrap" : "flex-nowrap"
      }`}
    >
      <div className={`min-w-0 shrink ${stacked ? "order-1 flex-1" : ""}`}>
        <h1
          className="font-data truncate text-lg font-bold leading-tight tracking-wide"
          title={props.title}
        >
          {props.title}
        </h1>
        {props.subtitle}
      </div>
      <div
        className={`ml-auto flex min-w-0 items-center gap-2 overflow-hidden transition-[max-width,opacity] duration-300${
          searchOpen ? " flex-1" : ""
        }${
          stacked
            ? ` order-3 w-full justify-end sm:order-2 sm:w-auto${
                props.toolsOpen ? "" : " hidden sm:flex"
              }`
            : ""
        }`}
        style={{
          maxWidth: props.toolsOpen ? "44rem" : 0,
          opacity: props.toolsOpen ? 1 : 0,
          visibility: props.toolsOpen ? "visible" : "hidden",
        }}
        aria-hidden={!props.toolsOpen}
      >
        <ToolIconBtn label="Info menu ini" onClick={props.onInfo}>
          <Info size={16} strokeWidth={2.2} aria-hidden />
        </ToolIconBtn>
        <ToolIconBtn label="Panduan menu ini" onClick={props.onHelp}>
          <CircleHelp size={16} strokeWidth={2.2} aria-hidden />
        </ToolIconBtn>
        {props.search &&
          (searchOpen ? (
            <span className="relative min-w-0 flex-1">
              <Search
                size={14}
                aria-hidden
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--dim)]"
              />
              <input
                ref={searchInputRef}
                aria-label={props.search.label}
                className="w-full min-w-0 border border-[var(--border)] bg-[var(--surface)] py-1.5 pl-8 pr-8 text-sm"
                style={{ borderRadius: "var(--radius)" }}
                value={props.search.value}
                onChange={(e) => props.search?.onChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") closeSearch();
                }}
                placeholder={props.search.placeholder}
              />
              <button
                type="button"
                onClick={closeSearch}
                aria-label="Tutup pencarian"
                title="Tutup pencarian"
                className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center justify-center px-1.5 py-1 text-[var(--dim)] hover:text-[var(--accent-ink)]"
              >
                <X size={14} strokeWidth={2.2} aria-hidden />
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label={props.search.label}
              title={`${props.search.label} — ketuk untuk membuka kolom pencarian`}
              className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 hover:text-[var(--accent-ink)]"
              style={{
                borderRadius: "var(--radius)",
                color: props.search.value
                  ? "var(--accent-ink)"
                  : "var(--dim)",
              }}
            >
              <Search size={16} strokeWidth={2.2} aria-hidden />
            </button>
          ))}
        {props.extraTools}
        {props.view && (
          <ViewToggle view={props.view} onChange={props.onViewChange} />
        )}
      </div>
      <div
        className={`flex shrink-0 items-center gap-2${
          stacked ? " order-2 sm:order-3" : ""
        }`}
      >
        {props.meta}
        <button
          type="button"
          disabled={props.refreshDisabled}
          onClick={props.onRefresh}
          className="flex shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-[var(--dim)] hover:text-[var(--accent-ink)] disabled:opacity-50"
          style={{ borderRadius: "var(--radius)" }}
          aria-label={
            props.refreshLabel ??
            "Refresh — jalankan scan baru untuk semua data panel"
          }
          title={
            props.refreshLabel ??
            "Refresh — jalankan scan baru untuk semua data panel"
          }
        >
          <RefreshCw
            size={16}
            strokeWidth={2.2}
            aria-hidden
            className={
              props.refreshDisabled || props.refreshSpinning
                ? "animate-spin"
                : undefined
            }
          />
        </button>
        <ToolIconBtn
          label={props.toolsOpen ? "Sembunyikan toolbar" : "Tampilkan toolbar"}
          onClick={props.onToggleTools}
          pressed={props.toolsOpen}
        >
          {props.toolsOpen ? (
            <ChevronsRightLeft size={16} strokeWidth={2.2} aria-hidden />
          ) : (
            <ChevronsLeftRight size={16} strokeWidth={2.2} aria-hidden />
          )}
        </ToolIconBtn>
      </div>
    </div>
  );
}

function TruncText(props: {
  text: string;
  label: string;
  lines?: 1 | 2;
  mono?: boolean;
  className?: string;
  onEdit?: () => void;
  editLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const text = props.text;
  const lines = props.lines ?? 2;
  const threshold = lines === 1 ? 48 : 110;
  const isLong = text.length > threshold || text.includes("\n");
  const baseCls = `${props.mono ? "font-data " : ""}${props.className ?? ""}`;
  if (!text) return <span className={baseCls}>—</span>;
  if (!isLong) {
    return lines === 1 ? (
      <span className={`${baseCls} block truncate`}>{text}</span>
    ) : (
      <span className={`${baseCls} block break-words leading-snug`}>{text}</span>
    );
  }
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Klik untuk lihat isi penuh"
        aria-label={`Lihat isi penuh: ${props.label}`}
        className={`${baseCls} group block w-full min-w-0 cursor-pointer text-left underline decoration-dotted decoration-[var(--border)] underline-offset-4 hover:text-[var(--accent-ink)] hover:decoration-[var(--accent)]`}
      >
        {lines === 1 ? (
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate">{text}</span>
            <Maximize2
              size={11}
              aria-hidden
              className="shrink-0 text-[var(--accent-ink)] opacity-60 group-hover:opacity-100"
            />
          </span>
        ) : (
          <>
            <span className="line-clamp-2 min-w-0 max-w-full break-words leading-snug">
              {text}
            </span>
            <span className="font-data mt-0.5 flex items-center gap-1 text-[10px] font-semibold tracking-wide text-[var(--accent-ink)] opacity-70 group-hover:opacity-100">
              <Maximize2 size={10} aria-hidden /> LIHAT PENUH
            </span>
          </>
        )}
      </button>
      {open && (
        <TextOverlay
          title={props.label}
          text={text}
          onClose={() => setOpen(false)}
          onEdit={
            props.onEdit
              ? () => {
                  setOpen(false);
                  props.onEdit?.();
                }
              : undefined
          }
          editLabel={props.editLabel}
        />
      )}
    </>
  );
}

/* ---------------- Isi overlay info (!) / panduan (?) per menu ----------------
 * Teks-teks ini sebelumnya tampil sebagai paragraf permanen di halaman
 * (paragraf header panel, aturan papan KANBAN,
 * keterangan kolom, petunjuk pemotongan teks) — isinya dipertahankan
 * lengkap, hanya dipindah ke overlay supaya tampilan utama bersih. */

function SectionGuide(props: {
  section: SectionId;
  kind: "info" | "help";
  refreshedAt: string | null;
  onClose: () => void;
}) {
  const label = SECTIONS.find((s) => s.id === props.section)?.label ?? "";
  const title =
    props.kind === "info" ? `Info — ${label}` : `Panduan — ${label}`;

  const infoBody: Record<SectionId, ReactNode> = {
    approvals: (
      <p>
        Papan keputusan operator: item proposal, cleanup, dan adopsi yang
        menunggu keputusan (PENDING), sudah diputuskan (APPROVED /
        DECLINED), sudah dijalankan (EXECUTED), lewat deadline (DEADLINE),
        atau diarsipkan (ARCHIVED). Record dimiliki panel ini — keputusan,
        catatan, dan perpindahan status disimpan di database Governance.
        Angka besar di atas papan adalah jumlah proposal PENDING saat ini.
      </p>
    ),
    services: (
      <p>
        Daftar unit systemd dari snapshot scan terakhir — unit scope user
        (user manager user@0) dan scope system. DESC = Description= dari
        file unit-nya, USER = akun yang menjalankan unit, ENABLED =
        UnitFileState dari is-enabled, STATUS = keadaan aktif unit saat
        scan. Snapshot diganti wholesale tiap scan, dan unit yang file-nya
        sudah terhapus dari disk disaring keluar pada setiap pemuatan —
        daftar ini selalu subset dari file unit yang benar-benar ada.
      </p>
    ),
    hooks: (
      <p>
        Detail lengkap hook dari agent tools hooks.list + hooks.view +
        hooks.logs — bukan scan direktori: Refresh membangunkan agent
        untuk memperbaruinya, dan HEARTBEAT berkala bisa menyimpan
        daftar yang sama. POLL / TIMEOUT = interval polling dan batas
        script-nya, DELIVERY = permukaan chat tujuan, POLL TERAKHIR =
        outcome, waktu, durasi, dan alasan poll paling akhir, lalu
        waktu dibuat/diubah dan path script, log, dan state. Prompt
        hook tidak ditampilkan.
      </p>
    ),
    crons: (
      <p>
        Detail lengkap job terjadwal dari agent tools cron.list +
        cron.status + cron.view — bukan scan direktori, jadi cron
        goal-owned, system, dan heartbeat ikut tampil. Refresh
        membangunkan agent untuk memperbaruinya, dan HEARTBEAT berkala
        bisa menyimpan daftar yang sama. JADWAL beserta timezone-nya,
        OWNER ("system" untuk jadwal platform), EKSEKUSI (kind, mode,
        timeout, retry), run terakhir dan berikutnya, antre / jalan /
        gagal beruntun, error run terakhir bila gagal, dan path
        definisinya. Jumlah run total tidak disediakan tool (riwayat
        cron.runs terpotong, tanpa total), dan isi task tidak
        ditampilkan.
      </p>
    ),
    ports: (
      <p>
        Socket yang terdaftar saat scan terakhir, dari ss -tulnp di host —
        snapshot pada waktu scan ({fmtRefresh(props.refreshedAt)}), bukan
        tabel live. PID = proses yang memegang socket, PROTOCOL = Netid
        dari ss (tcp / tcp6 / udp / …).
      </p>
    ),
    skills: (
      <p>
        Skill yang terindeks dari path SKILLS yang tercentang di menu
        SCAN PATHS (default: USER = ~/skills, PROJECT =
        ~/workspace/custom-skills, PLATFORM = /opt/muse/skills).
        TAGS berasal dari metadata frontmatter SKILL.md masing-masing
        skill.
      </p>
    ),
    mcp: (
      <p>
        Connector / MCP server yang terindeks dari path MCP yang
        tercentang di menu SCAN PATHS (default: USER =
        ~/workspace/custom-connectors, PLATFORM = /opt/hatch/connectors).
        DETAIL dan DESC
        dibaca dari file definisi connector-nya (connector.yaml, atau
        CONNECTOR.md bila yaml tidak ada).
      </p>
    ),
    paths: (
      <p>
        Daftar default path yang di-scan host, per kategori (SERVICE,
        SKILLS, MCP) — tersimpan di scan-paths.json. Centang menentukan
        path yang dibaca scan; path baru bisa ditambahkan sendiri.
        CRON dan HOOKS tidak ada di daftar ini karena agent bisa
        me-list-nya dengan tools-nya sendiri (cron.list / hooks.list):
        Refresh membangunkan agent untuk itu, dan HEARTBEAT berkala bisa
        menyimpan daftar yang sama. PORT adalah ss live dan TRASH store
        platform yang dibaca live.
      </p>
    ),
    files: (
      <p>
        File manager untuk berkas asli di VM ini, root-nya /home/hatch
        (~) — bukan snapshot: daftar folder, pratinjau, dan semua
        tindakan (unggah, unduh, sunting teks, salin isi / path
        absolut ke clipboard, word wrap, bookmark,
        arsip zip / tar.gz, ganti nama, hapus, buat folder, SHA-256)
        bekerja langsung pada filesystem host saat itu juga. Bookmark
        adalah satu-satunya state tab ini yang disimpan panel (jalur +
        jenisnya saja, bukan isi berkas). Jalur yang keluar dari root —
        lewat .. maupun symlink — ditolak; di dalam root tidak ada yang
        dikunci, termasuk .ssh dan .env. Tab ini pindahan dari Space
        File Manager yang berdiri sendiri, jadi satu panel Governance
        membawa semuanya.
      </p>
    ),
    trash: (
      <p>
        Isi trash VM di ~/.local/share/Trash/hatch — dibaca live dari
        disk pada setiap pemuatan panel (bukan snapshot scan), jadi
        entri yang dibuang / di-restore / kedaluwarsa di luar panel
        langsung tampil apa adanya. ORIGINAL PATH = lokasi asal sebelum
        dibuang, DIHAPUS = waktu masuk trash, EXPIRY = batas simpan
        (entri aktif otomatis kedaluwarsa melewati tanggal itu), STATUS
        = active (masih bisa di-restore), restored (sudah dikembalikan),
        atau expired (sudah lewat expiry, payload tidak bisa
        dikembalikan). Angka di menu TRASH adalah jumlah entri aktif.
      </p>
    ),
  };

  const helpBody: Record<SectionId, ReactNode> = {
    approvals: (
      <>
        <p>
          Centang di kiri atas tiap kolom / grup status memilih semua item
          pada status itu saja (bukan semua status), dan kolom ID tepat di
          kanan kolom centang menampilkan nomor item. Geser kartu antar
          kolom (atau pakai menu{" "}
          <span className="font-semibold">PINDAH KE…</span> di kartu) untuk
          mengubah status. Tampilan bisa diganti kartu / tabel lewat ikon
          tabel/board di toolbar nama menu; pada tampilan tabel, item
          dikelompokkan per status dari atas ke bawah dan tiap grup status
          bisa dibuka / ditutup (collapse / expand), dan teks panjang
          (item / catatan / scope) dipotong agar baris tetap rapi — klik
          teks yang terpotong untuk melihat isi penuhnya di overlay (di
          tampilan kartu teks tetap tampil terbuka penuh). Status akhir:{" "}
          <span className="font-semibold">EXECUTED</span> &{" "}
          <span className="font-semibold">DECLINED</span> — hanya baris
          berstatus akhir yang bisa diarsipkan. Baris APPROVED yang macet
          di tengah pengerjaan bisa dikembalikan ke PENDING dengan catatan
          alasan — PENDING bukan status akhir, jadi bisa di-approve lagi
          nanti.
        </p>
        <p>
          Setiap item punya deadline (default 7 hari setelah dibuat, tidak
          bisa kurang dari itu): item terbuka (PENDING/APPROVED) yang
          deadline-nya lewat masuk kolom DEADLINE dan dari sana bisa dibuka
          kembali ke PENDING dengan deadline baru; item berstatus akhir
          tidak pernah masuk DEADLINE. Item berstatus akhir
          (EXECUTED/DECLINED) yang selama 7 hari tidak ada aktivitas —
          tidak ada perubahan status, edit catatan, atau interaksi lain —
          otomatis masuk ARCHIVED; pengecekannya berjalan otomatis saat
          data dimuat / refresh, bukan manual. Selama belum 7 hari, item
          tetap di kolom EXECUTED/DECLINED dan kartu/barisnya menampilkan
          sisa hari menuju auto-arsip. Baris di arsip bisa dikembalikan ke
          kolom status akhirnya atau di-prune (hapus permanen).
        </p>
      </>
    ),
    services: (
      <p>
        Kontrol menjalankan systemctl di VM, kini dua kolom terpisah:
        START/STOP menjalankan / menghentikan unit, ENABLED/DISABLED
        mengubah UnitFileState unit (Enable/Disable) — baris langsung
        membaca ulang state-nya setelah aksi. Unit static/masked tidak
        bisa di-toggle enable (kolom ENABLED/DISABLED tampil “—”). Kontrol scope user
        butuh user manager (user@0) aktif; bila sedang down, keeper
        menghidupkannya kembali lebih dulu. Klik header kolom untuk
        mengurutkan; di tampilan tabel teks panjang (DESC / EXEC) dipotong
        agar baris rapi — klik teksnya untuk lihat penuh di overlay.
      </p>
    ),
    hooks: (
      <p>
        Satu-satunya aksi di menu ini adalah Enable / Disable di kolom
        ACTION: tombol membangunkan agent, agent menjalankan
        hooks.enable / hooks.disable, membaca ulang barisnya, dan
        menyimpan hasil nyata — baris berubah begitu hasil itu masuk,
        bukan ditebak panel. Satu aksi agent berjalan pada satu waktu.
        Klik header kolom untuk mengurutkan; path panjang di tabel
        dipotong — klik untuk lihat penuh di overlay.
      </p>
    ),
    crons: (
      <p>
        Menu ini hanya menampilkan — tidak ada kolom ACTION. Enable /
        disable cron dari panel tidak support: runtime menolak mutasi
        cron dari task Space (“execution has no durable presentation
        chat owner”), dan delivery chat_id Main yang dikirim eksplisit
        terbukti tidak menggantikan chat owner itu. Yang berhasil
        hanya toggle HOOKS, jadi action CRON dihapus; enable / disable
        cron dilakukan dari chat utama. Klik header kolom untuk
        mengurutkan; teks panjang di tabel dipotong — klik untuk lihat
        penuh di overlay.
      </p>
    ),
    ports: (
      <p>
        Menu ini menampilkan snapshot hasil ss saat scan terakhir — untuk
        keadaan saat ini, jalankan Refresh. Klik header kolom untuk
        mengurutkan (PORT dan PID diurutkan numerik).
      </p>
    ),
    skills: (
      <p>
        Pencarian mencakup slug / nama / deskripsi / tag, dan kata
        "platform", "user", atau "project" menyaring berdasarkan asal.
        Klik tag pada
        kartu untuk menyaring per tag; reset saringan tag dari baris
        ringkasan di atas daftar. Klik header kolom untuk mengurutkan; di
        tampilan tabel teks panjang dipotong — klik untuk lihat penuh di
        overlay.
      </p>
    ),
    mcp: (
      <p>
        Pencarian mencakup nama / detail / deskripsi, dan kata "platform"
        atau "user" menyaring berdasarkan asal. Klik header kolom untuk
        mengurutkan; di tampilan tabel teks panjang dipotong — klik untuk
        lihat penuh di overlay.
      </p>
    ),
    paths: (
      <p>
        Hilangkan centang untuk berhenti men-scan sebuah path tanpa
        menghapusnya dari daftar; ikon × menghapus barisnya. Formulir di
        bawah tiap kategori menambah path baru (diawali ~/ atau /)
        beserta asalnya — untuk SERVICE asalnya adalah scope unit
        (user / system). Perubahan tersimpan saat itu juga dan berlaku
        pada Refresh berikutnya.
      </p>
    ),
    files: (
      <p>
        Ketuk folder untuk masuk, ketuk berkas untuk pratinjau (teks /
        kode bisa disunting sebaris lalu disimpan; gambar, audio, video,
        dan PDF tampil sebaris). Di bawah nama menu tertulis path yang
        sedang di-serving (root-nya /home/hatch), breadcrumb menunjukkan
        jalur saat ini, dan kolom "Ke jalur…" melompat langsung ke folder
        atau berkas (mis. workspace/ts-spaces atau ~/.ssh/config).
        Pencarian di toolbar menyaring nama di folder yang sedang dibuka;
        tombol Nama / Ukuran / Diubah mengurutkan (folder selalu di atas).
        Alat khas tab ini duduk di toolbar nama menu: ikon folder membuat
        folder baru, ikon unggah mengunggah berkas (menanyakan dulu
        sebelum menimpa berkas yang sudah ada), dan ikon mata menampilkan
        berkas tersembunyi (dotfiles). Menu ⋯ di tiap baris: pratinjau,
        unduh, salin isi (berkas teks — isi penuh ke clipboard, biner /
        media ditolak dengan pemberitahuan), salin path absolut
        (/home/hatch/… untuk berkas maupun folder), bookmark,
        arsipkan, ganti nama, hapus — hapus folder
        beserta isinya butuh centang eksplisit di dialognya. Tombol
        Salin isi dan Salin path yang sama ada di baris aksi pratinjau
        (saat menyunting, Salin isi menyalin draf yang belum disimpan;
        pratinjau terpotong tetap menyalin isi penuh, maks 8 MB), dan
        keduanya memberi pemberitahuan setelah tersalin. Di
        pratinjau teks / kode ada tombol Wrap untuk menghidupkan /
        mematikan word wrap (pilihan tersimpan di peramban), tombol
        Baris untuk nomor baris, dan tombol Warna untuk syntax
        highlighting menurut ekstensi berkas (keduanya juga berlaku
        di editor dan tersimpan di peramban; berkas sangat besar
        tampil polos agar tetap ringan). Pratinjau hanya dibatasi
        ukuran: berkas apa pun ≤512 KB bisa direview sebaris —
        yang isinya teks (mis. unit .service) tampil dan bisa
        disunting sebagai teks, yang biner sejati tampil sebagai
        hex dump; di atas 512 KB pratinjau terpotong pada batas
        itu dengan pemberitahuan dan tombol unduh isi penuh
        (tidak bisa disunting dari pratinjau terpotong). Bookmark
        menyimpan jalur penuh dan persisten: ikon bookmark di ujung
        breadcrumb menandai folder yang sedang dibuka, tombol Bookmark
        di pratinjau menandai berkasnya, dan daftar bookmark tampil di
        atas daftar berkas — ketuk bookmark folder untuk melompat ke
        foldernya, ketuk bookmark berkas untuk langsung membuka
        pratinjaunya. Arsipkan… membuat berkas .zip atau .tar.gz dari
        berkas / folder terpilih, disimpan di folder yang sama dan bisa
        langsung diunduh dari dialognya. Checklist: centang di tiap
        baris (atau "Semua" untuk yang tampil) memunculkan bar aksi
        massal di bawah — Unduh .zip, Arsipkan… satu arsip untuk
        semua yang tercentang, Salin path absolut satu per baris,
        Bookmark, dan Hapus… dengan daftar nama persis, centang
        rekursif eksplisit untuk folder, dan hasil per item (yang
        gagal tetap tercentang). Centang hanya untuk folder yang
        sedang dibuka dan bersih saat pindah folder. Refresh di tab ini hanya
        menyegarkan daftar folder dan pratinjau File Manager — tidak
        menjalankan scan panel dan tidak menyentuh tab lain. Posisi
        folder dan pratinjau yang terbuka tetap dipertahankan saat pindah
        tab lain lalu kembali.
      </p>
    ),
    trash: (
      <p>
        Restore mengembalikan entri aktif ke ORIGINAL PATH-nya; bila di
        lokasi itu sudah ada file/dir lain, hasil restore diberi akhiran
        "-restored" — tidak pernah menimpa yang sudah ada. Hapus
        permanen menghapus entri dari disk untuk selamanya (tidak bisa
        di-undo) dan selalu minta konfirmasi dengan path asal ditampilkan
        dulu. Saring per status lewat chip Semua / Aktif / Restored /
        Expired di atas daftar; pencarian mencakup path, status, dan
        trash_id. Klik header kolom untuk mengurutkan; path panjang di
        tabel dipotong satu baris — klik untuk lihat penuh di overlay.
      </p>
    ),
  };

  return (
    <InfoOverlay title={title} onClose={props.onClose}>
      {props.kind === "info" ? (
        <>
          <GuideH>PANEL</GuideH>
          <p>
            Tombol Refresh menjalankan dua jalur: scan host langsung
            (hitungan detik) untuk SERVICE, PORT, SKILLS, dan MCP dari
            path yang tercentang di menu SCAN PATHS, lalu membangunkan
            agent lewat agent task untuk memperbarui CRON dari cron.list
            dan HOOKS dari hooks.list — menu yang bisa di-list agent
            tools tidak pernah di-scan dari direktori. HEARTBEAT berkala
            bisa menyimpan daftar agent yang sama saat itu juga. KANBAN
            dibaca ulang bersamaan.
            FILE MANAGER pengecualian: ia membaca filesystem langsung,
            bukan snapshot, dan Refresh di tab itu hanya menyegarkan
            daftar folder dan pratinjau.
            Scan yang menggantung tanpa hasil otomatis dianggap gagal
            setelah 3 menit (tidak menggantung selamanya), dan kontrol
            service scope user menghidupkan kembali user manager (user@0)
            lewat keeper bila sedang down · snapshot terakhir:{" "}
            {fmtRefresh(props.refreshedAt)}.
          </p>
          <GuideH>{label}</GuideH>
          {infoBody[props.section]}
        </>
      ) : (
        <>
          <GuideH>TOOLBAR</GuideH>
          <p>
            Semua alat menu duduk di baris nama menu: ikon (!) membuka info
            menu, ikon (?) membuka panduan ini, kolom pencarian menyaring
            baris pada menu yang aktif, ikon tabel/board mengganti
            tampilan, dan Refresh menjalankan scan baru untuk seluruh
            panel. FILE MANAGER mengisi slot yang sama dengan alatnya
            sendiri (folder baru, unggah, tampilkan berkas tersembunyi)
            sebagai pengganti ikon tabel/board, dan Refresh di tab itu
            hanya menyegarkan daftar foldernya, bukan scan panel. Tombol
            panah ganda di ujung kanan baris melipat / membentangkan
            toolbar itu — nama menu dan Refresh tetap tampil saat toolbar
            terlipat.
          </p>
          <GuideH>TABEL &amp; BOARD</GuideH>
          <p>
            Klik header kolom untuk mengurutkan tabel (klik lagi untuk
            arah sebaliknya, klik ketiga kembali ke urutan bawaan).
            Tabel menampilkan maksimum 50 baris per halaman — pindah
            halaman mengganti baris yang tampil. Di tampilan tabel, teks
            panjang dipotong sesuai ukuran sel agar baris tetap rapi;
            klik teks yang terpotong untuk membaca isi penuhnya di
            overlay. Di tampilan board / kartu, teks memang tampil
            terbuka penuh per kartu.
          </p>
          <GuideH>{label}</GuideH>
          {helpBody[props.section]}
        </>
      )}
    </InfoOverlay>
  );
}

/* ---------------- Pagination — 50 baris per halaman ---------------- */

const PAGE_SIZE = 50;

/**
 * Pagination halaman tetap: tiap halaman menampilkan MAKSIMUM 50 baris —
 * halaman 1 = baris 1-50, halaman 2 = 51-100, dst. Pindah halaman
 * MENGGANTI baris yang tampil, bukan menambah (bukan lazy load akumulatif).
 * Filter / pencarian / urutan berubah -> kembali ke halaman 1
 * (penyesuaian state saat render, pola resmi React).
 */
function usePagedRows<T>(rows: T[], resetDeps: unknown[]) {
  const [page, setPage] = useState(1);
  const depsKey = resetDeps.map((d) => String(d ?? "")).join("\u0001");
  const [seenKey, setSeenKey] = useState(depsKey);
  if (depsKey !== seenKey) {
    setSeenKey(depsKey);
    setPage(1);
  }
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * PAGE_SIZE;
  const paged = rows.slice(start, start + PAGE_SIZE);
  const goToPage = useCallback(
    (n: number) => setPage(Math.max(1, Math.floor(n) || 1)),
    [],
  );
  const goPrev = useCallback(() => setPage((v) => Math.max(1, v - 1)), []);
  const goNext = useCallback(() => setPage((v) => v + 1), []);
  return {
    paged,
    total,
    page: safePage,
    totalPages,
    hasPrev: safePage > 1,
    hasNext: safePage < totalPages,
    goPrev,
    goNext,
    goToPage,
    rangeStart: total === 0 ? 0 : start + 1,
    rangeEnd: start + paged.length,
  };
}

/** Nomor halaman yang ditampilkan: semua bila <= 7, selain itu jendela di sekitar halaman aktif + elipsis. */
function pageItems(page: number, totalPages: number): (number | "ellipsis")[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const items: (number | "ellipsis")[] = [1];
  const lo = Math.max(2, page - 1);
  const hi = Math.min(totalPages - 1, page + 1);
  if (lo > 2) items.push("ellipsis");
  for (let n = lo; n <= hi; n++) items.push(n);
  if (hi < totalPages - 1) items.push("ellipsis");
  items.push(totalPages);
  return items;
}

/** Bar pagination di bawah tabel/board: info rentang + navigasi halaman (maks 50 baris per halaman). */
function Pager(props: {
  total: number;
  page: number;
  totalPages: number;
  rangeStart: number;
  rangeEnd: number;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onGoToPage: (n: number) => void;
}) {
  if (props.total <= PAGE_SIZE) return null;
  const btnCls =
    "border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-40";
  const activeCls =
    "px-3 py-2 text-sm font-bold text-[var(--on-accent)] border border-[var(--accent)]";
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <p className="font-data text-xs text-[var(--dim)]" aria-live="polite">
        Menampilkan {props.rangeStart}-{props.rangeEnd} dari {props.total}{" "}
        baris · Halaman {props.page} dari {props.totalPages} ({PAGE_SIZE} per
        halaman)
      </p>
      <nav
        className="ml-auto flex flex-wrap items-center gap-2"
        aria-label="Navigasi halaman"
      >
        <button
          type="button"
          onClick={props.onPrev}
          disabled={!props.hasPrev}
          className={btnCls + " min-w-10 text-base font-bold"}
          style={{ borderRadius: "var(--radius)" }}
          aria-label="Halaman sebelumnya"
        >
          {"<"}
        </button>
        {pageItems(props.page, props.totalPages).map((item, idx) =>
          item === "ellipsis" ? (
            <span
              key={"ellipsis-" + idx}
              className="font-data px-1 text-sm text-[var(--dim)]"
              aria-hidden="true"
            >
              &#8230;
            </span>
          ) : (
            <button
              key={item}
              type="button"
              onClick={() => props.onGoToPage(item)}
              className={item === props.page ? activeCls : btnCls}
              style={{
                borderRadius: "var(--radius)",
                background: item === props.page ? "var(--accent)" : undefined,
              }}
              aria-label={"Ke halaman " + item}
              aria-current={item === props.page ? "page" : undefined}
            >
              {item}
            </button>
          ),
        )}
        <button
          type="button"
          onClick={props.onNext}
          disabled={!props.hasNext}
          className={btnCls + " min-w-10 text-base font-bold"}
          style={{ borderRadius: "var(--radius)" }}
          aria-label="Halaman berikutnya"
        >
          {">"}
        </button>
      </nav>
    </div>
  );
}

const SECTIONS: { id: SectionId; label: string; short: string }[] = [
  { id: "approvals", label: "KANBAN", short: "KB" },
  { id: "services", label: "SERVICE", short: "SV" },
  { id: "hooks", label: "HOOKS", short: "HK" },
  { id: "crons", label: "CRON", short: "CR" },
  { id: "ports", label: "PORT", short: "PT" },
  { id: "skills", label: "SKILLS", short: "SK" },
  { id: "mcp", label: "MCP", short: "MC" },
  { id: "paths", label: "SCAN PATHS", short: "SP" },
  { id: "files", label: "FILE MANAGER", short: "FM" },
  { id: "trash", label: "TRASH", short: "TR" },
];

/**
 * Konfigurasi kolom pencarian toolbar per menu (label aksesibel +
 * placeholder yang sama seperti kolom pencarian lama di tiap section).
 * Untuk KANBAN, pencarian toolbar = pencarian teks item (filter ITEM
 * lama); filter terstrukturnya (jenis / tipe / status / tanggal) tetap
 * formulir di dalam section.
 */
const SECTION_SEARCH: Record<
  SectionId,
  { label: string; placeholder: string } | null
> = {
  approvals: { label: "Cari item", placeholder: "cari item…" },
  services: { label: "Cari service", placeholder: "cari unit / deskripsi…" },
  hooks: { label: "Cari hook", placeholder: "cari hook / script…" },
  crons: { label: "Cari cron", placeholder: "cari cron / jadwal / owner…" },
  ports: { label: "Cari port", placeholder: "cari service / port…" },
  skills: {
    label: "Cari skill",
    placeholder: "cari slug / nama / deskripsi / tag…",
  },
  mcp: { label: "Cari MCP / connector", placeholder: "cari connector…" },
  paths: null,
  files: { label: "Cari berkas", placeholder: "saring folder ini…" },
  trash: { label: "Cari trash", placeholder: "cari path / status / trash_id…" },
};

function statusChip(status: Approval["status"]) {
  const map: Record<Approval["status"], { label: string; cls: string }> = {
    pending: {
      label: "PENDING",
      cls: "border-[var(--accent)] text-[var(--accent-ink)]",
    },
    approved: { label: "APPROVED", cls: "border-[var(--go)] text-[var(--go)]" },
    declined: { label: "DECLINED", cls: "border-[var(--stop)] text-[var(--stop)]" },
    executed: { label: "EXECUTED", cls: "border-[var(--info)] text-[var(--info)]" },
  };
  const m = map[status];
  return (
    <span
      className={`font-data inline-block border px-1.5 py-0.5 text-[11px] font-semibold tracking-wide ${m.cls}`}
      style={{ borderRadius: 3 }}
    >
      {m.label}
    </span>
  );
}

/** Status akhir (terminal): hanya baris ini yang boleh diarsipkan. */
function isTerminalStatus(status: Approval["status"]): boolean {
  return status === "executed" || status === "declined";
}

function archivedChip() {
  return (
    <span
      className="font-data inline-block border border-[var(--dim)] px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-[var(--dim)]"
      style={{ borderRadius: 3 }}
    >
      ARCHIVED
    </span>
  );
}

/**
 * Penanda sisa hari deadline untuk baris terbuka (PENDING/APPROVED).
 * Baris terminal tidak ditandai — deadline tidak lagi relevan.
 * daysLeft < 0: lewat (merah) · 0: hari ini (merah) · 1–3: mendekati
 * (accent, dengan ⚠) · > 3: redup.
 */
function deadlineMeta(r: Approval) {
  if (r.daysLeft === null || isTerminalStatus(r.status)) return null;
  const n = r.daysLeft;
  if (n < 0)
    return (
      <span className="font-bold text-[var(--stop)]">LEWAT {-n} HARI</span>
    );
  if (n === 0)
    return <span className="font-bold text-[var(--stop)]">DEADLINE HARI INI</span>;
  if (n <= 3)
    return (
      <span className="font-semibold text-[var(--accent-ink)]">⚠ SISA {n} HARI</span>
    );
  return <span className="text-[var(--dim)]">sisa {n} hari</span>;
}

/**
 * Penanda auto-arsip untuk baris terminal (EXECUTED/DECLINED) yang belum
 * diarsipkan: item tanpa aktivitas selama 7 hari otomatis masuk ARCHIVED
 * (pengecekan berjalan di server saat refresh / muat state). Di sini hanya
 * ditampilkan sisa harinya — dihitung dari autoArchiveAt server.
 * ≤ 2 hari: accent (segera arsip) · > 2 hari: redup.
 */
function autoArchiveMeta(r: Approval) {
  if (r.archived || !isTerminalStatus(r.status) || !r.autoArchiveAt) return null;
  const ms = new Date(r.autoArchiveAt).getTime() - Date.now();
  if (Number.isNaN(ms)) return null;
  const days = Math.ceil(ms / 86_400_000);
  if (days <= 0)
    return (
      <span className="font-semibold text-[var(--accent-ink)]">
        auto-arsip saat pengecekan berikutnya
      </span>
    );
  if (days <= 2)
    return (
      <span className="font-semibold text-[var(--accent-ink)]">
        ⚠ auto-arsip dalam {days} hari
      </span>
    );
  return <span className="text-[var(--dim)]">auto-arsip dalam {days} hari</span>;
}

function kindLabel(kind: Approval["kind"]) {
  return kind === "proposal" ? "Proposal" : kind === "cleanup" ? "Cleanup" : "Adopsi prod";
}

function fmtRefresh(iso: string | null): string {
  if (!iso) return "belum pernah";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("id-ID", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/* ---------------- Approvals ---------------- */

type KanbanColId =
  | "pending"
  | "approved"
  | "executed"
  | "declined"
  | "deadline"
  | "arsip";

const KANBAN_COLUMNS: { id: KanbanColId; label: string; hint: string }[] = [
  { id: "pending", label: "PENDING", hint: "menunggu keputusan" },
  { id: "approved", label: "APPROVED", hint: "izin diberikan — menunggu / sedang dikerjakan" },
  { id: "executed", label: "EXECUTED", hint: "status akhir — selesai dikerjakan · auto-arsip setelah 7 hari tanpa aktivitas" },
  { id: "declined", label: "DECLINED", hint: "status akhir — ditolak · auto-arsip setelah 7 hari tanpa aktivitas" },
  { id: "deadline", label: "DEADLINE", hint: "lewat deadline, masih terbuka" },
  { id: "arsip", label: "ARCHIVED", hint: "status akhir yang diarsipkan (manual / otomatis)" },
];

/** Kolom kanban sebuah baris: arsip > deadline (turunan) > status. */
function colOfApproval(r: Approval): KanbanColId {
  if (r.archived) return "arsip";
  if (r.expired) return "deadline";
  return r.status;
}

/**
 * Kolom tujuan yang LEGAL dari posisi kartu saat ini — menu "PINDAH KE…"
 * hanya menawarkan ini, supaya pilihan yang pasti ditolak lifecycle tidak
 * pernah tampil. Selaras dengan `transition()` dan guard server:
 * pending → approved/declined · approved → pending (via editor alasan) /
 * executed / declined · deadline → pending (buka kembali) ·
 * executed/declined → arsip · arsip → kolom status akhirnya.
 */
function legalTargets(r: Approval): KanbanColId[] {
  const from = colOfApproval(r);
  switch (from) {
    case "arsip":
      return [r.status];
    case "deadline":
      return ["pending"];
    case "pending":
      return ["approved", "declined"];
    case "approved":
      return ["pending", "executed", "declined"];
    default:
      return ["arsip"];
  }
}

function ApprovalsSection({
  state,
  tools,
}: {
  state: State;
  tools: SectionTools;
}) {
  const queryClient = useQueryClient();
  // Pencarian item KANBAN = kolom pencarian di toolbar nama menu
  // (tools.q) — satu-satunya kolom cari teks bebas untuk menu ini.
  const { view, q: fItem, onQChange: setFItem } = tools;
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [fStatus, setFStatus] = useState<string>("all");
  const [fKind, setFKind] = useState<string>("all");
  const [fType, setFType] = useState<string>("all");
  const [fDate, setFDate] = useState("");
  const [bulkNote, setBulkNote] = useState("");
  const [bulkError, setBulkError] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteError, setNoteError] = useState("");
  const [pruneConfirm, setPruneConfirm] = useState(false);
  const [archiveMsg, setArchiveMsg] = useState("");
  const [returningId, setReturningId] = useState<number | null>(null);
  const [returnNote, setReturnNote] = useState("");
  const [returnError, setReturnError] = useState("");
  const [reopenDays, setReopenDays] = useState(7);
  const [dragId, setDragId] = useState<number | null>(null);
  const [dragOverCol, setDragOverCol] = useState<KanbanColId | null>(null);
  const [dropHint, setDropHint] = useState("");
  const [collapsedCols, setCollapsedCols] = useState<ReadonlySet<KanbanColId>>(
    new Set(),
  );
  const toggleCol = (id: KanbanColId) =>
    setCollapsedCols((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const allRows = state.approvals;
  const deadlineRows = useMemo(
    () => allRows.filter((r) => !r.archived && r.expired),
    [allRows],
  );
  const activeRows = useMemo(
    () => allRows.filter((r) => !r.archived && !r.expired),
    [allRows],
  );
  const archivedRows = useMemo(() => allRows.filter((r) => r.archived), [allRows]);
  const pendingCount = activeRows.filter((r) => r.status === "pending").length;
  const types = useMemo(
    () => [...new Set(allRows.map((r) => r.type).filter(Boolean))].sort(),
    [allRows],
  );
  const filtered = useMemo(
    () =>
      allRows.filter((r) => {
        if (fStatus !== "all" && r.status !== fStatus) return false;
        if (fKind !== "all" && r.kind !== fKind) return false;
        if (fType !== "all" && r.type !== fType) return false;
        if (fItem && !r.item.toLowerCase().includes(fItem.toLowerCase())) return false;
        if (fDate && r.createdDate !== fDate) return false;
        return true;
      }),
    [allRows, fStatus, fKind, fType, fItem, fDate],
  );
  const byCol = useMemo(() => {
    const m = new Map<KanbanColId, Approval[]>();
    for (const c of KANBAN_COLUMNS) m.set(c.id, []);
    for (const r of filtered) {
      const arr = m.get(colOfApproval(r));
      if (arr) arr.push(r);
    }
    return m;
  }, [filtered]);

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["gov-state"] });

  const decide = useMutation({
    mutationFn: async (decision: "approved" | "declined") =>
      await api.decideApprovals({
        ids: [...selected],
        decision,
        note: bulkNote.trim() ? bulkNote.trim() : undefined,
      }),
    onSuccess: (res, decision) => {
      setSelected(new Set());
      setBulkNote("");
      setBulkError("");
      setArchiveMsg(
        res.skipped > 0
          ? `${res.updated} baris diputuskan ${decision === "approved" ? "APPROVED" : "DECLINED"} · ${res.skipped} dilewati — Approve hanya untuk baris PENDING; Decline hanya untuk baris PENDING / APPROVED.`
          : `${res.updated} baris diputuskan ${decision === "approved" ? "APPROVED" : "DECLINED"}.`,
      );
      void invalidate();
    },
    onError: (e) => setBulkError(e instanceof Error ? e.message : String(e)),
  });

  const markExecuted = useMutation({
    mutationFn: async () => await api.markExecuted({ ids: [...selected] }),
    onSuccess: (res) => {
      setSelected(new Set());
      setBulkError("");
      setArchiveMsg(
        res.skipped > 0
          ? `${res.updated} baris ditandai EXECUTED · ${res.skipped} dilewati — EXECUTED hanya dari APPROVED (PENDING harus di-approve dulu).`
          : `${res.updated} baris ditandai EXECUTED.`,
      );
      void invalidate();
    },
    onError: (e) => setBulkError(e instanceof Error ? e.message : String(e)),
  });

  const returnSel = useMutation({
    mutationFn: async () =>
      await api.returnToPending({ ids: [...selected], note: bulkNote.trim() }),
    onSuccess: (res) => {
      setSelected(new Set());
      setBulkNote("");
      setBulkError("");
      setArchiveMsg(
        res.skipped > 0
          ? `${res.updated} baris dikembalikan ke PENDING · ${res.skipped} dilewati — hanya baris APPROVED yang bisa dikembalikan.`
          : `${res.updated} baris dikembalikan ke PENDING.`,
      );
      void invalidate();
    },
    onError: (e) => setBulkError(e instanceof Error ? e.message : String(e)),
  });

  const returnOne = useMutation({
    mutationFn: async (args: { id: number; note: string }) =>
      await api.returnToPending({ ids: [args.id], note: args.note }),
    onSuccess: () => {
      setReturningId(null);
      setReturnNote("");
      setReturnError("");
      setArchiveMsg("Baris dikembalikan ke PENDING dengan catatan alasan.");
      void invalidate();
    },
    onError: (e) => setReturnError(e instanceof Error ? e.message : String(e)),
  });

  const reopenSel = useMutation({
    mutationFn: async () =>
      await api.reopenApprovals({
        ids: [...selected],
        extendDays: Math.min(365, Math.max(7, reopenDays || 7)),
      }),
    onSuccess: (res) => {
      setSelected(new Set());
      setBulkError("");
      setArchiveMsg(
        res.skipped > 0
          ? `${res.updated} baris dibuka kembali ke PENDING · deadline baru ${res.deadline} · ${res.skipped} dilewati (bukan item deadline yang terbuka).`
          : `${res.updated} baris dibuka kembali ke PENDING · deadline baru ${res.deadline}.`,
      );
      void invalidate();
    },
    onError: (e) => setBulkError(e instanceof Error ? e.message : String(e)),
  });

  const reopenOne = useMutation({
    mutationFn: async (id: number) =>
      await api.reopenApprovals({
        ids: [id],
        extendDays: Math.min(365, Math.max(7, reopenDays || 7)),
      }),
    onSuccess: (res) => {
      setArchiveMsg(`Dibuka kembali ke PENDING · deadline baru ${res.deadline}.`);
      void invalidate();
    },
    onError: (e) =>
      setArchiveMsg(
        `Gagal membuka kembali: ${e instanceof Error ? e.message : String(e)}`,
      ),
  });

  const archiveSel = useMutation({
    mutationFn: async () => await api.archiveApprovals({ ids: [...selected] }),
    onSuccess: (res) => {
      setSelected(new Set());
      setBulkError("");
      setArchiveMsg(
        res.skipped > 0
          ? `${res.updated} diarsipkan · ${res.skipped} dilewati — hanya status akhir (executed / declined) yang bisa diarsipkan.`
          : `${res.updated} baris diarsipkan.`,
      );
      void invalidate();
    },
    onError: (e) => setBulkError(e instanceof Error ? e.message : String(e)),
  });

  const unarchiveSel = useMutation({
    mutationFn: async () => await api.unarchiveApprovals({ ids: [...selected] }),
    onSuccess: (res) => {
      setSelected(new Set());
      setPruneConfirm(false);
      setBulkError("");
      setArchiveMsg(`${res.updated} baris dikembalikan dari arsip ke daftar aktif.`);
      void invalidate();
    },
    onError: (e) => setBulkError(e instanceof Error ? e.message : String(e)),
  });

  const pruneSel = useMutation({
    mutationFn: async () => await api.pruneApprovals({ ids: [...selected] }),
    onSuccess: (res) => {
      setSelected(new Set());
      setPruneConfirm(false);
      setBulkError("");
      setArchiveMsg(
        res.skipped > 0
          ? `${res.deleted} baris arsip di-prune (hapus permanen) · ${res.skipped} dilewati karena belum diarsipkan.`
          : `${res.deleted} baris arsip di-prune (hapus permanen).`,
      );
      void invalidate();
    },
    onError: (e) => setBulkError(e instanceof Error ? e.message : String(e)),
  });

  const pruneAllArchived = useMutation({
    mutationFn: async () =>
      await api.pruneApprovals({ ids: archivedRows.map((r) => r.id) }),
    onSuccess: (res) => {
      setSelected(new Set());
      setPruneConfirm(false);
      setBulkError("");
      setArchiveMsg(`${res.deleted} baris arsip di-prune (hapus permanen).`);
      void invalidate();
    },
    onError: (e) => setBulkError(e instanceof Error ? e.message : String(e)),
  });

  const saveNote = useMutation({
    mutationFn: async (args: { id: number; note: string }) =>
      await api.updateApprovalNote(args),
    onSuccess: () => {
      setEditingNoteId(null);
      setNoteError("");
      void invalidate();
    },
    onError: (e) => setNoteError(e instanceof Error ? e.message : String(e)),
  });

  /* Perpindahan satu kartu (drag & drop / menu "Pindah ke…") */
  const decideOne = useMutation({
    mutationFn: async (args: { id: number; decision: "approved" | "declined" }) =>
      await api.decideApprovals({ ids: [args.id], decision: args.decision }),
    onSuccess: (res, vars) => {
      setArchiveMsg(
        res.updated === 0
          ? "Tidak dipindah — status kartu sudah berubah atau transisi ini tidak diizinkan lifecycle."
          : vars.decision === "approved"
            ? "Kartu dipindah ke APPROVED."
            : "Kartu dipindah ke DECLINED.",
      );
      void invalidate();
    },
    onError: (e) =>
      setArchiveMsg(`Gagal memindah kartu: ${e instanceof Error ? e.message : String(e)}`),
  });

  const executedOne = useMutation({
    mutationFn: async (id: number) => await api.markExecuted({ ids: [id] }),
    onSuccess: (res) => {
      setArchiveMsg(
        res.updated === 0
          ? "Tidak dipindah ke EXECUTED — hanya kartu APPROVED yang bisa dieksekusi; approve dulu."
          : "Kartu dipindah ke EXECUTED.",
      );
      void invalidate();
    },
    onError: (e) =>
      setArchiveMsg(`Gagal memindah kartu: ${e instanceof Error ? e.message : String(e)}`),
  });

  const archiveOne = useMutation({
    mutationFn: async (id: number) => await api.archiveApprovals({ ids: [id] }),
    onSuccess: (res) => {
      setArchiveMsg(
        res.updated > 0
          ? "Kartu diarsipkan."
          : "Tidak diarsipkan — hanya status akhir (executed / declined) yang bisa diarsipkan.",
      );
      void invalidate();
    },
    onError: (e) =>
      setArchiveMsg(`Gagal memindah kartu: ${e instanceof Error ? e.message : String(e)}`),
  });

  const unarchiveOne = useMutation({
    mutationFn: async (id: number) => await api.unarchiveApprovals({ ids: [id] }),
    onSuccess: () => {
      setArchiveMsg("Kartu dikembalikan dari arsip ke kolom status akhirnya.");
      void invalidate();
    },
    onError: (e) =>
      setArchiveMsg(`Gagal memindah kartu: ${e instanceof Error ? e.message : String(e)}`),
  });

  /**
   * Aturan transisi kanban (selaras lifecycle server):
   * pending → approved/declined · approved → executed/declined ·
   * approved → pending hanya dengan catatan alasan (editor di kartu) ·
   * deadline → pending hanya via Buka kembali (deadline baru) ·
   * executed/declined → arsip · arsip → kolom status akhirnya.
   * Kolom DEADLINE tidak bisa diisi manual (turunan dari tanggal).
   */
  const transition = (r: Approval, target: KanbanColId) => {
    const from = colOfApproval(r);
    if (from === target) return;
    setDropHint("");
    if (target === "deadline") {
      setDropHint(
        "Kolom DEADLINE tidak bisa diisi manual — item masuk sendiri saat deadline-nya lewat. Buka kembali item DEADLINE ke PENDING untuk memberinya deadline baru.",
      );
      return;
    }
    if (from === "arsip") {
      if (target === r.status) {
        unarchiveOne.mutate(r.id);
      } else {
        setDropHint(
          "Item arsip harus dikembalikan dulu ke kolom status akhirnya (EXECUTED / DECLINED) sebelum bisa dipindah ke mana pun.",
        );
      }
      return;
    }
    if (from === "deadline") {
      if (target === "pending") {
        reopenOne.mutate(r.id);
      } else {
        setDropHint(
          "Item DEADLINE hanya bisa dibuka kembali ke PENDING (dengan deadline baru) — putuskan langkah berikutnya dari sana.",
        );
      }
      return;
    }
    switch (target) {
      case "pending":
        if (from === "approved") {
          setReturningId(r.id);
          setReturnNote("");
          setReturnError("");
          setDropHint(
            "APPROVED → PENDING hanya dengan catatan alasan — isi alasannya pada kartu di kolom APPROVED, lalu konfirmasi.",
          );
        } else {
          setDropHint(
            "Item berstatus akhir (EXECUTED / DECLINED) tidak bisa kembali ke PENDING.",
          );
        }
        return;
      case "approved":
        if (from === "pending") decideOne.mutate({ id: r.id, decision: "approved" });
        else setDropHint("Hanya item PENDING yang bisa dipindah ke APPROVED.");
        return;
      case "executed":
        if (from === "approved") executedOne.mutate(r.id);
        else
          setDropHint(
            "EXECUTED hanya dari APPROVED — approve dulu, kerjakan, lalu tandai executed.",
          );
        return;
      case "declined":
        if (from === "pending" || from === "approved")
          decideOne.mutate({ id: r.id, decision: "declined" });
        else setDropHint("Item berstatus akhir tidak bisa dipindah ke DECLINED.");
        return;
      case "arsip":
        if (isTerminalStatus(r.status)) archiveOne.mutate(r.id);
        else
          setDropHint(
            "Hanya item berstatus akhir (EXECUTED / DECLINED) yang bisa diarsipkan.",
          );
        return;
    }
  };

  const toggle = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const allFilteredSelected =
    filtered.length > 0 && filtered.every((r) => selected.has(r.id));
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) filtered.forEach((r) => next.delete(r.id));
      else filtered.forEach((r) => next.add(r.id));
      return next;
    });
  };

  /**
   * Checkbox "pilih semua" per STATUS (kiri atas tiap kolom / grup):
   * hanya memilih / membatalkan item di kolom status itu saja —
   * pilihan di kolom lain tidak tersentuh.
   */
  const toggleColRows = (rows: Approval[]) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const allSel =
        rows.length > 0 && rows.every((r) => next.has(r.id));
      if (allSel) rows.forEach((r) => next.delete(r.id));
      else rows.forEach((r) => next.add(r.id));
      return next;
    });
  };

  const selectedRows = useMemo(
    () => allRows.filter((r) => selected.has(r.id)),
    [allRows, selected],
  );
  const selActive = selectedRows.filter((r) => !r.archived);
  const selArchivedRows = selectedRows.filter((r) => r.archived);
  const selExpired = selectedRows.filter((r) => !r.archived && r.expired);
  const selectedArchivable = selectedRows.filter(
    (r) => !r.archived && isTerminalStatus(r.status),
  ).length;
  const selectedNonTerminal = selectedRows.filter(
    (r) => !r.archived && !isTerminalStatus(r.status),
  ).length;
  const selectedApproved = selectedRows.filter(
    (r) => !r.archived && r.status === "approved",
  ).length;
  const selectedPending = selectedRows.filter(
    (r) => !r.archived && r.status === "pending",
  ).length;

  const filterInputCls =
    "w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]";
  const filterLabelCls =
    "font-data block text-[10px] font-semibold tracking-widest text-[var(--dim)]";

  const renderCard = (r: Approval) => {
    const col = colOfApproval(r);
    return (
      <div
        key={r.id}
        draggable
        onDragStart={(e) => {
          setDragId(r.id);
          e.dataTransfer.setData("text/plain", String(r.id));
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragEnd={() => {
          setDragId(null);
          setDragOverCol(null);
        }}
        className="cursor-grab border border-[var(--border)] bg-[var(--surface)] p-3 active:cursor-grabbing"
        style={{
          borderRadius: "var(--radius)",
          background: selected.has(r.id) ? "var(--surface2)" : undefined,
          opacity: dragId === r.id ? 0.5 : undefined,
        }}
      >
        <div className="flex items-start gap-2">
          <input
            type="checkbox"
            aria-label={`Pilih: ${r.item}`}
            checked={selected.has(r.id)}
            onChange={() => toggle(r.id)}
            className="mt-1"
          />
          <span
            className="font-data mt-0.5 w-9 shrink-0 text-[11px] font-semibold text-[var(--dim)]"
            title={`ID item: ${r.id}`}
          >
            #{r.id}
          </span>
          <div className="min-w-0 flex-1">
            <div className="font-medium leading-snug">{r.item}</div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              {statusChip(r.status)}
              {col === "deadline" && (
                <span
                  className="font-data inline-block border border-[var(--stop)] px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-[var(--stop)]"
                  style={{ borderRadius: 3 }}
                >
                  LEWAT DEADLINE
                </span>
              )}
              {r.archived && archivedChip()}
              <span className="font-data text-[11px] text-[var(--dim)]">
                {kindLabel(r.kind)}
                {r.type ? ` · ${r.type}` : ""}
              </span>
            </div>
            <div className="font-data mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-[var(--dim)]">
              <span>dibuat: {r.createdDate || "—"}</span>
              <span>
                deadline: {r.deadlineDate || "—"}
                {deadlineMeta(r) && <> · {deadlineMeta(r)}</>}
              </span>
              <span>diputuskan: {r.decidedAt ?? "—"}</span>
              {autoArchiveMeta(r) && <span>{autoArchiveMeta(r)}</span>}
              {r.archived && <span>diarsipkan: {r.archivedAt ?? "—"}</span>}
              {r.method && <span>metode: {r.method}</span>}
            </div>
            {r.scope && (
              <div className="font-data mt-1 text-[11px] text-[var(--dim)]">{r.scope}</div>
            )}
            {col === "approved" && (
              <div className="mt-2">
                {returningId === r.id ? (
                  <ReturnToPendingEditor
                    value={returnNote}
                    onChange={setReturnNote}
                    error={returnError}
                    saving={returnOne.isPending}
                    onSubmit={() => {
                      if (!returnNote.trim()) {
                        setReturnError("Alasan wajib diisi.");
                        return;
                      }
                      setReturnError("");
                      returnOne.mutate({ id: r.id, note: returnNote.trim() });
                    }}
                    onCancel={() => setReturningId(null)}
                  />
                ) : (
                  <button
                    type="button"
                    className="text-left text-[11px] font-medium text-[var(--accent-ink)] underline"
                    aria-label={`Kembalikan ke PENDING: ${r.item}`}
                    onClick={() => {
                      setReturningId(r.id);
                      setReturnNote("");
                      setReturnError("");
                    }}
                  >
                    ↩ Kembalikan ke PENDING
                  </button>
                )}
              </div>
            )}
            {col === "deadline" && (
              <div className="mt-2">
                <button
                  type="button"
                  disabled={reopenOne.isPending}
                  className="text-left text-[11px] font-bold text-[var(--accent-ink)] underline"
                  aria-label={`Buka kembali: ${r.item}`}
                  onClick={() => reopenOne.mutate(r.id)}
                >
                  Buka kembali
                </button>
              </div>
            )}
            <div className="mt-2 border-t border-[var(--border)] pt-2">
              {editingNoteId === r.id ? (
                <NoteEditor
                  value={noteDraft}
                  onChange={setNoteDraft}
                  error={noteError}
                  saving={saveNote.isPending}
                  onSave={() => saveNote.mutate({ id: r.id, note: noteDraft })}
                  onCancel={() => setEditingNoteId(null)}
                />
              ) : (
                <button
                  type="button"
                  className="text-left text-xs text-[var(--dim)]"
                  aria-label={`Edit catatan: ${r.item}`}
                  onClick={() => {
                    setEditingNoteId(r.id);
                    setNoteDraft(r.note);
                    setNoteError("");
                  }}
                >
                  {r.note || <span className="italic">+ catatan / alasan</span>}
                </button>
              )}
            </div>
            <label className="font-data mt-2 block text-[10px] font-semibold tracking-widest text-[var(--dim)]">
              PINDAH KE…
              <select
                aria-label={`Pindah status: ${r.item}`}
                value=""
                onChange={(e) => {
                  const v = e.target.value as KanbanColId;
                  if (v) transition(r, v);
                }}
                className="mt-1 w-full min-w-0 max-w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs font-normal normal-case tracking-normal text-[var(--text)]"
                style={{ borderRadius: "var(--radius)" }}
              >
                <option value="">pilih kolom…</option>
                {KANBAN_COLUMNS.filter((c) => legalTargets(r).includes(c.id)).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </div>
    );
  };

  const renderTableRow = (r: Approval) => {
    const col = colOfApproval(r);
    return (
      <tr
        key={r.id}
        className="border-b border-[var(--border)]"
        style={{
          background: selected.has(r.id) ? "var(--surface2)" : undefined,
        }}
      >
        <td className={tdCompactWrapTop}>
          <input
            type="checkbox"
            aria-label={`Pilih: ${r.item}`}
            checked={selected.has(r.id)}
            onChange={() => toggle(r.id)}
          />
        </td>
        <td
          className={`${tdCompactWrapTop} font-data font-semibold text-[var(--dim)]`}
        >
          #{r.id}
        </td>
        <td className={`${tdTrunc} overflow-hidden`}>
          <div className="font-medium">
            <TruncText text={r.item} label={`Item #${r.id}`} lines={2} />
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {statusChip(r.status)}
            {col === "deadline" && (
              <span
                className="font-data inline-block border border-[var(--stop)] px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-[var(--stop)]"
                style={{ borderRadius: 3 }}
              >
                LEWAT DEADLINE
              </span>
            )}
            {r.archived && archivedChip()}
          </div>
          {r.scope && (
            <div className="font-data mt-1 min-w-0 text-[11px] text-[var(--dim)]">
              <TruncText text={r.scope} label={`Scope item #${r.id}`} lines={1} mono />
            </div>
          )}
          {r.archived && (
            <div className="font-data mt-1 text-[11px] text-[var(--dim)]">
              diarsipkan: {r.archivedAt ?? "—"}
            </div>
          )}
          {col === "approved" && returningId === r.id && (
            <div className="mt-2">
              <ReturnToPendingEditor
                value={returnNote}
                onChange={setReturnNote}
                error={returnError}
                saving={returnOne.isPending}
                onSubmit={() => {
                  if (!returnNote.trim()) {
                    setReturnError("Alasan wajib diisi.");
                    return;
                  }
                  setReturnError("");
                  returnOne.mutate({ id: r.id, note: returnNote.trim() });
                }}
                onCancel={() => setReturningId(null)}
              />
            </div>
          )}
        </td>
        <td className={`${tdCompactWrapTop} font-data text-[var(--dim)]`}>
          {kindLabel(r.kind)}
          {r.type ? ` · ${r.type}` : ""}
        </td>
        <td className={`${tdCompactWrapTop} font-data`}>
          {r.createdDate || "—"}
        </td>
        <td className={`${tdCompactWrapTop} font-data`}>
          {r.deadlineDate || "—"}
          {deadlineMeta(r) && <div>{deadlineMeta(r)}</div>}
        </td>
        <td className={`${tdCompactWrapTop} font-data`}>
          {r.decidedAt ?? "—"}
          {autoArchiveMeta(r) && <div>{autoArchiveMeta(r)}</div>}
        </td>
        <td className={`${tdTrunc} overflow-hidden`}>
          {editingNoteId === r.id ? (
            <NoteEditor
              value={noteDraft}
              onChange={setNoteDraft}
              error={noteError}
              saving={saveNote.isPending}
              onSave={() => saveNote.mutate({ id: r.id, note: noteDraft })}
              onCancel={() => setEditingNoteId(null)}
            />
          ) : r.note ? (
            <div>
              <TruncText
                text={r.note}
                label={`Catatan: ${r.item}`}
                lines={2}
                className="text-[var(--dim)]"
                editLabel="Edit catatan"
                onEdit={() => {
                  setEditingNoteId(r.id);
                  setNoteDraft(r.note);
                  setNoteError("");
                }}
              />
              {r.note.length <= 110 && !r.note.includes("\n") && (
                <button
                  type="button"
                  className="font-data mt-0.5 text-[10px] font-semibold tracking-wide text-[var(--accent-ink)] underline"
                  aria-label={`Edit catatan: ${r.item}`}
                  onClick={() => {
                    setEditingNoteId(r.id);
                    setNoteDraft(r.note);
                    setNoteError("");
                  }}
                >
                  EDIT CATATAN
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              className="text-left text-xs text-[var(--dim)]"
              aria-label={`Edit catatan: ${r.item}`}
              onClick={() => {
                setEditingNoteId(r.id);
                setNoteDraft(r.note);
                setNoteError("");
              }}
            >
              <span className="italic">+ catatan / alasan</span>
            </button>
          )}
        </td>
        <td className={`${tdCompactWrapTop} overflow-hidden`}>
          {r.method && (
            <div className="font-data text-[11px] text-[var(--dim)]">
              metode:
              <TruncText
                text={r.method}
                label={`Metode item #${r.id}`}
                lines={2}
              />
            </div>
          )}
          {col === "approved" && returningId !== r.id && (
            <button
              type="button"
              className="text-left text-[11px] font-medium text-[var(--accent-ink)] underline"
              aria-label={`Kembalikan ke PENDING: ${r.item}`}
              onClick={() => {
                setReturningId(r.id);
                setReturnNote("");
                setReturnError("");
              }}
            >
              ↩ Kembalikan ke PENDING
            </button>
          )}
          {col === "deadline" && (
            <button
              type="button"
              disabled={reopenOne.isPending}
              className="text-left text-[11px] font-bold text-[var(--accent-ink)] underline"
              aria-label={`Buka kembali: ${r.item}`}
              onClick={() => reopenOne.mutate(r.id)}
            >
              Buka kembali
            </button>
          )}
          <label className="font-data mt-1 block text-[10px] font-semibold tracking-widest text-[var(--dim)]">
            PINDAH KE…
            <select
              aria-label={`Pindah status: ${r.item}`}
              value=""
              onChange={(e) => {
                const v = e.target.value as KanbanColId;
                if (v) transition(r, v);
              }}
              className="mt-1 w-full min-w-0 max-w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs font-normal normal-case tracking-normal text-[var(--text)]"
              style={{ borderRadius: "var(--radius)" }}
            >
              <option value="">pilih kolom…</option>
              {KANBAN_COLUMNS.filter((c) => legalTargets(r).includes(c.id)).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        </td>
      </tr>
    );
  };

  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
        <div>
          <div
            className="font-data text-5xl font-bold leading-none"
            style={{ color: pendingCount > 0 ? "var(--accent)" : "var(--go)" }}
          >
            {pendingCount}
          </div>
          <div className="font-data mt-1 text-[11px] tracking-widest text-[var(--dim)]">
            PROPOSAL PENDING
          </div>
        </div>
        <div className="font-data pb-1 text-xs text-[var(--dim)]">
          {activeRows.filter((r) => r.status === "approved").length} approved ·{" "}
          {activeRows.filter((r) => r.status === "declined").length} declined ·{" "}
          {activeRows.filter((r) => r.status === "executed").length} executed ·{" "}
          {activeRows.length} aktif · {deadlineRows.length} deadline ·{" "}
          {archivedRows.length} archived
        </div>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowAdd((v) => !v)}
            className="border border-[var(--border)] bg-[var(--surface2)] px-3 py-2 text-sm font-medium"
            style={{ borderRadius: "var(--radius)" }}
          >
            {showAdd ? "Tutup form" : "+ Proposal baru"}
          </button>
        </div>
      </div>

      {/* Aturan papan kini tinggal di overlay panduan (ikon ? di toolbar
          nama menu) — di sini hanya tersisa aksi prune arsip. */}
      {archivedRows.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={pruneAllArchived.isPending}
            onClick={() => {
              setSelected(new Set(archivedRows.map((r) => r.id)));
              setPruneConfirm(true);
            }}
            className="border border-[var(--stop)] px-3 py-2 text-sm font-medium text-[var(--stop)]"
            style={{ borderRadius: "var(--radius)" }}
          >
            Prune semua arsip ({archivedRows.length})
          </button>
        </div>
      )}
      {archiveMsg && (
        <p
          className="mt-2 border border-[var(--info)] px-3 py-2 text-xs text-[var(--info)]"
          style={{ borderRadius: "var(--radius)" }}
          aria-live="polite"
        >
          {archiveMsg}
        </p>
      )}
      {dropHint && (
        <p
          className="mt-2 border border-[var(--accent)] px-3 py-2 text-xs text-[var(--accent-ink)]"
          style={{ borderRadius: "var(--radius)" }}
          aria-live="polite"
        >
          {dropHint}
        </p>
      )}

      {deadlineRows.length > 0 && (
        <div
          className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 border border-[var(--stop)] p-3"
          style={{ borderRadius: "var(--radius)" }}
        >
          <p className="min-w-0 flex-1 text-sm">
            <span className="font-semibold text-[var(--stop)]">
              {deadlineRows.length} item melewati deadline
            </span>{" "}
            dan masih terbuka — lihat kolom DEADLINE.{" "}
            <span className="font-semibold">Buka kembali</span> mengembalikannya ke
            PENDING dengan deadline baru.
          </p>
          <label className="font-data flex items-center gap-2 text-xs text-[var(--dim)]">
            DEADLINE BARU: HARI INI +
            <input
              {...FIELDS.reopenApprovals.extendDays}
              type="number"
              aria-label="Perpanjangan deadline dalam hari saat membuka kembali"
              className="w-20 border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              style={{ borderRadius: "var(--radius)" }}
              value={reopenDays}
              onChange={(e) => setReopenDays(Number(e.target.value))}
            />
            HARI
          </label>
        </div>
      )}

      {showAdd && <AddApprovalForm onDone={() => setShowAdd(false)} />}

      {/* Filter terstruktur per kolom — pencarian teks item ada di
          toolbar nama menu (kolom pencarian di samping ikon info). */}
      <div className="mt-5 grid grid-cols-2 gap-2 md:grid-cols-4">
        <label className={filterLabelCls}>
          JENIS
          <select
            aria-label="Filter jenis"
            className={filterInputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={fKind}
            onChange={(e) => setFKind(e.target.value)}
          >
            <option value="all">semua</option>
            <option value="proposal">Proposal</option>
            <option value="cleanup">Cleanup</option>
            <option value="adoption">Adopsi prod</option>
          </select>
        </label>
        <label className={filterLabelCls}>
          TIPE
          <select
            aria-label="Filter tipe"
            className={filterInputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={fType}
            onChange={(e) => setFType(e.target.value)}
          >
            <option value="all">semua</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label className={filterLabelCls}>
          STATUS
          <select
            aria-label="Filter status"
            className={filterInputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={fStatus}
            onChange={(e) => setFStatus(e.target.value)}
          >
            <option value="all">semua</option>
            <option value="pending">pending</option>
            <option value="approved">approved</option>
            <option value="declined">declined</option>
            <option value="executed">executed</option>
          </select>
        </label>
        <label className={filterLabelCls}>
          TGL DIBUAT
          <input
            aria-label="Filter tanggal dibuat"
            type="date"
            className={filterInputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={fDate}
            onChange={(e) => setFDate(e.target.value)}
          />
        </label>
      </div>

      {/* Bulk action bar */}
      {selected.size > 0 && (
        <div
          className="sticky top-2 z-10 mt-4 border border-[var(--accent)] bg-[var(--surface)] p-3"
          style={{ borderRadius: "var(--radius)" }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-data text-sm font-semibold">
              {selected.size} dipilih
            </span>
            {!pruneConfirm && selActive.length > 0 && (
              <>
                <input
                  {...FIELDS.decideApprovals.note}
                  aria-label="Catatan untuk keputusan massal"
                  className="min-w-40 flex-1 border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm"
                  style={{ borderRadius: "var(--radius)" }}
                  value={bulkNote}
                  onChange={(e) => setBulkNote(e.target.value)}
                  placeholder="alasan / catatan (opsional; wajib diisi untuk Kembalikan ke PENDING)"
                />
                <button
                  type="button"
                  disabled={decide.isPending || selectedPending === 0}
                  onClick={() => decide.mutate("approved")}
                  title={
                    selectedPending === 0
                      ? "Tidak ada baris PENDING dalam pilihan — Approve hanya untuk baris PENDING"
                      : "Approve baris PENDING yang dipilih"
                  }
                  className="px-4 py-2 text-sm font-bold text-black disabled:opacity-40"
                  style={{ background: "var(--go)", borderRadius: "var(--radius)" }}
                >
                  ✓ Approve{selectedPending > 0 ? ` (${selectedPending})` : ""}
                </button>
                <button
                  type="button"
                  disabled={
                    decide.isPending || selectedPending + selectedApproved === 0
                  }
                  onClick={() => decide.mutate("declined")}
                  title={
                    selectedPending + selectedApproved === 0
                      ? "Tidak ada baris PENDING / APPROVED dalam pilihan"
                      : "Decline baris PENDING / APPROVED yang dipilih"
                  }
                  className="px-4 py-2 text-sm font-bold text-white disabled:opacity-40"
                  style={{ background: "var(--stop)", borderRadius: "var(--radius)" }}
                >
                  ✕ Decline
                  {selectedPending + selectedApproved > 0
                    ? ` (${selectedPending + selectedApproved})`
                    : ""}
                </button>
                <button
                  type="button"
                  disabled={markExecuted.isPending || selectedApproved === 0}
                  onClick={() => markExecuted.mutate()}
                  title={
                    selectedApproved === 0
                      ? "Tidak ada baris APPROVED dalam pilihan — EXECUTED hanya dari APPROVED; approve dulu"
                      : "Tandai baris APPROVED yang dipilih sebagai executed"
                  }
                  className="border border-[var(--info)] px-3 py-2 text-sm font-medium text-[var(--info)] disabled:opacity-40"
                  style={{ borderRadius: "var(--radius)" }}
                >
                  Tandai executed
                  {selectedApproved > 0 ? ` (${selectedApproved})` : ""}
                </button>
                <button
                  type="button"
                  disabled={returnSel.isPending || selectedApproved === 0}
                  onClick={() => {
                    if (!bulkNote.trim()) {
                      setBulkError(
                        "Catatan alasan wajib diisi untuk mengembalikan ke PENDING (isi kolom catatan di atas).",
                      );
                      return;
                    }
                    setBulkError("");
                    returnSel.mutate();
                  }}
                  title={
                    selectedApproved === 0
                      ? "Tidak ada baris APPROVED dalam pilihan"
                      : "Kembalikan baris APPROVED yang macet ke PENDING — catatan di atas jadi alasannya"
                  }
                  className="border border-[var(--accent)] px-3 py-2 text-sm font-medium text-[var(--accent-ink)] disabled:opacity-40"
                  style={{ borderRadius: "var(--radius)" }}
                >
                  ↩ Kembalikan ke PENDING
                  {selectedApproved > 0 ? ` (${selectedApproved})` : ""}
                </button>
                <button
                  type="button"
                  disabled={archiveSel.isPending || selectedArchivable === 0}
                  onClick={() => archiveSel.mutate()}
                  title={
                    selectedArchivable === 0
                      ? "Tidak ada baris berstatus akhir (executed / declined) dalam pilihan"
                      : "Arsipkan baris berstatus akhir"
                  }
                  className="border border-[var(--dim)] px-3 py-2 text-sm font-medium text-[var(--text)] disabled:opacity-40"
                  style={{ borderRadius: "var(--radius)" }}
                >
                  Arsipkan{selectedArchivable > 0 ? ` (${selectedArchivable})` : ""}
                </button>
                {selectedNonTerminal > 0 && (
                  <span className="font-data text-[11px] text-[var(--dim)]">
                    {selectedNonTerminal} baris belum status akhir — tidak ikut diarsipkan
                  </span>
                )}
              </>
            )}
            {!pruneConfirm && selExpired.length > 0 && (
              <>
                <button
                  type="button"
                  disabled={reopenSel.isPending}
                  onClick={() => reopenSel.mutate()}
                  className="px-4 py-2 text-sm font-bold text-[var(--on-accent)]"
                  style={{ background: "var(--accent)", borderRadius: "var(--radius)" }}
                >
                  Buka kembali ({selExpired.length})
                </button>
                <span className="font-data text-[11px] text-[var(--dim)]">
                  kembali ke PENDING · deadline baru hari ini +{" "}
                  {Math.min(365, Math.max(7, reopenDays || 7))} hari
                </span>
              </>
            )}
            {!pruneConfirm && selArchivedRows.length > 0 && (
              <>
                <button
                  type="button"
                  disabled={unarchiveSel.isPending}
                  onClick={() => unarchiveSel.mutate()}
                  className="border border-[var(--info)] px-3 py-2 text-sm font-medium text-[var(--info)]"
                  style={{ borderRadius: "var(--radius)" }}
                >
                  Kembalikan ke aktif
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelected(new Set(selArchivedRows.map((r) => r.id)));
                    setPruneConfirm(true);
                  }}
                  className="px-4 py-2 text-sm font-bold text-white"
                  style={{ background: "var(--stop)", borderRadius: "var(--radius)" }}
                >
                  Prune (hapus permanen)
                </button>
              </>
            )}
            {pruneConfirm && (
              <>
                <span className="text-sm font-semibold text-[var(--stop)]">
                  Hapus permanen {selected.size} baris arsip? Tidak bisa dibatalkan.
                </span>
                <button
                  type="button"
                  disabled={pruneSel.isPending || pruneAllArchived.isPending}
                  onClick={() => pruneSel.mutate()}
                  className="px-4 py-2 text-sm font-bold text-white"
                  style={{ background: "var(--stop)", borderRadius: "var(--radius)" }}
                >
                  Ya, prune {selected.size} baris
                </button>
                <button
                  type="button"
                  onClick={() => setPruneConfirm(false)}
                  className="px-2 py-2 text-sm text-[var(--dim)]"
                >
                  Batal prune
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setSelected(new Set());
                setPruneConfirm(false);
              }}
              className="px-2 py-2 text-sm text-[var(--dim)]"
            >
              Batal
            </button>
          </div>
          {bulkError && (
            <p className="mt-2 text-sm text-[var(--stop)]">{bulkError}</p>
          )}
        </div>
      )}

      {/* Papan Kanban — kolom per status, kartu bisa di-drag antar kolom */}
      <div className="mt-4 flex items-center gap-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            aria-label="Pilih semua baris yang tampil"
            checked={allFilteredSelected}
            onChange={toggleAll}
          />
          Pilih semua yang tampil ({filtered.length})
        </label>
        {filtered.length === 0 && (
          <span className="text-sm text-[var(--dim)]">
            Tidak ada baris yang cocok dengan filter.
          </span>
        )}
      </div>
      {view === "board" ? (
      <div className="mt-3 flex gap-3 overflow-x-auto overscroll-x-contain pb-2">
        {KANBAN_COLUMNS.map((col) => {
          const cards = byCol.get(col.id) ?? [];
          return (
            <section
              key={col.id}
              aria-label={`Kolom ${col.label}`}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setDragOverCol(col.id);
              }}
              onDragLeave={() =>
                setDragOverCol((c) => (c === col.id ? null : c))
              }
              onDrop={(e) => {
                e.preventDefault();
                const id =
                  dragId ?? Number(e.dataTransfer.getData("text/plain"));
                setDragOverCol(null);
                setDragId(null);
                const r = allRows.find((x) => x.id === id);
                if (r) transition(r, col.id);
              }}
              className="flex min-w-[272px] flex-1 flex-col border"
              style={{
                borderRadius: "var(--radius)",
                borderColor:
                  dragOverCol === col.id ? "var(--accent)" : "var(--border)",
                background:
                  dragOverCol === col.id ? "var(--surface2)" : "var(--surface)",
              }}
            >
              <header className="border-b border-[var(--border)] px-3 py-2">
                <div className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    aria-label={`Pilih semua item di kolom ${col.label}`}
                    title={`Pilih semua item di kolom ${col.label} saja`}
                    checked={
                      cards.length > 0 &&
                      cards.every((r) => selected.has(r.id))
                    }
                    disabled={cards.length === 0}
                    ref={(el) => {
                      if (el)
                        el.indeterminate =
                          cards.some((r) => selected.has(r.id)) &&
                          !cards.every((r) => selected.has(r.id));
                    }}
                    onChange={() => toggleColRows(cards)}
                    className="mt-0.5 shrink-0 disabled:opacity-40"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <h3
                        className="font-data text-[13px] font-bold tracking-wide"
                        style={
                          col.id === "deadline" && cards.length > 0
                            ? { color: "var(--stop)" }
                            : undefined
                        }
                      >
                        {col.label}
                      </h3>
                      <span className="font-data text-xs text-[var(--dim)]">
                        {cards.length}
                      </span>
                    </div>
                    <p className="font-data mt-0.5 text-[10px] leading-snug text-[var(--dim)]">
                      {col.hint}
                    </p>
                  </div>
                </div>
              </header>
              <div className="flex max-h-[72vh] flex-col gap-2 overflow-y-auto p-2">
                {cards.map((r) => renderCard(r))}
                {cards.length === 0 && (
                  <p className="px-1 py-4 text-center text-xs text-[var(--dim)]">
                    Kosong
                  </p>
                )}
              </div>
            </section>
          );
        })}
      </div>
      ) : (
        /* Tampilan tabel — grup per STATUS dari atas ke bawah, tiap grup collapse/expand */
        <div className="mt-3 flex flex-col gap-3">
          {KANBAN_COLUMNS.map((col) => {
            const cards = byCol.get(col.id) ?? [];
            const isCollapsed = collapsedCols.has(col.id);
            const panelId = `kanban-tabel-${col.id}`;
            return (
              <section
                key={col.id}
                aria-label={`Grup status ${col.label}`}
                className="border border-[var(--border)] bg-[var(--surface)]"
                style={{ borderRadius: "var(--radius)" }}
              >
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  aria-controls={panelId}
                  aria-label={`${isCollapsed ? "Buka" : "Tutup"} grup ${col.label}`}
                  onClick={() => toggleCol(col.id)}
                  className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-left"
                >
                  {isCollapsed ? (
                    <ChevronRight size={16} strokeWidth={2.4} aria-hidden />
                  ) : (
                    <ChevronDown size={16} strokeWidth={2.4} aria-hidden />
                  )}
                  <span
                    className="font-data text-[13px] font-bold tracking-wide"
                    style={
                      col.id === "deadline" && cards.length > 0
                        ? { color: "var(--stop)" }
                        : undefined
                    }
                  >
                    {col.label}
                  </span>
                  <span className="font-data text-xs text-[var(--dim)]">
                    {cards.length} item
                  </span>
                  <span className="font-data hidden text-[10px] leading-snug text-[var(--dim)] sm:inline">
                    {col.hint}
                  </span>
                </button>
                {!isCollapsed && (
                  <div id={panelId} className="border-t border-[var(--border)]">
                    {cards.length === 0 ? (
                      <p className="px-3 py-4 text-center text-xs text-[var(--dim)]">
                        Kosong
                      </p>
                    ) : (
                      <div className="overflow-x-auto overscroll-x-contain">
                        {/* table-fixed + colgroup yang sama di semua grup:
                            lebar kolom konsisten antar grup status dan
                            konten panjang (ITEM/CATATAN) tidak melebarkan
                            kolom — teksnya dipotong TruncText, isi penuh
                            dibuka lewat LIHAT PENUH. */}
                        <table className="w-full min-w-[1080px] table-fixed border-collapse">
                          <colgroup>
                            <col style={{ width: 36 }} />
                            <col style={{ width: 52 }} />
                            <col style={{ width: "24%" }} />
                            <col style={{ width: "10%" }} />
                            <col style={{ width: "7.5%" }} />
                            <col style={{ width: "8.5%" }} />
                            <col style={{ width: "10.5%" }} />
                            <col style={{ width: "18.5%" }} />
                            <col style={{ width: "13%" }} />
                          </colgroup>
                          <thead>
                            <tr className="border-b-2 border-[var(--border)]">
                              <th className={thCompact}>
                                <input
                                  type="checkbox"
                                  aria-label={`Pilih semua item di grup ${col.label}`}
                                  title={`Pilih semua item di grup ${col.label} saja`}
                                  checked={
                                    cards.length > 0 &&
                                    cards.every((r) => selected.has(r.id))
                                  }
                                  disabled={cards.length === 0}
                                  ref={(el) => {
                                    if (el)
                                      el.indeterminate =
                                        cards.some((r) =>
                                          selected.has(r.id),
                                        ) &&
                                        !cards.every((r) =>
                                          selected.has(r.id),
                                        );
                                  }}
                                  onChange={() => toggleColRows(cards)}
                                />
                              </th>
                              <th className={thCompact}>ID</th>
                              <th className={thCompact}>ITEM</th>
                              <th className={thCompact}>JENIS · TIPE</th>
                              <th className={thCompact}>DIBUAT</th>
                              <th className={thCompact}>DEADLINE</th>
                              <th className={thCompact}>DIPUTUSKAN</th>
                              <th className={thCompact}>CATATAN</th>
                              <th className={thCompact}>ACTION</th>
                            </tr>
                          </thead>
                          <tbody>{cards.map((r) => renderTableRow(r))}</tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ReturnToPendingEditor(props: {
  value: string;
  onChange: (v: string) => void;
  error: string;
  saving: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <div>
      <textarea
        {...FIELDS.returnToPending.note}
        aria-label="Alasan mengembalikan ke PENDING"
        className="w-full min-w-44 border border-[var(--accent)] bg-[var(--bg)] px-2 py-1.5 text-sm"
        style={{ borderRadius: "var(--radius)" }}
        rows={2}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder="alasan macet, mis. browser share terputus, tidak bisa dilanjutkan"
      />
      <div className="mt-1 flex gap-2">
        <button
          type="button"
          disabled={props.saving}
          onClick={props.onSubmit}
          className="px-3 py-1 text-xs font-bold text-[var(--on-accent)]"
          style={{ background: "var(--accent)", borderRadius: "var(--radius)" }}
        >
          Kembalikan ke PENDING
        </button>
        <button type="button" onClick={props.onCancel} className="px-2 py-1 text-xs text-[var(--dim)]">
          Batal
        </button>
      </div>
      {props.error && <p className="mt-1 text-xs text-[var(--stop)]">{props.error}</p>}
    </div>
  );
}

function NoteEditor(props: {
  value: string;
  onChange: (v: string) => void;
  error: string;
  saving: boolean;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div>
      <textarea
        {...FIELDS.updateApprovalNote.note}
        aria-label="Catatan operator"
        className="w-full border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm"
        style={{ borderRadius: "var(--radius)" }}
        rows={3}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder="alasan / catatan (opsional)"
      />
      <div className="mt-1 flex gap-2">
        <button
          type="button"
          disabled={props.saving}
          onClick={props.onSave}
          className="px-3 py-1 text-xs font-bold text-[var(--on-accent)]"
          style={{ background: "var(--accent)", borderRadius: "var(--radius)" }}
        >
          Simpan
        </button>
        <button type="button" onClick={props.onCancel} className="px-2 py-1 text-xs text-[var(--dim)]">
          Batal
        </button>
      </div>
      {props.error && <p className="mt-1 text-xs text-[var(--stop)]">{props.error}</p>}
    </div>
  );
}

/** Local YYYY-MM-DD, n days from today (default/min untuk input deadline). */
function localDatePlus(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function AddApprovalForm({ onDone }: { onDone: () => void }) {
  const queryClient = useQueryClient();
  const [item, setItem] = useState("");
  const [kind, setKind] = useState<"proposal" | "cleanup" | "adoption">("proposal");
  const [type, setType] = useState("");
  const [deadline, setDeadline] = useState(() => localDatePlus(7));
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  const add = useMutation({
    mutationFn: async () =>
      await api.addApproval({
        kind,
        item: item.trim(),
        type: type.trim(),
        deadline: deadline.trim(),
        note: note.trim(),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["gov-state"] });
      onDone();
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });

  const inputCls =
    "w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm";
  const labelCls = "font-data block text-[10px] font-semibold tracking-widest text-[var(--dim)]";

  return (
    <form
      className="mt-4 border border-[var(--border)] bg-[var(--surface)] p-3"
      style={{ borderRadius: "var(--radius)" }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!item.trim()) {
          setError("Item wajib diisi.");
          return;
        }
        setError("");
        add.mutate();
      }}
    >
      <div className="grid gap-2 md:grid-cols-2">
        <label className={`${labelCls} md:col-span-2`}>
          ITEM *
          <input
            {...FIELDS.addApproval.item}
            aria-label="Item proposal"
            className={inputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={item}
            onChange={(e) => setItem(e.target.value)}
            placeholder="mis. Hapus file X / signup test Y"
          />
        </label>
        <label className={labelCls}>
          JENIS
          <select
            aria-label="Jenis proposal"
            className={inputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={kind}
            onChange={(e) => setKind(e.target.value as typeof kind)}
          >
            <option value="proposal">Proposal</option>
            <option value="cleanup">Cleanup</option>
            <option value="adoption">Adopsi prod</option>
          </select>
        </label>
        <label className={labelCls}>
          TIPE
          <input
            {...FIELDS.addApproval.type}
            aria-label="Tipe proposal"
            className={inputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={type}
            onChange={(e) => setType(e.target.value)}
            placeholder="signup / config / cleanup / decision…"
          />
        </label>
        <label className={labelCls}>
          DEADLINE (MIN. 7 HARI SETELAH DIBUAT)
          <input
            {...FIELDS.addApproval.deadline}
            type="date"
            min={localDatePlus(7)}
            aria-label="Deadline proposal"
            className={inputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={deadline}
            onChange={(e) => setDeadline(e.target.value)}
          />
        </label>
        <label className={labelCls}>
          CATATAN
          <input
            {...FIELDS.addApproval.note}
            aria-label="Catatan proposal"
            className={inputCls}
            style={{ borderRadius: "var(--radius)" }}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      </div>
      {error && <p className="mt-2 text-sm text-[var(--stop)]">{error}</p>}
      <button
        type="submit"
        disabled={add.isPending}
        className="mt-3 px-4 py-2 text-sm font-bold text-[var(--on-accent)]"
        style={{ background: "var(--accent)", borderRadius: "var(--radius)" }}
      >
        Tambah proposal (pending)
      </button>
    </form>
  );
}

/* ---------------- Snapshot sections ---------------- */

function EmptySnapshot({ what }: { what: string }) {
  return (
    <div
      className="border border-dashed border-[var(--border)] p-6 text-center"
      style={{ borderRadius: "var(--radius)" }}
    >
      <p className="text-sm text-[var(--dim)]">
        Belum ada data {what}. Tekan Refresh — scan host membaca path
        yang tercentang di SCAN PATHS, dan agent memperbarui CRON /
        HOOKS dari agent tools-nya.
      </p>
    </div>
  );
}

/* Compact table view: tighter cells, single-line, horizontal scroll on overflow. */
const thCompact =
  "font-data whitespace-nowrap px-2 py-1.5 text-left text-[10px] tracking-widest text-[var(--dim)]";
const tdCompact = "whitespace-nowrap px-2 py-1.5 align-middle text-xs";
/* Wrapping variant — dipakai hanya di sel yang memang pendek/terstruktur.
 * Sel teks panjang di tabel memakai tdTrunc + <TruncText>: teks dipotong
 * (line-clamp) sesuai ukuran sel dan isi penuhnya dibuka lewat overlay,
 * supaya baris tidak membengkak. */
const tdCompactWrap = "px-2 py-1.5 align-middle text-xs break-words";
/* Varian align-top untuk baris tabel KANBAN (selaras tdTrunc ITEM/CATATAN). */
const tdCompactWrapTop = "px-2 py-1.5 align-top text-xs break-words";
const tdTrunc = "px-2 py-1.5 align-top text-xs";
const tableScrollCls = "mt-2 overflow-x-auto overscroll-x-contain";
const tableCompactCls = "w-full min-w-[620px] border-collapse";

/** Shared board (card) shell for the board view of snapshot sections. */
const boardGridCls = "mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3";
const boardCardCls =
  "border border-[var(--border)] bg-[var(--surface)] p-3 min-w-0";

function ServiceStatusChip({ status }: { status: string }) {
  const v = status.toLowerCase();
  const color =
    v === "active"
      ? "var(--go)"
      : v === "failed"
        ? "var(--stop)"
        : "var(--dim)";
  return (
    <span
      className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold tracking-wide"
      style={{ borderRadius: 3, borderColor: color, color }}
    >
      {(status || "unknown").toUpperCase()}
    </span>
  );
}

/** ENABLED chip: the is-enabled unit file state (enabled/disabled/static/…). */
function ServiceEnabledChip({ enabled }: { enabled: string }) {
  if (!enabled) return <span className="font-data text-[var(--dim)]">—</span>;
  const on = enabled === "enabled" || enabled === "enabled-runtime";
  const color = on ? "var(--go)" : "var(--dim)";
  return (
    <span
      className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold tracking-wide"
      style={{ borderRadius: 3, borderColor: color, color }}
    >
      {enabled.toUpperCase()}
    </span>
  );
}

type ServiceRow = State["services"][number];
type ServiceVerb = "enable" | "disable" | "start" | "stop";

function ServicesSection({
  state,
  tools,
}: {
  state: State;
  tools: SectionTools;
}) {
  const queryClient = useQueryClient();
  const { q, view } = tools;
  const { sort, toggle: toggleSort } = useSortState();
  const [ctrlMsg, setCtrlMsg] = useState<{ text: string; error: boolean } | null>(null);
  const control = useMutation({
    mutationFn: async (args: { name: string; verb: ServiceVerb }) =>
      await api.controlService(args),
    onSuccess: (res) => {
      setCtrlMsg({
        text: `${res.name}: ${res.verb} berhasil — status ${res.status || "?"}, enabled ${res.enabled || "?"}.`,
        error: false,
      });
      void queryClient.invalidateQueries({ queryKey: ["gov-state"] });
    },
    onError: (e) =>
      setCtrlMsg({
        text: `Gagal: ${e instanceof Error ? e.message : String(e)}`,
        error: true,
      }),
  });
  const filteredSvc = state.services.filter(
    (s) =>
      !q ||
      `${s.name} ${s.description} ${s.execStart} ${s.scope} ${s.status} ${s.user} ${s.enabled}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const rows = sortRows(filteredSvc, sort, {
    name: (s) => s.name,
    scope: (s) => s.scope,
    user: (s) => s.user,
    description: (s) => s.description,
    status: (s) => s.status,
    enabled: (s) => s.enabled,
    exec: (s) => s.execStart,
  });
  const pager = usePagedRows(rows, [q, sort ? `${sort.key}:${sort.dir}` : ""]);
  if (state.services.length === 0) return <EmptySnapshot what="service" />;
  const userCount = state.services.filter((s) => s.scope !== "system").length;
  const systemCount = state.services.length - userCount;
  const activeCount = rows.filter((s) => s.status === "active").length;
  const enabledCount = rows.filter(
    (s) => s.enabled === "enabled" || s.enabled === "enabled-runtime",
  ).length;
  const svcRunControl = (s: ServiceRow) => {
    const vars = control.isPending ? control.variables : undefined;
    const busyHere = vars?.name === s.name;
    const runVerb: ServiceVerb = s.status === "active" ? "stop" : "start";
    const btnCls =
      "border px-2.5 py-1 text-xs font-medium disabled:opacity-40";
    return (
      <button
        type="button"
        disabled={busyHere}
        onClick={() => control.mutate({ name: s.name, verb: runVerb })}
        aria-label={
          runVerb === "start"
            ? `Start service ${s.name}`
            : `Stop service ${s.name}`
        }
        className={btnCls}
        style={{
          borderRadius: "var(--radius)",
          borderColor: runVerb === "start" ? "var(--go)" : "var(--stop)",
          color: runVerb === "start" ? "var(--go)" : "var(--stop)",
        }}
      >
        {busyHere && vars?.verb === runVerb
          ? "…"
          : runVerb === "start"
            ? "Start"
            : "Stop"}
      </button>
    );
  };
  const svcEnabledControl = (s: ServiceRow) => {
    const vars = control.isPending ? control.variables : undefined;
    const busyHere = vars?.name === s.name;
    const togglable =
      s.enabled === "enabled" ||
      s.enabled === "enabled-runtime" ||
      s.enabled === "disabled";
    if (!togglable) {
      return <span className="font-data text-[var(--dim)]">—</span>;
    }
    const toggleVerb: ServiceVerb = s.enabled === "disabled" ? "enable" : "disable";
    const btnCls =
      "border px-2.5 py-1 text-xs font-medium disabled:opacity-40";
    return (
      <button
        type="button"
        disabled={busyHere}
        onClick={() => control.mutate({ name: s.name, verb: toggleVerb })}
        aria-label={
          toggleVerb === "enable"
            ? `Enable service ${s.name}`
            : `Disable service ${s.name}`
        }
        className={btnCls}
        style={{
          borderRadius: "var(--radius)",
          borderColor: "var(--accent)",
          color: "var(--accent-ink)",
        }}
      >
        {busyHere && vars?.verb === toggleVerb
          ? "…"
          : toggleVerb === "enable"
            ? "Enable"
            : "Disable"}
      </button>
    );
  };
  return (
    <div>
      <p className="font-data text-xs text-[var(--dim)]">
        {rows.length} unit · {userCount} user · {systemCount} system · {activeCount} active
        · {enabledCount} enabled
      </p>
      {ctrlMsg && (
        <p
          role="status"
          className="mt-2 border px-3 py-2 text-xs"
          style={{
            borderRadius: "var(--radius)",
            borderColor: ctrlMsg.error ? "var(--stop)" : "var(--go)",
            color: ctrlMsg.error ? "var(--stop)" : "var(--text)",
          }}
        >
          {ctrlMsg.text}
        </p>
      )}
      {view === "table" ? (
        <div className={tableScrollCls}>
          <table className={tableCompactCls}>
            <thead>
              <tr className="border-b-2 border-[var(--border)]">
                <SortTh label="UNIT" sortKey="name" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="SCOPE" sortKey="scope" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="USER" sortKey="user" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="STATUS" sortKey="status" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="ENABLED" sortKey="enabled" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="DESC" sortKey="description" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="EXEC" sortKey="exec" sort={sort} onToggle={toggleSort} className={thCompact} />
                <th className={thCompact}>
                  <span className="font-data text-[10px] font-semibold tracking-widest text-[var(--dim)]">
                    START/STOP
                  </span>
                </th>
                <th className={thCompact}>
                  <span className="font-data text-[10px] font-semibold tracking-widest text-[var(--dim)]">
                    ENABLED/DISABLED
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pager.paged.map((s) => (
                <tr key={s.id} className="border-b border-[var(--border)]">
                  <td className={`${tdCompact} font-data font-semibold`}>{s.name}</td>
                  <td className={`${tdCompact} font-data text-[var(--dim)]`}>
                    {s.scope === "system" ? "System" : "User"}
                  </td>
                  <td className={`${tdCompact} font-data`}>{s.user || "root"}</td>
                  <td className={tdCompact}>
                    <ServiceStatusChip status={s.status} />
                  </td>
                  <td className={tdCompact}>
                    <ServiceEnabledChip enabled={s.enabled} />
                  </td>
                  <td className={`${tdTrunc} min-w-56 max-w-96`}>
                    <TruncText text={s.description} label={`Deskripsi ${s.name}`} lines={2} />
                  </td>
                  <td className={`${tdTrunc} max-w-xs text-[var(--dim)]`}>
                    <TruncText text={s.execStart} label={`Exec ${s.name}`} lines={1} mono />
                  </td>
                  <td className={tdCompact}>{svcRunControl(s)}</td>
                  <td className={tdCompact}>{svcEnabledControl(s)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className={boardGridCls}>
          {pager.paged.map((s) => (
            <div key={s.id} className={boardCardCls} style={{ borderRadius: "var(--radius)" }}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-data font-bold">{s.name}</span>
                <ServiceStatusChip status={s.status} />
                <ServiceEnabledChip enabled={s.enabled} />
                <span className="font-data text-[10px] tracking-widest text-[var(--dim)]">
                  {s.scope === "system" ? "SYSTEM" : "USER"}
                </span>
                <span className="font-data text-[10px] tracking-widest text-[var(--dim)]">
                  USER: {s.user || "root"}
                </span>
              </div>
              <p className="mt-1.5 text-sm">{s.description || "—"}</p>
              {s.execStart && (
                <p className="font-data mt-2 break-all text-[11px] text-[var(--dim)]">{s.execStart}</p>
              )}
              <div className="mt-2.5 flex flex-wrap gap-3">
                <div className="flex flex-col gap-1">
                  <span className="font-data text-[9px] font-semibold tracking-widest text-[var(--dim)]">
                    START/STOP
                  </span>
                  <div>{svcRunControl(s)}</div>
                </div>
                <div className="flex flex-col gap-1 border-l border-[var(--border)] pl-3">
                  <span className="font-data text-[9px] font-semibold tracking-widest text-[var(--dim)]">
                    ENABLED/DISABLED
                  </span>
                  <div>{svcEnabledControl(s)}</div>
                </div>
              </div>
            </div>
          ))}
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)] sm:col-span-2 xl:col-span-3">
              Tidak ada unit yang cocok.
            </p>
          )}
        </div>
      )}
      <Pager
        total={pager.total}
        page={pager.page}
        totalPages={pager.totalPages}
        rangeStart={pager.rangeStart}
        rangeEnd={pager.rangeEnd}
        hasPrev={pager.hasPrev}
        hasNext={pager.hasNext}
        onPrev={pager.goPrev}
        onNext={pager.goNext}
        onGoToPage={pager.goToPage}
      />
    </div>
  );
}

function HookStatusChip({ enabled }: { enabled: boolean }) {
  return (
    <span
      className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold"
      style={{
        borderRadius: 3,
        borderColor: enabled ? "var(--go)" : "var(--border)",
        color: enabled ? "var(--go)" : "var(--dim)",
      }}
    >
      {enabled ? "ENABLED" : "DISABLED"}
    </span>
  );
}

/* ---- CRON / HOOKS: detail lengkap agent tools. ACTION hanya di HOOKS
 * (Enable/Disable): tombol membangunkan agent (setAgentEnabled), agent
 * menjalankan tool-nya, membaca ulang baris, dan menyimpan hasil nyata
 * — panel tidak menebak keadaan baru. CRON tanpa action: mutasi cron
 * dari task Space tidak support (runtime menolak, tidak ada durable
 * presentation chat owner; terbukti 2026-12-14), jadi CRON hanya
 * ditampilkan dan alasannya dinyatakan di menunya. ---- */

function fmtEpochMs(ms: number | null): string {
  if (ms == null) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("id-ID", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}
const fmtEpochSec = (sec: number | null) =>
  sec == null ? "—" : fmtEpochMs(sec * 1000);

/** Baris kecil redup di bawah nilai utama sel tabel. */
function CellSub({ children }: { children: ReactNode }) {
  return <div className="font-data text-[10px] text-[var(--dim)]">{children}</div>;
}

function RunStatusText({ status }: { status: string }) {
  if (!status) return <span className="font-data text-[var(--dim)]">—</span>;
  const color =
    status === "succeeded" || status === "silent"
      ? "var(--go)"
      : status === "failed" || status === "error" || status === "timeout"
        ? "var(--stop)"
        : "var(--accent-ink)";
  return (
    <span className="font-data text-[11px] font-bold" style={{ color }}>
      {status.toUpperCase()}
    </span>
  );
}

/** Banner hasil/pending aksi enable-disable terakhir untuk menu ini. */
function AgentActionBanner({
  state,
  kind,
  localError,
}: {
  state: State;
  kind: "hook";
  localError: string;
}) {
  const a = state.agentAction?.kind === kind ? state.agentAction : null;
  return (
    <>
      {a && (
        <p
          role="status"
          className="mt-2 border px-3 py-2 text-xs"
          style={{
            borderRadius: "var(--radius)",
            borderColor:
              a.status === "failed"
                ? "var(--stop)"
                : a.status === "pending"
                  ? "var(--accent)"
                  : "var(--go)",
            color: a.status === "failed" ? "var(--stop)" : "var(--text)",
          }}
        >
          {a.status === "pending" ? "⏳ " : ""}
          {a.message}
          {a.status === "pending" && (
            <span className="font-data" style={{ color: "var(--dim)" }}>
              {" "}
              [task {a.taskId ?? "—"}
              {a.taskStatus ? ` · ${a.taskStatus}` : " · diterima runtime"}]
            </span>
          )}
        </p>
      )}
      {localError && (
        <p
          role="alert"
          className="mt-2 border px-3 py-2 text-xs"
          style={{
            borderRadius: "var(--radius)",
            borderColor: "var(--stop)",
            color: "var(--stop)",
          }}
        >
          {localError}
        </p>
      )}
    </>
  );
}

function useAgentToggle(state: State) {
  const queryClient = useQueryClient();
  const [localError, setLocalError] = useState("");
  const toggle = useMutation({
    mutationFn: async (args: {
      kind: "hook";
      targetId: string;
      enabled: boolean;
    }) => await api.setAgentEnabled(args),
    onSuccess: (res) => {
      setLocalError(res.started ? "" : res.message);
      void queryClient.invalidateQueries({ queryKey: ["gov-state"] });
    },
    onError: (e) =>
      setLocalError(`Gagal: ${e instanceof Error ? e.message : String(e)}`),
  });
  const pending =
    state.agentAction?.status === "pending" ? state.agentAction : null;
  const button = (opts: {
    kind: "hook";
    targetId: string;
    enabled: boolean;
  }) => {
    const verb = opts.enabled ? "Disable" : "Enable";
    const busyHere =
      (toggle.isPending && toggle.variables?.targetId === opts.targetId) ||
      (pending?.kind === opts.kind && pending.targetId === opts.targetId);
    return (
      <button
        type="button"
        disabled={busyHere || pending !== null || toggle.isPending}
        onClick={() =>
          toggle.mutate({
            kind: opts.kind,
            targetId: opts.targetId,
            enabled: !opts.enabled,
          })
        }
        aria-label={`${verb} ${opts.kind} ${opts.targetId}`}
        title={`${verb} lewat agent tools`}
        className="border px-2.5 py-1 text-xs font-medium disabled:opacity-40"
        style={{
          borderRadius: "var(--radius)",
          borderColor: opts.enabled ? "var(--stop)" : "var(--go)",
          color: opts.enabled ? "var(--stop)" : "var(--go)",
        }}
      >
        {busyHere ? "…" : verb}
      </button>
    );
  };
  return { button, localError };
}

function HooksSection({
  state,
  tools,
}: {
  state: State;
  tools: SectionTools;
}) {
  const { q, view } = tools;
  const { sort, toggle: toggleSort } = useSortState();
  const { button: toggleButton, localError } = useAgentToggle(state);
  const filteredHooks = state.hooks.filter(
    (h) =>
      !q ||
      `${h.hookId} ${h.scriptPath} ${h.delivery} ${h.lastOutcome} ${h.lastReason} ${h.logPath} ${h.statePath}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const rows = sortRows(filteredHooks, sort, {
    hook: (h) => h.hookId,
    status: (h) => (h.enabled ? 1 : 0),
    poll: (h) => h.pollIntervalSecs,
    delivery: (h) => h.delivery,
    last: (h) => h.lastRunAtMs,
    updated: (h) => h.updatedAtMs,
    script: (h) => h.scriptPath,
  });
  const pager = usePagedRows(rows, [q, sort ? `${sort.key}:${sort.dir}` : ""]);
  if (state.hooks.length === 0) return <EmptySnapshot what="hooks" />;
  const enabledCount = state.hooks.filter((h) => h.enabled).length;
  return (
    <div>
      <p className="font-data text-xs text-[var(--dim)]">
        {rows.length} hook · {enabledCount} enabled ·{" "}
        {state.hooks.length - enabledCount} disabled · agent terakhir:{" "}
        {fmtRefresh(state.agentRefreshedAt)}
      </p>
      <AgentActionBanner state={state} kind="hook" localError={localError} />
      {view === "table" ? (
        <div className={tableScrollCls}>
          <table className="w-full min-w-[1080px] border-collapse">
            <thead>
              <tr className="border-b-2 border-[var(--border)]">
                <SortTh label="HOOK" sortKey="hook" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="STATUS" sortKey="status" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="POLL / TIMEOUT" sortKey="poll" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="DELIVERY" sortKey="delivery" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="POLL TERAKHIR" sortKey="last" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="DIBUAT / DIUBAH" sortKey="updated" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="SCRIPT" sortKey="script" sort={sort} onToggle={toggleSort} className={thCompact} />
                <th className={thCompact}>LOG / STATE</th>
                <th className={thCompact}>ACTION</th>
              </tr>
            </thead>
            <tbody>
              {pager.paged.map((h) => (
                <tr key={h.id} className="border-b border-[var(--border)]">
                  <td className={`${tdCompact} font-data font-semibold`}>{h.hookId}</td>
                  <td className={tdCompact}>
                    <HookStatusChip enabled={h.enabled} />
                  </td>
                  <td className={`${tdCompact} font-data`}>
                    {h.pollIntervalSecs != null ? `${h.pollIntervalSecs}s` : "—"}
                    <CellSub>
                      timeout {h.scriptTimeoutSecs != null ? `${h.scriptTimeoutSecs}s` : "—"}
                    </CellSub>
                  </td>
                  <td className={`${tdCompact} font-data`}>{h.delivery || "—"}</td>
                  <td className={`${tdTrunc} min-w-44 max-w-64`}>
                    <RunStatusText status={h.lastOutcome} />{" "}
                    <span className="font-data text-[11px]">{fmtEpochMs(h.lastRunAtMs)}</span>
                    <CellSub>
                      {h.lastDurationMs != null ? `${h.lastDurationMs} ms` : "durasi —"}
                    </CellSub>
                    {h.lastReason && (
                      <TruncText text={h.lastReason} label={`Alasan poll terakhir ${h.hookId}`} lines={1} />
                    )}
                  </td>
                  <td className={`${tdCompact} font-data`}>
                    {fmtEpochMs(h.createdAtMs)}
                    <CellSub>diubah {fmtEpochMs(h.updatedAtMs)}</CellSub>
                  </td>
                  <td className={`${tdTrunc} max-w-56 text-[var(--dim)]`}>
                    <TruncText text={h.scriptPath} label={`Script ${h.hookId}`} lines={1} mono />
                  </td>
                  <td className={`${tdTrunc} max-w-56 text-[var(--dim)]`}>
                    <TruncText text={h.logPath} label={`Log ${h.hookId}`} lines={1} mono />
                    <TruncText text={h.statePath} label={`State ${h.hookId}`} lines={1} mono />
                  </td>
                  <td className={tdCompact}>
                    {toggleButton({ kind: "hook", targetId: h.hookId, enabled: h.enabled })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)]">Tidak ada hook yang cocok.</p>
          )}
        </div>
      ) : (
        <div className={boardGridCls}>
          {pager.paged.map((h) => (
            <div key={h.id} className={boardCardCls} style={{ borderRadius: "var(--radius)" }}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-data font-bold">{h.hookId}</span>
                <HookStatusChip enabled={h.enabled} />
                <span className="ml-auto">
                  {toggleButton({ kind: "hook", targetId: h.hookId, enabled: h.enabled })}
                </span>
              </div>
              <div className="font-data mt-2 grid grid-cols-1 gap-y-1 text-[11px] text-[var(--dim)]">
                <span>poll: {h.pollIntervalSecs != null ? `${h.pollIntervalSecs}s` : "—"} · timeout: {h.scriptTimeoutSecs != null ? `${h.scriptTimeoutSecs}s` : "—"} · delivery: {h.delivery || "—"}</span>
                <span>terakhir: {h.lastOutcome || "—"} {fmtEpochMs(h.lastRunAtMs)}{h.lastDurationMs != null ? ` · ${h.lastDurationMs} ms` : ""}{h.lastReason ? ` · ${h.lastReason}` : ""}</span>
                <span>dibuat: {fmtEpochMs(h.createdAtMs)} · diubah: {fmtEpochMs(h.updatedAtMs)}</span>
                <span className="break-all">script: {h.scriptPath || "—"}</span>
                <span className="break-all">log: {h.logPath || "—"}</span>
                <span className="break-all">state: {h.statePath || "—"}</span>
              </div>
            </div>
          ))}
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)] sm:col-span-2 xl:col-span-3">
              Tidak ada hook yang cocok.
            </p>
          )}
        </div>
      )}
      <Pager
        total={pager.total}
        page={pager.page}
        totalPages={pager.totalPages}
        rangeStart={pager.rangeStart}
        rangeEnd={pager.rangeEnd}
        hasPrev={pager.hasPrev}
        hasNext={pager.hasNext}
        onPrev={pager.goPrev}
        onNext={pager.goNext}
        onGoToPage={pager.goToPage}
      />
    </div>
  );
}

function CronSection({
  state,
  tools,
}: {
  state: State;
  tools: SectionTools;
}) {
  const { q, view } = tools;
  const { sort, toggle: toggleSort } = useSortState();
  const filteredCrons = state.crons.filter(
    (c) =>
      !q ||
      `${c.cronId} ${c.title} ${c.schedule} ${c.owner} ${c.executionKind} ${c.mode} ${c.timezone} ${c.lastStatus} ${c.definitionPath} ${c.isSystem ? "system" : ""} ${c.isHeartbeat ? "heartbeat" : ""}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const rows = sortRows(filteredCrons, sort, {
    cron: (c) => c.cronId,
    title: (c) => c.title,
    schedule: (c) => c.schedule,
    status: (c) => (c.enabled ? 1 : 0),
    owner: (c) => c.owner,
    execution: (c) => c.executionKind,
    last: (c) => c.lastRunAtUtc,
    next: (c) => c.nextRunAtUtc,
    failures: (c) => c.consecutiveFailures,
  });
  const pager = usePagedRows(rows, [q, sort ? `${sort.key}:${sort.dir}` : ""]);
  if (state.crons.length === 0) return <EmptySnapshot what="cron" />;
  const enabledCount = state.crons.filter((c) => c.enabled).length;
  const systemCount = state.crons.filter((c) => c.isSystem).length;
  return (
    <div>
      <p className="font-data text-xs text-[var(--dim)]">
        {rows.length} dari {state.crons.length} cron · {enabledCount} enabled ·{" "}
        {state.crons.length - enabledCount} disabled · {systemCount} system
        · agent terakhir:{" "}
        {fmtRefresh(state.agentRefreshedAt)}
      </p>
      <p className="mt-1 text-xs text-[var(--dim)]">
        Tanpa ACTION: enable / disable cron tidak support dari panel —
        runtime menolak mutasi cron dari task Space (tidak ada durable
        presentation chat owner). Toggle cron dari chat utama; yang
        bisa di-toggle di panel hanya HOOKS.
      </p>
      {view === "table" ? (
        <div className={tableScrollCls}>
          <table className="w-full min-w-[1260px] border-collapse">
            <thead>
              <tr className="border-b-2 border-[var(--border)]">
                <SortTh label="ID" sortKey="cron" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="TITLE" sortKey="title" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="JADWAL" sortKey="schedule" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="STATUS" sortKey="status" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="OWNER" sortKey="owner" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="EKSEKUSI" sortKey="execution" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="RUN TERAKHIR" sortKey="last" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="RUN BERIKUTNYA" sortKey="next" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="ANTRE / JALAN / GAGAL" sortKey="failures" sort={sort} onToggle={toggleSort} className={thCompact} />
                <th className={thCompact}>ERROR / BLOCKED</th>
                <th className={thCompact}>PATH DEFINISI</th>
              </tr>
            </thead>
            <tbody>
              {pager.paged.map((c) => (
                <tr key={c.id} className="border-b border-[var(--border)]">
                  <td className={`${tdCompact} font-data font-semibold`}>
                    {c.cronId}
                    {(c.isSystem || c.isHeartbeat || c.safetyStopped) && (
                      <CellSub>
                        {[
                          c.isSystem ? "SYSTEM" : "",
                          c.isHeartbeat ? "HEARTBEAT" : "",
                          c.safetyStopped ? "SAFETY-STOPPED" : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </CellSub>
                    )}
                  </td>
                  <td className={`${tdTrunc} min-w-36 max-w-60 text-[var(--dim)]`}>
                    <TruncText text={c.title} label={`Title cron ${c.cronId}`} lines={2} />
                  </td>
                  <td className={`${tdTrunc} min-w-40 max-w-56 font-data`}>
                    <TruncText text={c.schedule} label={`Jadwal cron ${c.cronId}`} lines={1} mono />
                    <CellSub>
                      {c.scheduleKind || "—"} · {c.timezone || "timezone —"}
                    </CellSub>
                  </td>
                  <td className={tdCompact}>
                    <HookStatusChip enabled={c.enabled} />
                  </td>
                  <td className={`${tdTrunc} max-w-48 font-data text-[var(--dim)]`}>
                    <TruncText text={c.owner} label={`Owner cron ${c.cronId}`} lines={1} mono />
                  </td>
                  <td className={`${tdCompact} font-data`}>
                    {c.executionKind || "—"}
                    <CellSub>
                      mode {c.mode || "—"} · timeout{" "}
                      {c.timeoutSecs != null ? `${c.timeoutSecs}s` : "—"}
                    </CellSub>
                    <CellSub>
                      retry {c.retryMax ?? "—"}
                      {c.retryOnFailure === null
                        ? ""
                        : c.retryOnFailure
                          ? " · on-failure"
                          : " · no-retry"}
                    </CellSub>
                  </td>
                  <td className={`${tdCompact} font-data`}>
                    <RunStatusText status={c.lastStatus} /> {fmtEpochSec(c.lastRunAtUtc)}
                    <CellSub>sukses {fmtEpochSec(c.lastSuccessAtUtc)}</CellSub>
                  </td>
                  <td className={`${tdCompact} font-data`}>{fmtEpochSec(c.nextRunAtUtc)}</td>
                  <td className={`${tdCompact} font-data`}>
                    {c.queuedRuns ?? "—"} / {c.runningRuns ?? "—"} /{" "}
                    <span
                      style={{
                        color:
                          (c.consecutiveFailures ?? 0) > 0 ? "var(--stop)" : undefined,
                      }}
                    >
                      {c.consecutiveFailures ?? "—"}
                    </span>
                  </td>
                  <td className={`${tdTrunc} max-w-56 text-[var(--dim)]`}>
                    <TruncText
                      text={c.lastError || c.blocked}
                      label={`Error cron ${c.cronId}`}
                      lines={2}
                    />
                  </td>
                  <td className={`${tdTrunc} max-w-56 text-[var(--dim)]`}>
                    <TruncText text={c.definitionPath} label={`Path definisi ${c.cronId}`} lines={1} mono />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)]">Tidak ada cron yang cocok.</p>
          )}
        </div>
      ) : (
        <div className={boardGridCls}>
          {pager.paged.map((c) => (
            <div key={c.id} className={boardCardCls} style={{ borderRadius: "var(--radius)" }}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-data font-bold">{c.cronId}</span>
                <HookStatusChip enabled={c.enabled} />
              </div>
              {c.title && <p className="mt-1 text-sm text-[var(--dim)]">{c.title}</p>}
              <div className="font-data mt-2 grid grid-cols-1 gap-y-1 text-[11px] text-[var(--dim)]">
                <span>jadwal: {c.schedule || "—"} · {c.timezone || "—"}</span>
                <span>owner: {c.owner || "—"}{c.isSystem ? " · SYSTEM" : ""}{c.isHeartbeat ? " · HEARTBEAT" : ""}{c.safetyStopped ? " · SAFETY-STOPPED" : ""}</span>
                <span>eksekusi: {c.executionKind || "—"} · mode {c.mode || "—"} · timeout {c.timeoutSecs != null ? `${c.timeoutSecs}s` : "—"} · retry {c.retryMax ?? "—"}</span>
                <span>terakhir: {c.lastStatus || "—"} {fmtEpochSec(c.lastRunAtUtc)} · sukses {fmtEpochSec(c.lastSuccessAtUtc)}</span>
                <span>berikutnya: {fmtEpochSec(c.nextRunAtUtc)} · antre {c.queuedRuns ?? "—"} · jalan {c.runningRuns ?? "—"} · gagal beruntun {c.consecutiveFailures ?? "—"}</span>
                {(c.lastError || c.blocked) && <span>error: {c.lastError || c.blocked}</span>}
                <span className="break-all">path: {c.definitionPath || "—"}</span>
              </div>
            </div>
          ))}
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)] sm:col-span-2 xl:col-span-3">
              Tidak ada cron yang cocok.
            </p>
          )}
        </div>
      )}
      <Pager
        total={pager.total}
        page={pager.page}
        totalPages={pager.totalPages}
        rangeStart={pager.rangeStart}
        rangeEnd={pager.rangeEnd}
        hasPrev={pager.hasPrev}
        hasNext={pager.hasNext}
        onPrev={pager.goPrev}
        onNext={pager.goNext}
        onGoToPage={pager.goToPage}
      />
    </div>
  );
}

function PortsSection({
  state,
  tools,
}: {
  state: State;
  tools: SectionTools;
}) {
  const { q, view } = tools;
  const { sort, toggle: toggleSort } = useSortState();
  const filteredPorts = state.ports.filter(
    (p) =>
      !q ||
      `${p.service} ${p.port} ${p.bind} ${p.status} ${p.pid} ${p.protocol}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const rows = sortRows(filteredPorts, sort, {
    port: (p) => {
      const n = Number.parseInt(p.port, 10);
      return Number.isNaN(n) ? null : n;
    },
    bind: (p) => p.bind,
    service: (p) => p.service,
    status: (p) => p.status,
    pid: (p) => {
      const n = Number.parseInt(p.pid, 10);
      return Number.isNaN(n) ? null : n;
    },
    protocol: (p) => p.protocol,
  });
  const pager = usePagedRows(rows, [q, sort ? `${sort.key}:${sort.dir}` : ""]);
  if (state.ports.length === 0) return <EmptySnapshot what="port" />;
  const listenCount = rows.filter((p) => p.status === "LISTEN").length;
  return (
    <div>
      <p className="font-data text-xs text-[var(--dim)]">
        {rows.length} socket · {listenCount} LISTEN
      </p>
      {view === "table" ? (
        <div className={tableScrollCls}>
          <table className={tableCompactCls}>
            <thead>
              <tr className="border-b-2 border-[var(--border)]">
                <SortTh label="PORT" sortKey="port" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="BIND" sortKey="bind" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="SERVICE" sortKey="service" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="STATUS" sortKey="status" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="PID" sortKey="pid" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="PROTOCOL" sortKey="protocol" sort={sort} onToggle={toggleSort} className={thCompact} />
              </tr>
            </thead>
            <tbody>
              {pager.paged.map((p) => (
                <tr key={p.id} className="border-b border-[var(--border)]">
                  <td className={`${tdCompact} font-data text-sm font-bold`}>{p.port || "—"}</td>
                  <td className={`${tdCompact} font-data`}>{p.bind || "—"}</td>
                  <td className={`${tdCompact} font-data font-semibold`}>{p.service || "—"}</td>
                  <td className={tdCompact}>
                    {p.status === "LISTEN" ? (
                      <span
                        className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold"
                        style={{ borderRadius: 3, borderColor: "var(--go)", color: "var(--go)" }}
                      >
                        LISTEN
                      </span>
                    ) : null}
                  </td>
                  <td className={`${tdCompact} font-data`}>{p.pid || "—"}</td>
                  <td className={`${tdCompact} font-data`}>{p.protocol || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className={boardGridCls}>
          {pager.paged.map((p) => (
            <div key={p.id} className={boardCardCls} style={{ borderRadius: "var(--radius)" }}>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="font-data text-xl font-bold">{p.port || "—"}</span>
                <span className="font-data text-xs text-[var(--dim)]">{p.bind || "—"}</span>
                {p.status === "LISTEN" && (
                  <span
                    className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold"
                    style={{ borderRadius: 3, borderColor: "var(--go)", color: "var(--go)" }}
                  >
                    LISTEN
                  </span>
                )}
              </div>
              <div className="font-data mt-1 font-semibold">{p.service || "—"}</div>
              <p className="font-data mt-1 text-[11px] text-[var(--dim)]">
                {p.protocol || "—"}
                {p.pid ? ` · pid ${p.pid}` : ""}
              </p>
            </div>
          ))}
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)] sm:col-span-2 xl:col-span-3">
              Tidak ada port yang cocok.
            </p>
          )}
        </div>
      )}
      <Pager
        total={pager.total}
        page={pager.page}
        totalPages={pager.totalPages}
        rangeStart={pager.rangeStart}
        rangeEnd={pager.rangeEnd}
        hasPrev={pager.hasPrev}
        hasNext={pager.hasNext}
        onPrev={pager.goPrev}
        onNext={pager.goNext}
        onGoToPage={pager.goToPage}
      />
    </div>
  );
}

function SkillsSection({
  state,
  tools,
}: {
  state: State;
  tools: SectionTools;
}) {
  const { q, view } = tools;
  const [tag, setTag] = useState<string | null>(null);
  const { sort, toggle: toggleSort } = useSortState();
  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of state.skills)
      for (const t of s.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [state.skills]);
  const filteredSkills = state.skills.filter((s) => {
    if (tag && !s.tags.includes(tag)) return false;
    if (
      q &&
      !`${s.slug} ${s.name} ${s.description} ${s.tags.join(" ")} ${s.origin}`
        .toLowerCase()
        .includes(q.toLowerCase())
    )
      return false;
    return true;
  });
  const rows = sortRows(filteredSkills, sort, {
    slug: (s) => s.slug,
    version: (s) => s.version,
    origin: (s) => s.origin,
    tags: (s) => s.tags.join(", "),
    description: (s) => s.description,
  });
  const pager = usePagedRows(rows, [
    q,
    tag ?? "",
    sort ? `${sort.key}:${sort.dir}` : "",
  ]);
  if (state.skills.length === 0) return <EmptySnapshot what="skills" />;
  const platformCount = state.skills.filter((s) => s.origin === "platform").length;
  const userCount = state.skills.filter((s) => s.origin === "user").length;
  const projectCount = state.skills.filter((s) => s.origin === "project").length;
  /** Asal dari baris checklist SCAN PATHS (default user ~/skills, project ~/workspace/custom-skills, platform /opt/muse/skills). */
  const originBadge = (s: State["skills"][number]) =>
    s.origin === "platform" ? (
      <span
        className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold"
        style={{ borderRadius: 3, borderColor: "var(--info)", color: "var(--info)" }}
        title="Skill platform — path platform di SCAN PATHS"
      >
        PLATFORM
      </span>
    ) : s.origin === "project" ? (
      <span
        className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold"
        style={{ borderRadius: 3, borderColor: "var(--go)", color: "var(--go)" }}
        title="Skill project — path project di SCAN PATHS"
      >
        PROJECT
      </span>
    ) : (
      <span
        className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold"
        style={{ borderRadius: 3, borderColor: "var(--accent)", color: "var(--accent-ink)" }}
        title="Skill user — path user di SCAN PATHS"
      >
        USER
      </span>
    );
  return (
    <div>
      <p className="font-data text-xs text-[var(--dim)]">
        {rows.length} dari {state.skills.length} skill terindeks · {platformCount} platform
        {" "}· {userCount} user · {projectCount} project
        {tag && (
          <>
            {" "}· tag: <span className="text-[var(--accent-ink)]">{tag}</span>{" "}
            <button
              type="button"
              className="min-h-0 underline"
              onClick={() => setTag(null)}
            >
              reset
            </button>
          </>
        )}
      </p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {allTags.slice(0, 24).map(([t, n]) => (
          <button
            key={t}
            type="button"
            aria-label={`Filter tag ${t}`}
            onClick={() => setTag(tag === t ? null : t)}
            className="font-data border px-2 py-1 text-[11px]"
            style={{
              borderRadius: 999,
              borderColor: tag === t ? "var(--accent)" : "var(--border)",
              color: tag === t ? "var(--accent-ink)" : "var(--dim)",
              background: tag === t ? "var(--surface2)" : undefined,
            }}
          >
            {t} · {n}
          </button>
        ))}
      </div>
      {view === "table" ? (
        <div className={tableScrollCls}>
          <table className={tableCompactCls}>
            <thead>
              <tr className="border-b-2 border-[var(--border)]">
                <SortTh label="SLUG" sortKey="slug" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="VERSI" sortKey="version" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="ASAL" sortKey="origin" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="TAGS" sortKey="tags" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="DESC" sortKey="description" sort={sort} onToggle={toggleSort} className={thCompact} />
              </tr>
            </thead>
            <tbody>
              {pager.paged.map((s) => (
                <tr key={s.id} className="border-b border-[var(--border)]">
                  <td className={`${tdCompact} font-data font-semibold`}>{s.slug}</td>
                  <td className={`${tdCompact} font-data text-[var(--dim)]`}>
                    {s.version ? `v${s.version}` : "—"}
                  </td>
                  <td className={tdCompact}>{originBadge(s)}</td>
                  <td className={`${tdTrunc} max-w-56 text-[var(--dim)]`}>
                    <TruncText text={s.tags.join(", ")} label={`Tags ${s.slug}`} lines={1} mono />
                  </td>
                  <td className={`${tdTrunc} min-w-64 max-w-96 text-[var(--dim)]`}>
                    <TruncText text={s.description} label={`Deskripsi ${s.slug}`} lines={2} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)]">Tidak ada skill yang cocok.</p>
          )}
        </div>
      ) : (
        <div className="mt-4 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {pager.paged.map((s) => (
            <div
              key={s.id}
              className="min-w-0 border border-[var(--border)] bg-[var(--surface)] p-3"
              style={{ borderRadius: "var(--radius)" }}
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-data font-bold">{s.slug}</span>
                {originBadge(s)}
                {s.version && (
                  <span className="font-data text-[11px] text-[var(--dim)]">v{s.version}</span>
                )}
                {s.source && (
                  <span className="font-data text-[11px] text-[var(--dim)]">src: {s.source}</span>
                )}
              </div>
              {s.description && (
                <p className="mt-1 text-sm text-[var(--dim)]">{s.description}</p>
              )}
              {s.tags.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {s.tags.map((t) => (
                    <button
                      key={t}
                      type="button"
                      aria-label={`Filter tag ${t}`}
                      onClick={() => setTag(t)}
                      className="font-data border border-[var(--border)] px-1.5 py-0.5 text-[10px] text-[var(--dim)]"
                      style={{ borderRadius: 3 }}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)] sm:col-span-2 xl:col-span-3">
              Tidak ada skill yang cocok.
            </p>
          )}
        </div>
      )}
      <Pager
        total={pager.total}
        page={pager.page}
        totalPages={pager.totalPages}
        rangeStart={pager.rangeStart}
        rangeEnd={pager.rangeEnd}
        hasPrev={pager.hasPrev}
        hasNext={pager.hasNext}
        onPrev={pager.goPrev}
        onNext={pager.goNext}
        onGoToPage={pager.goToPage}
      />
    </div>
  );
}

function McpSection({
  state,
  tools,
}: {
  state: State;
  tools: SectionTools;
}) {
  const { q, view } = tools;
  const { sort, toggle: toggleSort } = useSortState();
  const filteredMcp = state.mcpServers.filter(
    (m) =>
      !q ||
      `${m.name} ${m.description} ${m.detail} ${m.origin}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const rows = sortRows(filteredMcp, sort, {
    name: (m) => m.name,
    origin: (m) => m.origin,
    detail: (m) => m.detail,
    description: (m) => m.description,
  });
  const pager = usePagedRows(rows, [q, sort ? `${sort.key}:${sort.dir}` : ""]);
  if (state.mcpServers.length === 0 && state.systemConnectorCount == null)
    return <EmptySnapshot what="MCP" />;
  const platformCount = state.mcpServers.filter((m) => m.origin === "platform").length;
  /** PLATFORM = connector di /opt/hatch/connectors; USER = buatan sendiri di ~/workspace/custom-connectors. Badge sama persis dengan SKILLS; badge lama "custom" diganti "user". */
  const originBadge = (m: State["mcpServers"][number]) =>
    m.origin === "platform" ? (
      <span
        className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold"
        style={{ borderRadius: 3, borderColor: "var(--info)", color: "var(--info)" }}
        title="Connector platform — /opt/hatch/connectors"
      >
        PLATFORM
      </span>
    ) : (
      <span
        className="font-data inline-block border px-1.5 py-0.5 text-[10px] font-bold"
        style={{ borderRadius: 3, borderColor: "var(--accent)", color: "var(--accent-ink)" }}
        title="Connector user — ~/workspace/custom-connectors"
      >
        USER
      </span>
    );
  return (
    <div>
      <p className="font-data text-xs text-[var(--dim)]">
        {rows.length} dari {state.mcpServers.length} connector terindeks · {platformCount} platform
        {" "}· {state.mcpServers.length - platformCount} user
        {platformCount === 0 && state.systemConnectorCount != null && (
          <> · + {state.systemConnectorCount} connector platform di /opt/hatch/connectors/ (belum terindeks per nama — jalankan Refresh)</>
        )}
      </p>
      {view === "table" ? (
        <div className={tableScrollCls}>
          <table className={tableCompactCls}>
            <thead>
              <tr className="border-b-2 border-[var(--border)]">
                <SortTh label="NAMA" sortKey="name" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="ASAL" sortKey="origin" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="DETAIL" sortKey="detail" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="DESC" sortKey="description" sort={sort} onToggle={toggleSort} className={thCompact} />
              </tr>
            </thead>
            <tbody>
              {pager.paged.map((m) => (
                <tr key={m.id} className="border-b border-[var(--border)]">
                  <td className={`${tdCompact} font-data font-semibold`}>{m.name}</td>
                  <td className={tdCompact}>{originBadge(m)}</td>
                  <td className={`${tdTrunc} max-w-56 text-[var(--dim)]`}>
                    <TruncText text={m.detail} label={`Detail ${m.name}`} lines={1} mono />
                  </td>
                  <td className={`${tdTrunc} min-w-64 max-w-96 text-[var(--dim)]`}>
                    <TruncText text={m.description} label={`Deskripsi ${m.name}`} lines={2} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)]">Tidak ada connector yang cocok.</p>
          )}
        </div>
      ) : (
        <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {pager.paged.map((m) => (
            <div
              key={m.id}
              className="min-w-0 border border-[var(--border)] bg-[var(--surface)] p-3"
              style={{ borderRadius: "var(--radius)" }}
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-data font-bold">{m.name}</span>
                {originBadge(m)}
                {m.detail && (
                  <span className="font-data text-[11px] text-[var(--dim)]">{m.detail}</span>
                )}
              </div>
              {m.description && (
                <p className="mt-1 text-sm text-[var(--dim)]">{m.description}</p>
              )}
            </div>
          ))}
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)] sm:col-span-2 xl:col-span-3">
              Tidak ada connector yang cocok.
            </p>
          )}
        </div>
      )}
      <Pager
        total={pager.total}
        page={pager.page}
        totalPages={pager.totalPages}
        rangeStart={pager.rangeStart}
        rangeEnd={pager.rangeEnd}
        hasPrev={pager.hasPrev}
        hasNext={pager.hasNext}
        onPrev={pager.goPrev}
        onNext={pager.goNext}
        onGoToPage={pager.goToPage}
      />
    </div>
  );
}

/* ---------------- TRASH (trash VM, dibaca live dari disk) ---------------- */

type TrashRow = State["trash"][number];
type TrashStatusFilter = "all" | "active" | "restored" | "expired";

function trashItemName(t: TrashRow): string {
  const parts = t.originalPath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? t.originalPath ?? t.trashId;
}

function trashStatusChip(status: string) {
  const map: Record<string, { label: string; cls: string }> = {
    active: { label: "ACTIVE", cls: "border-[var(--go)] text-[var(--go)]" },
    restored: { label: "RESTORED", cls: "border-[var(--info)] text-[var(--info)]" },
    expired: { label: "EXPIRED", cls: "border-[var(--dim)] text-[var(--dim)]" },
  };
  const m = map[status] ?? {
    label: (status || "?").toUpperCase(),
    cls: "border-[var(--dim)] text-[var(--dim)]",
  };
  return (
    <span
      className={`font-data inline-block border px-1.5 py-0.5 text-[11px] font-semibold tracking-wide ${m.cls}`}
      style={{ borderRadius: 3 }}
    >
      {m.label}
    </span>
  );
}

/** Sisa hari menuju expiry untuk entri aktif; null bila bukan aktif / tanggal rusak. */
function trashExpiryNote(t: TrashRow): { text: string; cls: string } | null {
  if (t.status !== "active") return null;
  const ms = new Date(t.expiryDate).getTime() - Date.now();
  if (Number.isNaN(ms)) return null;
  const days = Math.ceil(ms / 86_400_000);
  if (days < 0)
    return { text: "lewat expiry", cls: "font-semibold text-[var(--stop)]" };
  if (days === 0)
    return { text: "expiry hari ini", cls: "font-semibold text-[var(--stop)]" };
  if (days <= 3)
    return {
      text: `${days} hari lagi`,
      cls: "font-semibold text-[var(--accent-ink)]",
    };
  return { text: `${days} hari lagi`, cls: "text-[var(--dim)]" };
}

function TrashSection({
  state,
  tools,
}: {
  state: State;
  tools: SectionTools;
}) {
  const queryClient = useQueryClient();
  const { q, view } = tools;
  const { sort, toggle: toggleSort } = useSortState();
  const [statusFilter, setStatusFilter] = useState<TrashStatusFilter>("all");
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<TrashRow | null>(null);
  const invalidate = () =>
    void queryClient.invalidateQueries({ queryKey: ["gov-state"] });
  const restore = useMutation({
    mutationFn: async (args: { trashId: string }) =>
      await api.restoreTrash(args),
    onSuccess: (res) => {
      setMsg({
        text:
          res.restoredPath === res.originalPath
            ? `Restore berhasil: ${res.originalPath}`
            : `Restore berhasil: ${res.originalPath} → ${res.restoredPath} (lokasi asal sudah terisi, diberi akhiran -restored).`,
        error: false,
      });
      invalidate();
    },
    onError: (e) =>
      setMsg({
        text: `Restore gagal: ${e instanceof Error ? e.message : String(e)}`,
        error: true,
      }),
  });
  const remove = useMutation({
    mutationFn: async (args: { trashId: string }) =>
      await api.deleteTrash(args),
    onSuccess: (res) => {
      setConfirmDelete(null);
      setMsg({
        text: `Hapus permanen berhasil: ${res.originalPath || res.trashId}`,
        error: false,
      });
      invalidate();
    },
    onError: (e) => {
      setConfirmDelete(null);
      setMsg({
        text: `Hapus permanen gagal: ${e instanceof Error ? e.message : String(e)}`,
        error: true,
      });
    },
  });
  const busyId = restore.isPending
    ? restore.variables?.trashId
    : remove.isPending
      ? remove.variables?.trashId
      : undefined;
  const counts = {
    active: state.trash.filter((t) => t.status === "active").length,
    restored: state.trash.filter((t) => t.status === "restored").length,
    expired: state.trash.filter((t) => t.status === "expired").length,
  };
  const filtered = state.trash.filter(
    (t) =>
      (statusFilter === "all" || t.status === statusFilter) &&
      (!q ||
        `${trashItemName(t)} ${t.originalPath} ${t.status} ${t.trashId}`
          .toLowerCase()
          .includes(q.toLowerCase())),
  );
  const rows = sortRows(filtered, sort, {
    item: (t) => trashItemName(t),
    path: (t) => t.originalPath,
    deleted: (t) => t.deletionDate,
    expiry: (t) => t.expiryDate,
    status: (t) => t.status,
  });
  const pager = usePagedRows(rows, [
    q,
    statusFilter,
    sort ? `${sort.key}:${sort.dir}` : "",
  ]);

  const actionBtns = (t: TrashRow) => {
    const busy = busyId === t.trashId;
    const btnCls =
      "font-data border px-2 py-1 text-[11px] font-semibold tracking-wide disabled:cursor-not-allowed disabled:opacity-40";
    return (
      <div className="flex flex-wrap gap-1.5">
        {t.status === "active" && (
          <button
            type="button"
            disabled={busyId !== undefined}
            onClick={() => restore.mutate({ trashId: t.trashId })}
            aria-label={`Restore ${t.originalPath} dari trash`}
            className={`${btnCls} border-[var(--go)] text-[var(--go)]`}
            style={{ borderRadius: "var(--radius)" }}
          >
            {busy && restore.isPending ? "…" : "RESTORE"}
          </button>
        )}
        <button
          type="button"
          disabled={busyId !== undefined}
          onClick={() => setConfirmDelete(t)}
          aria-label={`Hapus permanen ${t.originalPath} dari trash`}
          className={`${btnCls} border-[var(--stop)] text-[var(--stop)]`}
          style={{ borderRadius: "var(--radius)" }}
        >
          {busy && remove.isPending ? "…" : "HAPUS PERMANEN"}
        </button>
      </div>
    );
  };

  const filterChips: { id: TrashStatusFilter; label: string; n: number }[] = [
    { id: "all", label: "Semua", n: state.trash.length },
    { id: "active", label: "Aktif", n: counts.active },
    { id: "restored", label: "Restored", n: counts.restored },
    { id: "expired", label: "Expired", n: counts.expired },
  ];

  return (
    <div>
      <p className="font-data text-xs text-[var(--dim)]">
        {rows.length} dari {state.trash.length} entri · {counts.active} aktif
        · {counts.restored} restored · {counts.expired} expired
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Saring status trash">
        {filterChips.map((c) => {
          const active = statusFilter === c.id;
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => setStatusFilter(c.id)}
              aria-pressed={active}
              aria-label={`Saring trash: ${c.label}`}
              className="font-data border px-2.5 py-1 text-[11px] font-semibold tracking-wide"
              style={{
                borderRadius: "var(--radius)",
                borderColor: active ? "var(--accent)" : "var(--border)",
                background: active ? "var(--surface2)" : "var(--surface)",
                color: active ? "var(--text)" : "var(--dim)",
              }}
            >
              {c.label} ({c.n})
            </button>
          );
        })}
      </div>
      {msg && (
        <p
          role={msg.error ? "alert" : "status"}
          className="mt-2 border px-3 py-2 text-xs"
          style={{
            borderRadius: "var(--radius)",
            borderColor: msg.error ? "var(--stop)" : "var(--go)",
            color: msg.error ? "var(--stop)" : "var(--go)",
          }}
        >
          {msg.text}
        </p>
      )}
      {state.trashError ? (
        <div
          className="mt-3 border border-[var(--stop)] p-6 text-center"
          style={{ borderRadius: "var(--radius)" }}
        >
          <p className="text-sm text-[var(--stop)]">{state.trashError}</p>
        </div>
      ) : state.trash.length === 0 ? (
        <div
          className="mt-3 border border-dashed border-[var(--border)] p-6 text-center"
          style={{ borderRadius: "var(--radius)" }}
        >
          <p className="text-sm text-[var(--dim)]">
            Trash kosong — tidak ada entri di ~/.local/share/Trash/hatch.
          </p>
        </div>
      ) : view === "table" ? (
        <div className={tableScrollCls}>
          <table className={tableCompactCls}>
            <thead>
              <tr className="border-b-2 border-[var(--border)]">
                <SortTh label="ITEM" sortKey="item" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="ORIGINAL PATH" sortKey="path" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="DIHAPUS" sortKey="deleted" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="EXPIRY" sortKey="expiry" sort={sort} onToggle={toggleSort} className={thCompact} />
                <SortTh label="STATUS" sortKey="status" sort={sort} onToggle={toggleSort} className={thCompact} />
                <th className={thCompact}>ACTION</th>
              </tr>
            </thead>
            <tbody>
              {pager.paged.map((t) => {
                const note = trashExpiryNote(t);
                return (
                  <tr key={t.trashId} className="border-b border-[var(--border)]">
                    <td className={`${tdTrunc} min-w-36 max-w-72`}>
                      <span className="font-data font-semibold">{trashItemName(t)}</span>
                      <span className="font-data block truncate text-[10px] text-[var(--dim)]" title={t.trashId}>
                        {t.trashId}
                      </span>
                    </td>
                    <td className={`${tdTrunc} max-w-xs text-[var(--dim)]`}>
                      <TruncText text={t.originalPath} label={`Original path ${trashItemName(t)}`} lines={1} mono />
                    </td>
                    <td className={`${tdCompact} font-data`}>{fmtRefresh(t.deletionDate)}</td>
                    <td className={`${tdCompact} font-data`}>
                      {fmtRefresh(t.expiryDate)}
                      {note && <span className={`block text-[10px] ${note.cls}`}>{note.text}</span>}
                    </td>
                    <td className={tdCompact}>{trashStatusChip(t.status)}</td>
                    <td className={tdCompact}>{actionBtns(t)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)]">Tidak ada entri trash yang cocok.</p>
          )}
        </div>
      ) : (
        <div className={boardGridCls}>
          {pager.paged.map((t) => {
            const note = trashExpiryNote(t);
            return (
              <div key={t.trashId} className={boardCardCls} style={{ borderRadius: "var(--radius)" }}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-data font-bold">{trashItemName(t)}</span>
                  {trashStatusChip(t.status)}
                </div>
                <p className="font-data mt-2 break-all text-[11px] text-[var(--dim)]">{t.originalPath}</p>
                <div className="font-data mt-2 grid grid-cols-1 gap-y-1 text-[11px] text-[var(--dim)]">
                  <span>dihapus: {fmtRefresh(t.deletionDate)}</span>
                  <span>
                    expiry: {fmtRefresh(t.expiryDate)}
                    {note && <span className={note.cls}> · {note.text}</span>}
                  </span>
                  <span className="break-all">trash_id: {t.trashId}</span>
                </div>
                <div className="mt-3">{actionBtns(t)}</div>
              </div>
            );
          })}
          {rows.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--dim)] sm:col-span-2 xl:col-span-3">
              Tidak ada entri trash yang cocok.
            </p>
          )}
        </div>
      )}
      <Pager
        total={pager.total}
        page={pager.page}
        totalPages={pager.totalPages}
        rangeStart={pager.rangeStart}
        rangeEnd={pager.rangeEnd}
        hasPrev={pager.hasPrev}
        hasNext={pager.hasNext}
        onPrev={pager.goPrev}
        onNext={pager.goNext}
        onGoToPage={pager.goToPage}
      />
      {confirmDelete && (
        <TrashDeleteConfirm
          entry={confirmDelete}
          busy={remove.isPending}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => remove.mutate({ trashId: confirmDelete.trashId })}
        />
      )}
    </div>
  );
}

/**
 * Konfirmasi hapus permanen trash: path asal + trash_id ditampilkan
 * penuh sebelum aksi destruktif jalan (aturan rm operator — path harus
 * terlihat eksplisit). Pola overlay sama dengan TextOverlay/InfoOverlay.
 */
function TrashDeleteConfirm(props: {
  entry: TrashRow;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") props.onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const t = props.entry;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6"
      role="alertdialog"
      aria-modal="true"
      aria-label={`Konfirmasi hapus permanen ${t.originalPath}`}
    >
      <button
        type="button"
        aria-label="Batal hapus permanen"
        className="absolute inset-0 min-h-0 bg-black/60"
        onClick={props.onCancel}
      />
      <div
        className="relative flex max-h-[85vh] w-full max-w-2xl flex-col border border-[var(--stop)] bg-[var(--surface)] shadow-2xl"
        style={{ borderRadius: "var(--radius)" }}
      >
        <div className="flex items-start gap-3 border-b border-[var(--border)] px-4 py-3">
          <p className="font-data min-w-0 flex-1 break-words text-xs font-bold tracking-widest text-[var(--stop)]">
            HAPUS PERMANEN DARI TRASH?
          </p>
          <button
            type="button"
            onClick={props.onCancel}
            aria-label="Tutup"
            className="flex shrink-0 items-center justify-center border border-[var(--border)] px-2 py-1 text-[var(--dim)]"
            style={{ borderRadius: "var(--radius)" }}
          >
            <X size={15} aria-hidden />
          </button>
        </div>
        <div className="space-y-3 overflow-y-auto px-4 py-3 text-sm leading-relaxed text-[var(--text)]">
          <p>
            Entri ini akan dihapus dari disk untuk selamanya — tidak bisa
            di-restore lagi sesudahnya.
          </p>
          <div className="font-data space-y-1 break-all text-xs text-[var(--dim)]">
            <p>original_path: {t.originalPath}</p>
            <p>trash_id: {t.trashId}</p>
            <p>
              status: {t.status} · dihapus {fmtRefresh(t.deletionDate)} ·
              expiry {fmtRefresh(t.expiryDate)}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-4 py-3">
          <button
            type="button"
            onClick={props.onCancel}
            disabled={props.busy}
            className="border border-[var(--border)] bg-[var(--surface2)] px-3 py-2 text-sm font-medium disabled:opacity-40"
            style={{ borderRadius: "var(--radius)" }}
          >
            Batal
          </button>
          <button
            type="button"
            onClick={props.onConfirm}
            disabled={props.busy}
            aria-label={`Ya, hapus permanen ${t.originalPath}`}
            className="border border-[var(--stop)] px-3 py-2 text-sm font-bold text-[var(--stop)] disabled:opacity-40"
            style={{ borderRadius: "var(--radius)" }}
          >
            {props.busy ? "Menghapus…" : "Ya, hapus permanen"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Shell ---------------- */

/* ---------------- SCAN PATHS — checklist path default ----------------
 * Operator, 2026-12-14: scan tidak lagi hardcode path. Menu ini adalah
 * daftar default-nya (scan-paths.json): user mencentang / melepas
 * centang dan menambahkan path baru per kategori. Menu yang bisa
 * di-list agent tools (CRON = cron.list, HOOKS = hooks.list) sengaja
 * bukan checklist — Refresh membangunkan agent untuk itu, HEARTBEAT
 * berkala bisa menyimpan daftar yang sama. */

type ScanPaths = ApiResponse<typeof api, "getScanPaths">["paths"];
type ScanPathCategory = keyof ScanPaths;
type ScanPathRow = { path: string; origin: string; enabled: boolean };

const SCAN_PATH_CATEGORIES: {
  id: ScanPathCategory;
  label: string;
  hint: string;
  origins: { value: string; label: string }[];
}[] = [
  {
    id: "services",
    label: "SERVICE",
    hint: "direktori file unit systemd · asal = scope unit",
    origins: [
      { value: "user", label: "user" },
      { value: "system", label: "system" },
    ],
  },
  {
    id: "skills",
    label: "SKILLS",
    hint: "direktori berisi folder skill (SKILL.md)",
    origins: [
      { value: "user", label: "user" },
      { value: "project", label: "project" },
      { value: "platform", label: "platform" },
    ],
  },
  {
    id: "mcp",
    label: "MCP",
    hint: "direktori connector (connector.yaml / CONNECTOR.md)",
    origins: [
      { value: "user", label: "user" },
      { value: "platform", label: "platform" },
    ],
  },
];

function ScanPathGroup(props: {
  category: (typeof SCAN_PATH_CATEGORIES)[number];
  rows: ScanPathRow[];
  busy: boolean;
  onChange: (rows: ScanPathRow[]) => void;
}) {
  const { category, rows } = props;
  const [newPath, setNewPath] = useState("");
  const [newOrigin, setNewOrigin] = useState(category.origins[0]?.value ?? "user");
  const [formError, setFormError] = useState("");
  const add = () => {
    const path = newPath.trim();
    if (!path) {
      setFormError("Isi path-nya dulu.");
      return;
    }
    if (path !== "~" && !path.startsWith("~/") && !path.startsWith("/")) {
      setFormError("Path harus diawali ~/ atau /.");
      return;
    }
    if (rows.some((r) => r.path === path)) {
      setFormError("Path itu sudah ada di daftar ini.");
      return;
    }
    setFormError("");
    setNewPath("");
    props.onChange([...rows, { path, origin: newOrigin, enabled: true }]);
  };
  return (
    <section
      className="border border-[var(--border)] bg-[var(--surface)]"
      style={{ borderRadius: "var(--radius)" }}
      aria-label={`Path ${category.label}`}
    >
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-[var(--border)] px-3 py-2">
        <h2 className="font-data text-sm font-bold tracking-wide">{category.label}</h2>
        <span className="text-xs text-[var(--dim)]">{category.hint}</span>
        <span className="font-data ml-auto text-[11px] text-[var(--dim)]">
          {rows.filter((r) => r.enabled).length}/{rows.length} aktif
        </span>
      </header>
      <ul>
        {rows.map((row) => (
          <li
            key={row.path}
            className="flex items-center gap-3 border-b border-[var(--border)] px-3 py-2 last:border-b-0"
          >
            <input
              type="checkbox"
              checked={row.enabled}
              disabled={props.busy}
              aria-label={`Scan ${row.path}`}
              onChange={(e) =>
                props.onChange(
                  rows.map((r) =>
                    r.path === row.path ? { ...r, enabled: e.target.checked } : r,
                  ),
                )
              }
            />
            <span
              className={`font-data min-w-0 flex-1 truncate text-[13px] ${
                row.enabled ? "" : "text-[var(--dim)] line-through"
              }`}
              title={row.path}
            >
              {row.path}
            </span>
            <span
              className="font-data shrink-0 border border-[var(--border)] px-1.5 py-0.5 text-[10px] font-bold uppercase text-[var(--dim)]"
              style={{ borderRadius: 3 }}
            >
              {row.origin}
            </span>
            <button
              type="button"
              disabled={props.busy}
              aria-label={`Hapus path ${row.path}`}
              title="Hapus dari daftar"
              onClick={() => props.onChange(rows.filter((r) => r.path !== row.path))}
              className="flex shrink-0 items-center justify-center px-1.5 py-1 text-[var(--dim)] hover:text-[var(--stop)] disabled:opacity-40"
            >
              <X size={14} strokeWidth={2.2} aria-hidden />
            </button>
          </li>
        ))}
        {rows.length === 0 && (
          <li className="px-3 py-3 text-xs text-[var(--dim)]">
            Tidak ada path — kategori ini tidak di-scan sampai ada path
            yang ditambahkan.
          </li>
        )}
      </ul>
      <form
        className="flex flex-wrap items-center gap-2 px-3 py-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <input
          {...FIELDS.saveScanPaths.paths.skills.path}
          aria-label={`Path baru ${category.label}`}
          className="font-data min-w-0 flex-1 border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-[13px]"
          style={{ borderRadius: "var(--radius)" }}
          placeholder="~/path/baru atau /path/baru"
          value={newPath}
          onChange={(e) => setNewPath(e.target.value)}
        />
        <select
          aria-label={`Asal path baru ${category.label}`}
          className="border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-[13px]"
          style={{ borderRadius: "var(--radius)" }}
          value={newOrigin}
          onChange={(e) => setNewOrigin(e.target.value)}
        >
          {category.origins.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <button
          type="submit"
          disabled={props.busy}
          className="border border-[var(--accent)] px-3 py-1.5 text-[13px] font-semibold text-[var(--accent-ink)] disabled:opacity-40"
          style={{ borderRadius: "var(--radius)" }}
        >
          Tambah
        </button>
        {formError && (
          <p role="alert" className="w-full text-xs text-[var(--stop)]">
            {formError}
          </p>
        )}
      </form>
    </section>
  );
}

function ScanPathsSection(props: { agentRefreshedAt: string | null }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["gov-scan-paths"],
    queryFn: () => api.getScanPaths({}),
  });
  const [notice, setNotice] = useState("");
  const [saveError, setSaveError] = useState("");
  const save = useMutation({
    mutationFn: async (paths: ScanPaths) => await api.saveScanPaths({ paths }),
    onSuccess: (res) => {
      queryClient.setQueryData(["gov-scan-paths"], res);
      setSaveError("");
      setNotice("Checklist tersimpan — berlaku pada Refresh berikutnya.");
    },
    onError: (e) => {
      setNotice("");
      setSaveError(e instanceof Error ? e.message : String(e));
      void query.refetch();
    },
  });
  if (query.isPending)
    return <p className="py-10 text-center text-sm text-[var(--dim)]">Memuat…</p>;
  if (query.error || !query.data)
    return (
      <p className="py-10 text-center text-sm text-[var(--stop)]">
        Checklist path gagal dimuat. Coba lagi sebentar.
      </p>
    );
  const paths = query.data.paths;
  const change = (id: ScanPathCategory, rows: ScanPathRow[]) =>
    save.mutate({ ...paths, [id]: rows } as ScanPaths);
  const agentRows: { label: string; source: string }[] = [
    { label: "CRON", source: "cron.list — agent task saat Refresh, atau HEARTBEAT" },
    { label: "HOOKS", source: "hooks.list — agent task saat Refresh, atau HEARTBEAT" },
    { label: "PORT", source: "ss -tulnp live saat scan" },
    { label: "TRASH", source: "store trash platform, dibaca live" },
  ];
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <p className="font-data text-xs text-[var(--dim)]">
        daftar default di {query.data.file} · yang tercentang saja yang
        di-scan
      </p>
      {notice && (
        <p
          role="status"
          className="border border-[var(--go)] px-3 py-2 text-xs text-[var(--go)]"
          style={{ borderRadius: "var(--radius)" }}
        >
          {notice}
        </p>
      )}
      {saveError && (
        <p
          role="alert"
          className="border border-[var(--stop)] px-3 py-2 text-xs text-[var(--stop)]"
          style={{ borderRadius: "var(--radius)" }}
        >
          {saveError}
        </p>
      )}
      {SCAN_PATH_CATEGORIES.map((category) => (
        <ScanPathGroup
          key={category.id}
          category={category}
          rows={paths[category.id]}
          busy={save.isPending}
          onChange={(rows) => change(category.id, rows)}
        />
      ))}
      <section
        className="border border-[var(--border)] bg-[var(--surface)]"
        style={{ borderRadius: "var(--radius)" }}
        aria-label="Sumber di luar checklist"
      >
        <header className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-[var(--border)] px-3 py-2">
          <h2 className="font-data text-sm font-bold tracking-wide">
            AGENT TOOLS &amp; LIVE
          </h2>
          <span className="font-data ml-auto text-[11px] text-[var(--dim)]">
            agent terakhir: {fmtRefresh(props.agentRefreshedAt)}
          </span>
        </header>
        <ul>
          {agentRows.map((r) => (
            <li
              key={r.label}
              className="flex flex-wrap items-baseline gap-x-3 border-b border-[var(--border)] px-3 py-2 last:border-b-0"
            >
              <span className="font-data w-16 shrink-0 text-[13px] font-semibold">
                {r.label}
              </span>
              <span className="min-w-0 flex-1 text-xs text-[var(--dim)]">
                {r.source}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const [section, setSection] = useState<SectionId>("approvals");

  // Toolbar baris nama menu: grup alat (info / panduan / pencarian /
  // toggle tampilan) bisa dilipat dari tombol di ujung baris. State
  // pencarian + mode tampil per section tinggal di sini karena toolbar
  // dirender di baris nama menu, di luar section — dan kini TIDAK hilang
  // saat berpindah menu. Overlay info (!) / panduan (?) per menu aktif.
  const [toolsOpen, setToolsOpen] = useState(true);
  const [guide, setGuide] = useState<"info" | "help" | null>(null);
  const [toolState, setToolState] = useState<
    Record<SectionId, { q: string; view: ViewMode }>
  >({
    approvals: { q: "", view: "board" },
    services: { q: "", view: "table" },
    hooks: { q: "", view: "table" },
    crons: { q: "", view: "table" },
    ports: { q: "", view: "table" },
    skills: { q: "", view: "board" },
    mcp: { q: "", view: "board" },
    paths: { q: "", view: "table" },
    files: { q: "", view: "table" },
    trash: { q: "", view: "table" },
  });
  // FILE MANAGER: path folder aktif + tampilkan-tersembunyi dipegang di
  // sini karena keduanya tampil di baris nama menu (subtitle "serving: …"
  // di bawah nama tab, ikon mata di toolbar); section-nya menerima lewat
  // prop dan tetap mounted saat tab lain aktif. Aksi folder-baru / unggah
  // dipanggil lewat handle imperatif (dialog + input berkasnya tinggal di
  // dalam section). Ikon Refresh global berputar selama query FM berjalan.
  const [fmPath, setFmPath] = useState("");
  const [fmShowHidden, setFmShowHidden] = useState(false);
  const fmRef = useRef<FileManagerHandle | null>(null);
  const fmFetching =
    useIsFetching({ queryKey: ["fm-listDir"] }) +
      useIsFetching({ queryKey: ["fm-preview"] }) >
    0;

  const activeTools: SectionTools = {
    q: toolState[section].q,
    onQChange: (v) =>
      setToolState((prev) => ({
        ...prev,
        [section]: { ...prev[section], q: v },
      })),
    view: toolState[section].view,
    onViewChange: (v) =>
      setToolState((prev) => ({
        ...prev,
        [section]: { ...prev[section], view: v },
      })),
  };
  const searchMeta = SECTION_SEARCH[section];

  const state = useQuery({
    queryKey: ["gov-state"],
    queryFn: () => api.getState({}),
    // A pending HOOKS enable/disable lands when the woken agent
    // saves its result — poll until then (invalidate push usually
    // beats the poll; this is the safety net).
    refetchInterval: (query) =>
      query.state.data?.agentAction?.status === "pending" ? 3000 : false,
  });

  // Refresh = scan baru untuk SELURUH panel, dijalankan LANGSUNG oleh
  // server (scanHost di host: unit files + systemctl, ss, SKILL.md,
  // connector dirs — tanpa agent task) dan snapshotnya disimpan sebelum
  // refreshData kembali, jadi data baru biasanya sudah tampil begitu
  // mutasi selesai. Poll di bawah hanya konfirmasi: selesai ditentukan
  // oleh DUA sinyal server (bukan tebakan): refreshedAt berubah ATAU
  // scan.status === 'done'. Scan yang mati tanpa menyimpan terdeteksi
  // juga: server melaporkan scan.status 'failed' (termasuk 'running'
  // yang basi > 3 menit), dan tunggu aktif lokal menyerah setelah 150
  // detik — tombol bebas lagi dan panel beralih ke pantauan lambat
  // (refetch 10 dtk) sampai snapshot scan itu masuk atau gagal, jadi
  // tombol tidak pernah menggantung berputar tanpa batas. Selama
  // menunggu, ikon Refresh berputar dan pesan status di bawah header
  // menunjukkan scan masih ditunggu, bukan macet diam.
  const SCAN_WAIT_LIMIT_S = 150;
  const [scanPhase, setScanPhase] = useState<
    "idle" | "scanning" | "watching" | "done" | "timeout" | "error"
  >("idle");
  const [scanMsg, setScanMsg] = useState("");
  const scanBaselineRef = useRef("");
  const scanBaselineStartedAtRef = useRef<string | null>(null);
  const scanSawRunningRef = useRef(false);
  const scanStartRef = useRef(0);
  const scanTimerRef = useRef<number | null>(null);
  const stopScanPoll = useCallback(() => {
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
  }, []);
  const finishScan = useCallback(
    (phase: "done" | "timeout" | "error", msg: string) => {
      stopScanPoll();
      if (phase === "timeout") {
        // Tunggu aktif selesai, tombol bebas — tapi tetap pantau scan
        // yang sama dengan refetch lambat sampai snapshotnya masuk
        // (effect di bawah menyelesaikan fase dari data terbaru).
        setScanPhase("watching");
        setScanMsg(msg);
        scanTimerRef.current = window.setInterval(() => {
          void state.refetch();
        }, 10000);
        return;
      }
      setScanPhase(phase);
      setScanMsg(msg);
    },
    // state.refetch is stable across renders (react-query result).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stopScanPoll],
  );
  useEffect(() => stopScanPoll, [stopScanPoll]);
  useEffect(() => {
    if (scanPhase !== "scanning" && scanPhase !== "watching") return;
    const d = state.data;
    if (!d) return;
    if (d.scan.status === "running") scanSawRunningRef.current = true;
    if (
      d.scan.status === "failed" &&
      // A 'failed' stamp from BEFORE this Refresh (same startedAt as at
      // click time, and this wait never saw a scan running) is the old
      // scan's corpse — the new scan is already replacing it; ignore.
      (scanSawRunningRef.current ||
        d.scan.startedAt !== scanBaselineStartedAtRef.current)
    ) {
      finishScan(
        "error",
        "Scan berhenti tanpa menyimpan snapshot. Data yang tampil adalah snapshot terakhir — tekan Refresh untuk mencoba lagi.",
      );
      return;
    }
    const landed =
      (d.refreshedAt !== null && d.refreshedAt !== scanBaselineRef.current) ||
      (d.scan.status === "done" &&
        d.scan.startedAt !== null &&
        scanStartRef.current > 0 &&
        new Date(d.scan.startedAt).getTime() >= scanStartRef.current - 5000);
    if (landed) {
      finishScan(
        "done",
        `Snapshot host masuk: ${fmtRefresh(d.refreshedAt)}. CRON dan HOOKS diperbarui agent dari cron.list / hooks.list di latar — tampil begitu agent menyimpannya.`,
      );
    }
  }, [state.data, scanPhase, finishScan]);
  const refresh = useMutation({
    mutationFn: async () => await api.refreshData({}),
    onSuccess: (res) => {
      if (!res.started) {
        finishScan("error", res.message);
        return;
      }
      scanBaselineRef.current = state.data?.refreshedAt ?? "";
      scanBaselineStartedAtRef.current = state.data?.scan.startedAt ?? null;
      scanSawRunningRef.current = false;
      scanStartRef.current = Date.now();
      setScanPhase("scanning");
      setScanMsg(
        res.alreadyRunning
          ? "Scan sudah berjalan (dari Refresh sebelumnya) — menunggu snapshotnya masuk; KANBAN dibaca ulang bersamaan…"
          : res.message,
      );
      // Scan langsung selesai sebelum refreshData kembali — snapshot
      // barunya hampir pasti sudah tersimpan; baca ulang sekarang juga,
      // poll 2 dtk di bawah hanya jaring pengaman.
      void state.refetch();
      stopScanPoll();
      scanTimerRef.current = window.setInterval(() => {
        const elapsed = Math.floor((Date.now() - scanStartRef.current) / 1000);
        void state.refetch();
        if (elapsed >= SCAN_WAIT_LIMIT_S) {
          finishScan(
            "timeout",
            `Scan masih berjalan setelah ${SCAN_WAIT_LIMIT_S} detik (scan langsung biasanya selesai dalam hitungan detik) — tombol bebas lagi, panel tetap memantau tiap 10 detik dan data tampil begitu snapshot masuk. Scan yang menggantung tanpa hasil otomatis dianggap gagal oleh server setelah 3 menit.`,
          );
        }
      }, 2000);
    },
    onError: (e) => {
      finishScan(
        "error",
        `Refresh gagal: ${e instanceof Error ? e.message : String(e)}`,
      );
    },
  });

  const data = state.data;
  const counts: Record<SectionId, number | null> = {
    approvals: data
      ? data.approvals.filter((a) => !a.archived && !a.expired).length
      : null,
    services: data ? data.services.length : null,
    hooks: data ? data.hooks.length : null,
    crons: data ? data.crons.length : null,
    ports: data ? data.ports.length : null,
    skills: data ? data.skills.length : null,
    mcp: data ? data.mcpServers.length : null,
    paths: null,
    files: null,
    // Badge TRASH = entri aktif (yang masih bisa di-restore), bukan
    // total termasuk husk restored/expired.
    trash: data
      ? data.trash.filter((t) => t.status === "active").length
      : null,
  };
  const pendingApprovals = data
    ? data.approvals.filter((a) => a.status === "pending").length
    : 0;

  const navBtn = (s: (typeof SECTIONS)[number]) => {
    const active = section === s.id;
    const count = counts[s.id];
    return (
      <button
        key={s.id}
        type="button"
        aria-label={`Buka ${s.label}`}
        aria-current={active ? "page" : undefined}
        onClick={() => setSection(s.id)}
        className="font-data flex shrink-0 items-center gap-2 whitespace-nowrap px-3 py-2.5 text-[13px] font-semibold tracking-wide"
        style={{
          borderRadius: "var(--radius)",
          background: active ? "var(--surface2)" : "var(--surface)",
          color: active ? "var(--text)" : "var(--dim)",
          border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
        }}
      >
        <span>{s.label}</span>
        {count != null && count > 0 && (
          <span
            className="font-data px-1.5 py-0.5 text-[11px] font-bold"
            style={{
              borderRadius: 999,
              background:
                s.id === "approvals" && pendingApprovals > 0
                  ? "var(--accent)"
                  : "var(--bg)",
              color:
                s.id === "approvals" && pendingApprovals > 0
                  ? "var(--on-accent)"
                  : "var(--dim)",
              border:
                s.id === "approvals" && pendingApprovals > 0
                  ? undefined
                  : "1px solid var(--border)",
            }}
          >
            {count}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <main className="mx-auto w-full max-w-[1600px] px-4 pb-10 pt-4 md:px-6">
        {/* Menu — 1 baris untuk semua section, scroll horizontal bila sempit */}
        <nav
          className="mb-4 flex flex-nowrap gap-1 overflow-x-auto overscroll-x-contain pb-1"
          aria-label="Menu governance"
        >
          {SECTIONS.map(navBtn)}
        </nav>

          {/* Baris nama menu + toolbar: (!) info, (?) panduan, pencarian,
              toggle tabel/board (atau alat khas tab, mis. FILE MANAGER:
              folder baru / unggah / tampilkan tersembunyi), Refresh —
              semua satu baris dengan nama menu; grup alat bisa dilipat
              dari tombol di ujung kanan. Paragraf penjelasan header yang
              dulu tampil permanen kini tinggal di overlay info / panduan. */}
          <SectionMenuBar
            title={SECTIONS.find((s) => s.id === section)?.label ?? ""}
            subtitle={
              section === "files" ? (
                <p
                  className="font-data truncate text-[11px] leading-tight text-[var(--dim)]"
                  title={`serving: /home/hatch${fmPath ? `/${fmPath}` : ""}`}
                >
                  serving: /home/hatch{fmPath ? `/${fmPath}` : ""}
                  {toolState.files.q
                    ? ` · saringan: "${toolState.files.q}"`
                    : ""}
                </p>
              ) : undefined
            }
            toolsOpen={toolsOpen}
            onToggleTools={() => setToolsOpen((v) => !v)}
            onInfo={() => setGuide("info")}
            onHelp={() => setGuide("help")}
            search={
              searchMeta
                ? {
                    label: searchMeta.label,
                    placeholder: searchMeta.placeholder,
                    value: activeTools.q,
                    onChange: activeTools.onQChange,
                  }
                : null
            }
            view={section === "files" || section === "paths" ? null : activeTools.view}
            onViewChange={activeTools.onViewChange}
            extraTools={
              section === "files" ? (
                <>
                  <ToolIconBtn
                    label="Buat folder baru"
                    onClick={() => fmRef.current?.openMkdir()}
                  >
                    <FolderPlus size={16} strokeWidth={2.2} aria-hidden />
                  </ToolIconBtn>
                  <ToolIconBtn
                    label="Unggah berkas"
                    onClick={() => fmRef.current?.openUpload()}
                  >
                    <Upload size={16} strokeWidth={2.2} aria-hidden />
                  </ToolIconBtn>
                  <ToolIconBtn
                    label={
                      fmShowHidden
                        ? "Sembunyikan berkas tersembunyi"
                        : "Tampilkan berkas tersembunyi"
                    }
                    onClick={() => setFmShowHidden((v) => !v)}
                    pressed={fmShowHidden}
                  >
                    {fmShowHidden ? (
                      <Eye size={16} strokeWidth={2.2} aria-hidden />
                    ) : (
                      <EyeOff size={16} strokeWidth={2.2} aria-hidden />
                    )}
                  </ToolIconBtn>
                </>
              ) : undefined
            }
            refreshDisabled={
              section !== "files" &&
              (scanPhase === "scanning" || refresh.isPending)
            }
            refreshSpinning={section === "files" && fmFetching}
            onRefresh={() => {
              if (section === "files") {
                // Satu-satunya Refresh di tab ini (refresh bawaan File
                // Manager sudah dihapus): hanya query FM yang
                // disegarkan — TANPA scan panel dan tanpa menyentuh
                // snapshot tab governance lain (gov-state tidak
                // di-invalidate, refreshData tidak dipanggil).
                void queryClient.invalidateQueries({
                  queryKey: ["fm-listDir"],
                });
                void queryClient.invalidateQueries({
                  queryKey: ["fm-preview"],
                });
              } else {
                refresh.mutate();
              }
            }}
            refreshLabel={
              section === "files"
                ? "Refresh — segarkan daftar folder File Manager saja, tanpa scan tab lain"
                : undefined
            }
            meta={
              section !== "files" && data ? (
                <span className="font-data hidden text-[11px] text-[var(--dim)] sm:inline">
                  snapshot: {fmtRefresh(data.refreshedAt)}
                </span>
              ) : null
            }
          />
          {guide && (
            <SectionGuide
              section={section}
              kind={guide}
              refreshedAt={data?.refreshedAt ?? null}
              onClose={() => setGuide(null)}
            />
          )}
          {section !== "files" && scanMsg && (
            <p
              role="status"
              className="mt-2 border px-3 py-2 text-xs"
              style={{
                borderRadius: "var(--radius)",
                borderColor:
                  scanPhase === "error"
                    ? "var(--stop)"
                    : scanPhase === "watching"
                      ? "var(--accent)"
                      : scanPhase === "done"
                        ? "var(--go)"
                        : "var(--border)",
                color:
                  scanPhase === "error"
                    ? "var(--stop)"
                    : scanPhase === "watching"
                      ? "var(--accent-ink)"
                      : scanPhase === "done"
                        ? "var(--go)"
                        : "var(--dim)",
              }}
            >
              {scanMsg}
            </p>
          )}
          {section !== "files" && scanPhase === "idle" && data?.scan.status === "running" && (
            <p
              role="status"
              className="mt-2 border border-[var(--border)] px-3 py-2 text-xs text-[var(--dim)]"
              style={{ borderRadius: "var(--radius)" }}
            >
              Scan sedang berjalan
              {data.scan.startedAt
                ? ` (dimulai ${fmtRefresh(data.scan.startedAt)})`
                : ""}{" "}
              — data baru tampil begitu snapshot masuk; Refresh menunggu
              scan yang sama, tidak memulai duplikat.
            </p>
          )}
          {section !== "files" && scanPhase === "idle" && data?.scan.status === "failed" && (
            <p
              role="status"
              className="mt-2 border border-[var(--stop)] px-3 py-2 text-xs text-[var(--stop)]"
              style={{ borderRadius: "var(--radius)" }}
            >
              Scan terakhir gagal: scan berhenti tanpa menyimpan
              snapshot. Data yang tampil adalah snapshot terakhir — tekan
              Refresh untuk mencoba lagi.
            </p>
          )}
          {section !== "files" && data?.scanError && (
            <p className="mt-2 border border-[var(--stop)] px-3 py-2 text-xs text-[var(--stop)]" style={{ borderRadius: "var(--radius)" }}>
              Pembaruan otomatis terakhir ada error: {data.scanError}
            </p>
          )}

          <div className="mt-4">
            {section !== "files" && state.isPending && (
              <p className="py-10 text-center text-sm text-[var(--dim)]">Memuat…</p>
            )}
            {section !== "files" && state.error && (
              <p className="py-10 text-center text-sm text-[var(--stop)]">
                Gagal memuat data. Coba lagi sebentar.
              </p>
            )}
            {data && section === "approvals" && <ApprovalsSection state={data} tools={activeTools} />}
            {data && section === "services" && <ServicesSection state={data} tools={activeTools} />}
            {data && section === "hooks" && <HooksSection state={data} tools={activeTools} />}
            {data && section === "crons" && <CronSection state={data} tools={activeTools} />}
            {data && section === "ports" && <PortsSection state={data} tools={activeTools} />}
            {data && section === "skills" && <SkillsSection state={data} tools={activeTools} />}
            {data && section === "mcp" && <McpSection state={data} tools={activeTools} />}
            {/* FILE MANAGER stays mounted (hidden on other tabs) so its
                folder / preview / edit draft survive tab switches; it
                does not depend on the governance snapshot (data). */}
            <div hidden={section !== "files"} className={section === "files" ? undefined : "hidden"}>
              <FileManagerSection
                ref={fmRef}
                tools={{
                  q: toolState.files.q,
                  onQChange: (v) =>
                    setToolState((prev) => ({
                      ...prev,
                      files: { ...prev.files, q: v },
                    })),
                }}
                path={fmPath}
                onPathChange={setFmPath}
                showHidden={fmShowHidden}
              />
            </div>
            {section === "paths" && (
              <ScanPathsSection agentRefreshedAt={data?.agentRefreshedAt ?? null} />
            )}
            {data && section === "trash" && <TrashSection state={data} tools={activeTools} />}
          </div>

          <footer className="font-data mt-8 text-center text-[11px] text-[var(--dim)]">
            governance v{GOV_VERSION}
          </footer>
      </main>
    </div>
  );
}
