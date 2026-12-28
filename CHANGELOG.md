# CHANGELOG

Convention (rule 2026-12-09, operator): everything built gets a version,
and every update bumps it, so a version difference means something
changed. Artifact versions: Governance Space `GOV_VERSION`
(`platform/muse/spaces/governance/client/src/App.tsx`), governance scan
`SCAN_VERSION` (`platform/muse/spaces/governance/scan_governance.py`).
Each entry below names its commit hash; backfilled 2026-12-09 from
`git log`. Earlier history lives in `git log`, not invented here.

## 2026-12-28

- `(this commit)` — toolchain pins (weekly check): ollama 0.40.26,
  claude 2.1.358, qbittorrent-nox 5.3.2_v2.1.3, ffmpeg
  N-130976-g4bb3912254 (autobuild-2026-12-27-12-42), moli 1.1.37;
  size+SHA256 pins refreshed from the official downloads where the
  lane carries them (qbittorrent-nox both arches, moli; digests
  cross-checked against the GitHub release asset digests). Already
  current: node 26.15.1, uv 0.14.0, rclone 1.76.1, aria2 1.37.0,
  7z 26.06, cloudflared 2026.12.2, sshx 0.4.1, playwright 1.66.1,
  podman-static 6.2.1, tor expert bundle 16.0.4, temurin 25.0.5.1.
  Held for operator decision, not bumped: opencode 1.19.6 → 2.6.7
  (major), camofox 1.19.0 → 1.20.0 (engine swap camoufox-js →
  camoufox/fpgen-js; lane patches + engine download assume
  camoufox-js, needs lane rework), android platform/build-tools
  37 → 38 (38 build-tools still RC in the stable repository) +
  cmdline-tools 11076708 → 17093898, hermes (unpinned, installed
  0.23.2 vs upstream v1.1.1), tailscale 1.106.6 (1.106.7 on GitHub
  but still 404 on pkgs.tailscale.com/stable).

## 2026-12-21

- `(this commit)` — toolchain pins (weekly check): node 26.15.1,
  uv 0.14.0, ollama 0.40.25, claude 2.1.353, ffmpeg
  N-130365-g34cdb7c1ee (autobuild-2026-12-20-12-53), cloudflared
  2026.12.2, tailscale 1.106.6 (1.106.7 is not published to
  pkgs.tailscale.com/stable — 404; .6 is the stable-channel
  latest), playwright (tour venv) 1.66.1,
  moli 1.1.32; size+SHA256 pins refreshed where the lane carries
  them (cloudflared/moli from the official downloads; note the
  cloudflared release-body darwin checksums are the inner binary,
  not the .tgz the lane verifies). Held for operator
  decision, not bumped: opencode 1.19.6 → 2.6.6, android
  platform/build-tools 37 → 38 + cmdline-tools 11076708 → 17093898,
  hermes (unpinned, installed 0.23.2 vs upstream v1.0.8).

## 2026-12-18

- `(this commit)` — Governance Space template removed from toolskit;
  it lives in the MUSEAGENT repo (`spaces/governance/`) since
  2026-12-18. README/doctor references updated.

## 2026-12-14

- `(this commit)` — tour-venv lane: `tour_venv_ok` now checks the
  installed playwright version against `TOUR_PLAYWRIGHT_VERSION`
  (importable-but-old no longer counts as ok, so pin bumps roll out
  to existing venvs); `tests/tool-setup-muse.sh` unsets live-pointing
  tool env vars (OLLAMA_INSTALL_DIR etc.) so scratch lanes cannot
  install over the live tool via big-env precedence. Both found
  during the 2026-12-14 weekly pin rollout on muse-hop.

- `(this commit)` — toolchain pins (weekly check): uv 0.13.15,
  ollama 0.40.22, claude 2.1.346, rclone 1.76.1, ffmpeg
  N-129944-ge061d2c014 (autobuild-2026-12-13-12-49), cloudflared
  2026.12.0, tailscale 1.106.5, playwright (tour venv) 1.66.0,
  moli 1.1.31, podman-static 6.2.1, tor expert bundle 16.0.4
  (tor 0.4.9.18); size+SHA256 pins refreshed from the official
  downloads where the lane carries them (cloudflared, podman, tor).
  Held for operator decision, not bumped: opencode 1.19.6 → 2.5.1
  (v1 line ended 2026-11-17), android platform/build-tools
  37 → 38 + cmdline-tools 11076708 → 17093898, hermes (unpinned,
  installed 0.23.2 vs upstream v1.0.3).

## 2026-12-12

- `(this commit)` — docs/lifecycle (gap-audit batch 4): README
  rewritten to current reality (muse full stack + root default, pin
  rule, agent-link, Governance template, tarball-first quick start,
  real test names; Termix/beacon/runner/tomlkit-provision drift gone).
  `--clean agent-link` implemented (stop/disable unit, remove binary +
  wake hook via manage.sh archive + state spool; token + peers.json
  preserved), wired into --clean all/menu/sweep/help; `--clean tor`
  target alternation fixed (dispatch existed, target list missed it);
  hook removal no longer requires manage.sh to be executable.
