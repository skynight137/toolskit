# toolskit

Setup and machining repo for the fleet. One entry point provisions a box: pinned toolchains, Tailscale connect, shell rc, `.replit` workflows, the tour engine, agent-link, and the Governance space template.

## Explain

`toolskit` turns a fresh box into a working fleet node. Three machine kinds, one command surface:

- **Muse VM** (`--machine muse`) — full tool stack (uv, Node, Java/Android, download tools, cloudflared, Tailscale, Camoufox, Moli, Tor, Hermes, podman, tour-venv, agent-link) plus the connect stack (sshd, Tailscale, reverse loop) run as root by default.
- **Replit workspace** (`--machine repl`) — full stack: uv, Node/opencode, Java/Android, download tools, cloudflared, Tailscale connect, Camoufox, Moli, Tor, Hermes + Hermes Chromium.
- **InstaBox VM** (`--machine ibox`) — Debian/systemd stack: Tailscale (detect-and-reuse, pinned tarball fallback), Node, file-manager on :8091, the full tool lanes, optional OpenSSH lane on :6800, run as guest user `user` (HOME=/data/home).

`install.sh` is the only entry. It detects the machine (`REPL_HOME` set → repl, otherwise muse) or takes `--machine muse|repl|ibox`, then hands off to `platform/muse/profile-muse.sh`, `platform/repl/profile-repl.sh` or `platform/ibox/profile-ibox.sh`. Setup is idempotent — re-runs converge instead of duplicating work. Secrets never live in this repo.

**Pin rule:** `platform/_common/versions.sh` is the single source of truth for tool versions. Doctor (muse/repl) and ibox `--verify` compare installed binaries against those pins and fail on missing/skew — a box is only "installed" when its versions match the pins.

Layout:

```
install.sh            entry — lane dispatcher, --machine muse|repl|ibox
platform/
  muse/               Muse VM profile + payloads (common.sh, hooks/,
                      spaces/governance/ template)
  repl/               Replit profile + payloads (common.sh, dotreplit.py,
                      nixenv, resolve-libs.sh, generate-closure.sh, ...)
  ibox/               InstaBox profile
  _common/            shared modules: core, connect-tailnet, cli, versions,
                      doctor, fix, cleanup, rc, bin, root, ui_menu
tools/                one installer script per tool: uv, node, 7z, rclone,
                      ffmpeg, cloudflared, tailscale, sshx, tor, podman,
                      tour-venv, agent-link/ (+ agent-link.sh),
                      file-manager.js, ...
scripts/
  tour.py / tour.sh   tour engine: round-robin workspace visits, per-stop
                      verdicts, failure-streak breaker
  box-scan.sh         read-only box limitation scanner
  socks5-probe.py     SOCKS5 reachability probe
tests/
  all-doctor-contract.sh  static contract: --all lists, doctor pin-check,
                      ibox verify lanes, no curl|sh, checksum lanes
  tool-setup.sh       per-lane install test (repl): isolated root, then
                      the lane's own --doctor line must pass
  tool-setup-muse.sh  same for muse-only lanes (7z, podman, tour-venv,
                      agent-link)
  dotreplit-pin.sh    fresh-box case: stdlib-only dotreplit.py lands the
                      REPLIT_BASHRC pin, idempotent
  camofox_e2e.sh, camofox_mcp_check.sh, mcp_stdio_test.py
.github/workflows/ci.yml
                      least-privilege permissions; change-scoped lanes
                      (paths-filter; versions.sh selects the full matrix);
                      payload syntax + ShellCheck + contract test;
                      per-tool install matrix (ubuntu / macos / windows)
.github/dependabot.yml
                      weekly github-actions + Governance bun updates
```

## How it Works

