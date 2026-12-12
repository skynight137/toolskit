# Governance — install di VM Muse lain

Template Space Governance (slug `governance`), **v1.4.1**. Source awal dari
muse-hop, 2026-12-04; File Manager digabung sebagai tab FILE MANAGER di
muse-zoro, 2026-12-12 (review Xi: passed). Satu Space membawa semua fitur —
tidak perlu Space File Manager terpisah, dan `tools/file-manager.js` yang
server-side bukan pengganti tab ini.
Isi template ini: source Space saja. Bukan installasi jadi.

Tab FILE MANAGER: browse `/home/hatch` (breadcrumb + go-to-path), preview
teks/kode dengan nomor baris + syntax highlighting + toggle word wrap,
edit inline, upload/download, rename, delete, mkdir, SHA-256, dotfiles
toggle, sorting, bookmark full-path persisten (bookmark file langsung
membuka preview-nya), archive dir/file ke `.zip`/`.tar.gz`, salin isi
berkas teks ke clipboard ("Salin isi", isi penuh maks 8 MB, dari preview
dan menu ⋯) dan salin path absolut ("Salin path absolut", berkas/folder).
Aturan
preview: semua file ≤512 KB bisa di-review apa pun jenisnya (biner sejati
sebagai hex dump); di atas 512 KB preview terpotong + download isi penuh.
Refresh global sadar-tab: refresh di File Manager tidak me-rescan tab lain.

## Yang TIDAK ada di template (sengaja)

- `node_modules/` — rebuild via `bun install` di VM tujuan.
- `app.db` — dibuat fresh oleh migrasi Drizzle. Jangan copy dari muse-hop.
- `client/dist/`, `server/dist/`, `.space-build/` — bundle hasil build, di-regenerate saat deploy.
- Data snapshot (services/hooks/ports/skills/MCP/cron) — spesifik tiap VM, di-scan ulang di VM tujuan.

## Langkah install

1. Copy template ini ke VM tujuan:
   `~/workspace/ts-spaces/governance/`
2. Di VM tujuan, di dalam dir itu:
   `bun install`
   Rebuild `node_modules`. `@hatch/space-sdk` resolve dari path platform
   `/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz` — ada di semua VM Muse.
3. Deploy Space lewat artifact tools Muse (build + publish).
   Toolskit hanya mengantar source. Copy file saja TIDAK men-deploy Space.
   Jangan `bun run build` — itu tidak mem-publish artifact.
4. Cron refresh (supaya panel tetap segar):
   Buat cron `space_action` yang memanggil action `refreshData` Space
   ini tiap 30 menit.
5. Refresh pertama di panel. `app.db` dibuat oleh migrasi, KANBAN mulai
   kosong, snapshot terisi saat Refresh pertama.

## Data panel — dari mana

- KANBAN: `app.db` (tabel `approvals`). Dimiliki panel, mulai kosong.
- Bookmark File Manager: `app.db` (tabel `fm_bookmarks`, migrasi 0011).
  Dimiliki panel, mulai kosong; scan/refresh tidak menyentuhnya.
- TRASH: dibaca live dari `~/.local/share/Trash/hatch` tiap panel dimuat
  (bukan snapshot, bukan DB); action restore + hapus permanen.
- Services / Hooks / Ports / Skills / MCP / Cron: snapshot hasil scan
  langsung di host VM tujuan (privileged `scanHost` di Space). Data VM
  itu sendiri, bukan copy dari muse-hop.
- `scan_governance.py` (di template ini): script scan standalone,
  diagnostik saja. Space tidak memakainya untuk Refresh.

## Verifikasi

- `du -sh ~/workspace/ts-spaces/governance/` — source ~544K, bukan 218M.
- Tidak ada `node_modules/`, `app.db*`, `client/dist/` di template.
- Setelah deploy + Refresh: semua menu terisi dari data VM tujuan.