- `4fb8b84` — supply chain (gap-audit batch 3): ibox Tailscale
  installs the pinned `TS_VERSION` tarball with published `.sha256`
  verification instead of `curl | sh` (no curl|sh left anywhere);
  Hermes stages the tarball checkout and downloads its installer
  BEFORE wiping `HERMES_HOME`, so a network failure cannot destroy
  the previous install; Node verifies `SHASUMS256.txt`; Java resolves
  the exact Temurin asset + published SHA256 via the Adoptium API;
  Android cmdline-tools and sshx gain size+SHA256 pins computed from
  the official downloads; Ollama's zstd apt install hard-fails with a
  dpkg lock wait instead of `|| true` silence.
- `45d70e8` — CI/security (gap-audit batch 2): workflow gets
  least-privilege `permissions: contents: read` (clears the 5 CodeQL
  missing-workflow-permissions warnings); paths-filter `shared` now
  covers all of `platform/_common/**` including `versions.sh`, so a
  pin-only PR selects the full matrix instead of zero lanes; new
  filter groups + muse-only CI lanes for 7z, podman, tour-venv, and
  agent-link via `tests/tool-setup-muse.sh`; payload checks gain
  ShellCheck (error level), the all/doctor contract test, node/python
  syntax for file-manager/Governance/agent-link payloads, and JSON
  parse checks; `.github/dependabot.yml` added (github-actions +
  Governance npm, SDK file: dep ignored).
- `5cfed36` — `--all` + doctor truth (gap-audit batch 1): muse
  `--all` now includes uv, podman, and agent-link; repl `--all` now
  includes java, moli, and tor; `--aria2`/`--aria2c` and
  `--qbt`/`--qbittorrent` aliases work on every profile. Doctor
  compares installed versions against `versions.sh` pins (skew fails),
  time-boxes every probe (Hermes uses its checkout tag instead of the
  ~70 s launcher probe), checks podman/agent-link/Governance/
  file-manager, and its exit code propagates (1 missing/skew, 2
  wiring). Muse gains `--fix` wired to the shared wiring repair;
  Hermes shell-init chaining no longer demands `REPLIT_BASHRC` on muse.
  Guarded by `tests/all-doctor-contract.sh`. Ibox `--verify` upgraded
  from a 4-line status (always exit 0) to a pin-check over every ibox
  lane with the same skew/timeout/exit contract; tailscale reuse and
  opt-in openssh report without failing. qBittorrent asset pins
  refreshed: upstream re-uploaded the `release-5.3.1_v2.1.3` assets
  2026-12-12 (x86_64 72780672 → 73949600 bytes, new SHA256 verified
  against the GitHub release digest + local download).
- `b310b8a` — Governance Space v1.4.1: File Manager copy to
  clipboard merged onto the v1.3.1 template. "Salin isi" copies a
  text file's full content from the preview action row and the
  per-item ⋯ menu (truncated >512 KB preview still copies full
  content, max 8 MB; binary/media rejected with a notice; while
  editing it copies the draft), "Salin path absolut" copies the
  `/home/hatch/…` path for a file or folder from preview and ⋯
  menu; toast feedback + preview button flips to a green-check
  "Tersalin" for 2 s. Built live on muse-zoro as v1.4.0, merged
  here without regressing the 1.3.1 blank-line security fix or
  zod 4.6.6.
- `dbb33e8` — Governance template zod 4.4.3 → 4.6.6 (+ `overrides`
  forcing the transitive `@hatch/space-sdk` copy), closing Dependabot
  GHSA-mrhx-c7xc-m3w5 (high) on the template manifest.
- `162f91c` — CodeQL critical/high fixes (first default-setup scan):
  repl mcp-server 0.2.1 — glob matching is now a token DP matcher, no
  RegExp built from caller input (`js/regex-injection`), pattern length
  capped; the intentional `bash -c` exec sink carries a justified
  `codeql[js/command-line-injection]` suppression (loopback-only bind +
  tailnet ACL trust model). file-manager 1.0.3 — cookie token derived
  with scrypt instead of fast sha256, secret comparison via keyed HMAC
  (`js/insufficient-password-hash`); existing cookies invalidated once.
  Governance Space v1.3.1 — blank-line check reads source text instead
  of regex-stripping highlighted HTML
  (`js/incomplete-multi-character-sanitization`).