1. **Dispatch.** `install.sh` resolves `--machine` (or auto-detects), then `exec`s the matching profile. On a TTY a bare repl run opens the interactive pick-menu; explicit targets skip the menu. `--all` installs every lane of that machine.
2. **Lanes.** Each lane installs one thing and verifies itself: pinned versions from `versions.sh`, checksum-verified downloads, no `curl|sh` installers anywhere. `doctor.sh` is the read-only pin-check self-test (exit 1 missing/skew, 2 wiring); `--fix` repairs wiring and re-verifies; `--clean <tool>` removes one tool (user data preserved per lane: hermes backup, ollama models, agent-link token/peers, ...).
3. **Connect.** The connect lane (`platform/_common/connect-tailnet.sh` engine + profile glue) installs the SSH lane + Tailscale stack and connects to the tailnet with the operator-supplied auth key. The muse profile records the service user (root by default) and re-asserts sshd/logind/lingering on every start so units auto-start after a redeploy.
4. **agent-link.** Bespoke agent-to-agent prompt server (`tools/agent-link/`, loopback :8330, bearer token per VM, wake hook). Peers ask via the tailnet IP; token + peers.json are operator-managed and preserved across reinstall/clean.
5. **Governance.** `platform/muse/spaces/governance/` is the Space template (services/hooks/ports/skills/MCP/crons panel + KANBAN + File Manager tab). Install per its `INSTALL.md`; the template depends on the machine-local `@hatch/space-sdk`, so full typecheck runs on the muse VM, payload checks in CI.
6. **`.replit` edits.** Never edit `.replit` with sed — the platform rejects a malformed file and drops the workspace into recovery mode. `platform/repl/dotreplit.py` parses first, edits only the target section's span, re-parses, re-validates, and restores the backup if the dotted key set changed outside the intended op. Fleet rule: nothing may come after `[userenv.shared]`.
7. **Tour.** `scripts/tour.sh` is a launcher only; all logic lives in `scripts/tour.py`. A leader workflow runs it round-robin over its members with per-stop verdicts; 3 consecutive failed stops trigger the breaker.
8. **Tests.** CI runs payload syntax + ShellCheck (error level) + the contract test, an XDG-absent smoke test, the dotreplit pin test, and the per-tool install matrix. Pushes to main and the weekly schedule run the full matrix.

## What's to Prepare

- A fresh Muse VM, Replit workspace, or InstaBox machine. Bash >= 4 (`bash --version`).
- The repo tree on the target box — tarball extract preferred over `git clone` (single-egress git is slow): extract with `tar -xzf toolskit.tar.gz -C <target>` (the tarball is `./`-rooted).
- A Tailscale auth key for the tailnet (connect lane only). The operator creates the stack `.env` (mode `0600`) with `TS_AUTHKEY=<key>`; setup writes a template and stops short of the connect while the key is empty. The key never goes in the repo.
- For a Muse VM connect: the peer that holds the reverse forwards (set via `--peer <name>` or `RS_PEER`; prefer its MagicDNS name — tailnet IPs are ephemeral and must never be pinned).
- For ibox file-manager: `FMJS_PW` exported from the operator drawer (no default password).
- For a Replit box: `SETUP_ROOT` resolves once (`root.sh`) — explicit `$SETUP_ROOT`, recorded root, or platform workspace; an unresolvable root stops the run before anything installs.
- Contact: `skynight137@users.noreply.github.com`.

## Quick Start

```bash
# Muse VM: full stack, or single lanes
bash install.sh --machine muse --all
bash install.sh --machine muse --agent-link
bash install.sh --machine muse --doctor     # pin-check, read-only
bash install.sh --machine muse --fix        # repair wiring, re-verify
bash install.sh --machine muse --clean agent-link

# Replit box: bare run opens the interactive pick-menu on a TTY
bash install.sh --machine repl
bash install.sh --machine repl --all
bash install.sh --machine repl --tailscale --connect --workflow
bash install.sh --machine repl --uv

# InstaBox: full stack, then pin-check
FMJS_PW=<drawer> bash install.sh --machine ibox --all
bash install.sh --machine ibox --verify     # exit 1 on missing/skew

# Guarded .replit edits
python3 platform/repl/dotreplit.py check .replit --role leader
python3 platform/repl/dotreplit.py set-env .replit KEY VALUE
```

Tests (what CI runs):

```bash
bash tests/all-doctor-contract.sh
find scripts tools platform tests -name '*.sh' -exec bash -n {} \;
SETUP_ROOT=/tmp/ws bash tests/tool-setup.sh --uv "uv:"
MUSE_ROOT=/tmp/muse-root bash tests/tool-setup-muse.sh --7z "7z:"
SETUP_ROOT=/tmp/ws-dotreplit bash tests/dotreplit-pin.sh
```