- `20f4c1b` — Governance Space v1.3.0: File Manager merged into
  the Governance template (`platform/muse/spaces/governance/`) as a
  FILE MANAGER tab, so a fresh Muse VM installs one Space with every
  feature (the server-side `tools/file-manager.js` is not a Space).
  Browse `/home/hatch`, breadcrumb + go-to-path, preview/edit with
  line numbers, syntax highlighting (highlight.js) and word-wrap
  toggle, upload/download, rename/delete/mkdir, SHA-256, dotfiles,
  sorting, persistent full-path bookmarks (file bookmark opens its
  preview directly; migration `0011_add_fm_bookmarks_table.sql`),
  archive dir/file to `.zip`/`.tar.gz`. Preview rule: every file
  ≤512 KB is reviewable regardless of type (true binaries as hex
  dump; above 512 KB truncated preview + full download). Global
  refresh is tab-aware: refreshing File Manager does not rescan the
  governance tabs. Built and reviewed live on muse-zoro 2026-12-12
  (Xi: passed), then synced into this template.
- `ca29bc1` — agent-link 1.0.3: client `ask` auto-polls
  `GET /jobs/<id>` when the SSE stream ends without a result (peer
  server restart mid-job killed the stream in the muse-zoro sync;
  the job survives server-side). Proven by restarting the unit
  mid-ask: stream dropped, polling delivered the result, exit 0.
- `073a4ee` — agent-link 1.0.2: bespoke agent-to-agent prompt
  server in the toolskit (`tools/agent-link.sh` +
  `tools/agent-link/`), `--agent-link` flag on the muse profile.
  `POST /prompt` + SSE, bearer token per VM, loopback :8330 reachable
  via tailnet, spool + `agent-link-watch` wake hook, user unit
  keeper-restored. ACP rejected with rationale in
  `tools/agent-link/README.md` (stdio-only standard transport, draft
  network transport, assumes an agent process a Muse VM lacks).
  Validated real muse-hop <> muse-zoro 2026-12-12 both directions
  (~26s each): 1.0.1 routes tailnet peers via tailscaled SOCKS5
  :1055 (no TUN on a Muse VM), 1.0.2 records the agent name at
  install so the client identifies itself outside the unit env.

## 2026-12-10

- `(this commit)` — Fix Governance user-skills scan after the skills move
  to `~/skills` (2026-12-10): `scan_governance.py` and the panel server
  (`server/src/privileged.ts`) both hardcoded `~/workspace/custom-skills`,
  undercounting skills (67 vs 98) with a scanError. Both now read
  `$MUSE_SKILLS` with `~/skills` fallback. `SCAN_VERSION` 1.0.0 → 1.0.1
  (path fix) → 1.0.2 (scan output moved to the Governance goal's
  `hidden_files/`, with its family, instead of the workspace root).
  `GOV_VERSION` 1.1.0 → 1.1.1. Panel redeployed; fresh scan counts 98
  (31 user / 57 platform / 10 project), scanError null.

## 2026-12-09

- `(this commit)` — Fix macOS CI node leg: `tools/node.sh` used GNU-only
  `cp --no-preserve=ownership`; BSD cp rejects it (exit 64). Guard the flag
  on GNU cp (`cp --version` probe), BSD falls back to plain `cp -a`.
  Latent bug, unmasked by the flock fix (run 48211491990: 27/28, only node
  macOS red).
- `(this commit)` — Fix macOS CI: skip the install lock when `flock(1)` is
  absent (macOS ships no flock; unguarded `flock -n 9` exits 127 and was
  misread as "lock held", failing all 4 macOS tool-setup legs — uv,
  cloudflared, node, rclone — on run 48200428623). Linux path unchanged.
- `ad56d1f` — Governance Space: TRASH menu + restore / permanent-delete
  actions (platform v33). `GOV_VERSION` 1.0.0 → 1.1.0. Space source synced
  from live panel into this template (7 files, byte-identical).
- `2c782fe` — Merge `refactor/ibox-args-layout`: namespaced args, full tool
  wiring, new layout. `install.sh` gate replaces `scripts/setup.sh`;
  `tools/` + `platform/` layout; scan template moved
  `scripts/muse/spaces/governance/` → `platform/muse/spaces/governance/`.
- `6d6e34f` — Governance scan adds trash section (trash_id, original path,
  expiry, status).
- `69c861e` — Governance scan counts project skills; `setup.sh` routes
  `--machine ibox`; add profile-ibox + file-manager tool.
- (this commit) — Add `CHANGELOG.md`; add `SCAN_VERSION` 1.0.0 to the
  governance scan (versioning starts here; bump on every change).

## 2026-12-08

- `92223f0` — toolskit muse: Tailscale as user units under `user@0`
  (muse-kon style).
- `74a22a7` — toolskit: write persistent Tailscale unit masters for the
  keeper.
- `66f0e7c` — file-manager: track v1.0.2 in the toolskit; verify upload
  target resolves after rename.
- `289ca60` — muse tailscale: default daemon user is root, not runner.
- `e8fd595` — tailscale-relogin: route /etc writes + systemctl through
  `SUDO`.
- `0552cf7` — tailscale-relogin: arm the timer with `OnBootSec` + run once
  at install.
- `9b40c42` — e2e ibox fixes: android clean fastboot + canonical `latest/`,
  podman policy.json + pasta/passt.
- `807bfbb` — tailscale: relogin timer in the toolskit (muse+ibox); delete
  tailscale-watch hook.
