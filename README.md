# toolskit

Setup and machining repo for the fleet and Muse VMs. One entry point provisions a box: toolchains, Tailscale connect, shell rc, `.replit` workflows, beacon loop, and the tour engine.

## Explain

`toolskit` turns a fresh box into a working fleet node. Three machine kinds, one command surface:

- **Replit workspace** (`--machine repl`) — full stack: uv, Node/opencode, Java/Android, download tools, cloudflared, Tailscale connect, Camoufox, Lightpanda, Moli, Tor, Hermes Chromium, llm-wiki, plus the beacon loop and watchdog.
- **Muse VM** (`--machine muse`) — the connect stack: sshd, Tailscale binaries, reverse-tunnel loop, Termix user units, run as an unprivileged service user (`--user runner`).
- **InstaBox VM** (`--machine ibox`) — the Debian/systemd stack: Tailscale, Node, file-manager on :8091, optional OpenSSH lane on :6800, run as guest user `user` (HOME=/data/home).

`install.sh` is the only entry. It detects the machine (`REPL_HOME` set → repl, otherwise muse) or takes `--machine muse|repl|ibox`, then hands off to `platform/repl/profile-repl.sh`, `platform/muse/profile-muse.sh` or `platform/ibox/profile-ibox.sh`. Setup is idempotent — re-runs converge instead of duplicating work. Secrets never live in this repo.

Layout:

```
install.sh            entry — lane dispatcher, --machine muse|repl|ibox
platform/
  muse/               Muse VM profile + payloads (common.sh, hooks/, spaces/)
  repl/               Replit profile + payloads (common.sh, dotreplit.py,
                      nixenv, resolve-libs.sh, generate-closure.sh, ...)
  ibox/               InstaBox profile
  _common/            shared modules: core, connect-tailnet, cli, versions,
                      doctor, fix, cleanup, rc, bin, root, ui_menu
tools/                one installer script per tool: uv, node, 7z, rclone,
                      ffmpeg, cloudflared, tailscale, sshx, tor, ...
                      (file-manager.js lives here too)
scripts/
  tour.py / tour.sh   tour engine: round-robin workspace visits, per-stop
                      verdicts, failure-streak breaker
  box-scan.sh         read-only box limitation scanner (SPECS ->
                      CAPABILITY -> LIMITATION; human summary + JSON
                      box-scan/1). The box-limits skill routes here.
  socks5-probe.py     SOCKS5 reachability probe
tests/
  tool-setup.sh       per-lane install test: install into an isolated
                      root, then the lane's own --doctor line must pass
  tomlkit-provision.sh  fresh-box case: setup provisions its own toml
                      python, the REPLIT_BASHRC pin lands, idempotent
  camofox_e2e.sh, camofox_mcp_check.sh, mcp_stdio_test.py
.github/workflows/ci.yml
                      change-scoped lanes: payload syntax + compile,
                      XDG-absent smoke, tomlkit provisioning, per-tool
                      install matrix (ubuntu / macos / windows)
```

## How it Works

1. **Dispatch.** `install.sh` resolves `--machine` (or auto-detects), then `exec`s the matching profile. The repl profile sources every lane in `tools/` and `platform/_common/` and `platform/_common/cli.sh` runs `main` — on a TTY a bare run opens the interactive pick-menu; explicit targets skip the menu.
2. **Lanes.** Each lane installs one thing and verifies itself: pinned versions, checksum-verified downloads (no `curl|bash` installers), `core.sh` logging/verify primitives shared by both profiles. `doctor.sh` is the read-only toolchain self-check.
3. **Connect.** The connect lane (`platform/_common/connect-tailnet.sh` engine + `connect-tailnet-repl.sh` / `profile-muse.sh`) installs one SSH lane (OpenSSH, or Tailscale SSH with `--ssh`) + the Tailscale stack, connects to the tailnet with the operator-supplied auth key, then starts the cece client detached (deduped by pidfile, never fails the connect) if it is planted at `$HOME/workspace/cece-client.sh`. The muse profile records the service user in `.env` as `RS_SSH_USER` and re-asserts the `/root/.ssh` pointer, logind, and root lingering on every start so units auto-start after a redeploy.
4. **Cece.** The cece client (`cece-client.sh`, cece repo — not toolskit) polls the Cece Worker every 60 s carrying a self-report (node, uptime, tour alive, camofox ok, disk, last verdict), executes received commands and POSTs results. It replaces the retired beacon (tsbeacon/beacon-loop/watchdog), exec-runner, crash-shim and mcp-watchdog (2026-12-04). A workspace stop kills it; the next boot's connect starts it again if planted. The MCP server (`mcp-server.mjs`, port 16810) runs via a Replit workflow instead of a watchdog — the direct no-polling command channel.
5. **`.replit` edits.** Never edit `.replit` with sed — the platform rejects a malformed file and drops the workspace into recovery mode. `platform/repl/dotreplit.py` parses first, edits only the target section's span, re-parses, re-validates, and restores the backup (`FILE.bak-dtr-<epoch>`) if the dotted key set changed outside the intended op. Fleet rule: nothing may come after `[userenv.shared]`.
6. **Tour.** `scripts/tour.sh` is a launcher only (env assembly: nix `LD_LIBRARY_PATH` for the tour venv's greenlet, Python resolution); all logic lives in `scripts/tour.py`. A leader workflow runs it round-robin over its members with per-stop verdicts; 3 consecutive failed stops trigger the breaker.
7. **Tests.** CI runs payload syntax + compile checks, an XDG-absent smoke test, tomlkit provisioning, and the per-tool install matrix on every change.

## What's to Prepare

- A fresh Replit workspace, or a fresh Muse VM. Bash >= 4 (`bash --version`).
- `git` — clone the repo on the target box.
- A Tailscale auth key for the tailnet. The operator creates the stack `.env` (mode `0600`) with `TS_AUTHKEY=<key>`; setup writes a template and stops short of the connect while the key is empty. The key never goes in the repo.
- For a Muse VM connect: the peer that holds the reverse forwards (set via `--peer <name>` or `RS_PEER`; prefer its MagicDNS name — tailnet IPs are ephemeral and must never be pinned). The peer's public key goes in `$SSHDIR/authorized_keys`; this VM's client pubkey (`$SSHDIR/id_ed25519.pub`, printed at the end of setup) goes on the peer's sshd.
- For a Replit box: `SETUP_ROOT` resolves once (`root.sh`) — explicit `$SETUP_ROOT`, recorded root, or platform workspace; an unresolvable root stops the run before anything installs.
- Contact: `skynight137@users.noreply.github.com`.

## Quick Start

```bash
git clone https://github.com/skynight137/toolskit
cd toolskit

# Muse VM: connect stack as the unprivileged service user
bash install.sh --machine muse --user runner --tailscale --connect

# Muse VM: single phases, or read-only status
bash install.sh --machine muse --sshd
bash install.sh --machine muse --tailscale
bash install.sh --machine muse --tor
bash install.sh --machine muse --verify

# Replit box: bare run opens the interactive pick-menu on a TTY
bash install.sh --machine repl

# Replit box: full stack, or Tailscale connect + workflows
bash install.sh --machine repl --all
bash install.sh --machine repl --tailscale --connect --workflow

# Replit box: a single lane, e.g. uv or node
bash install.sh --machine repl --uv
bash install.sh --machine repl --node

# Health of the local stack (doctor lane, read-only)
bash install.sh --doctor

# Guarded .replit edits
python3 platform/repl/dotreplit.py check .replit --role leader
python3 platform/repl/dotreplit.py set-env .replit KEY VALUE
python3 platform/repl/dotreplit.py add-port .replit 8081

# Tour engine (run by the box's own workflow once installed)
bash scripts/tour.sh --browser camofox --machine repl
```

Tests (what CI runs on every change):

```bash
find scripts tools platform tests -name '*.sh' -exec bash -n {} \;
python3 -m py_compile scripts/*.py platform/repl/*.py
SETUP_ROOT=/tmp/ws bash tests/tool-setup.sh --uv "uv:"
SETUP_ROOT=/tmp/ws-tomlkit bash tests/tomlkit-provision.sh
```

## Example live

Operator brings up a fresh Muse VM as a connect target, then a Replit box:

```bash
# 1. On the fresh Muse VM: clone, create the stack .env with the auth key
git clone https://github.com/skynight137/toolskit
cd toolskit
printf 'TS_AUTHKEY=<key>\n' > ~/.ssh/.env && chmod 600 ~/.ssh/.env

# 2. Install the connect stack as runner and connect to the tailnet
bash install.sh --machine muse --user runner --tailscale --connect
#    -> prints the client pubkey; add it to the peer's sshd authorized_keys

# 3. Verify the stack is up (read-only)
bash install.sh --machine muse --verify
#    -> sshd listening, tailscaled up, node connected, reverse loop running

# 4. On a fresh Replit workspace: clone and run the pick-menu
git clone https://github.com/skynight137/toolskit
cd toolskit
bash install.sh --machine repl
#    -> pick the lanes in the menu; the connect lane starts the beacon loop
#       and watchdog detached when tailscaled is up

# 5. Confirm the box is reporting, then guard a .replit change
python3 platform/repl/dotreplit.py check .replit --role leader
python3 platform/repl/dotreplit.py set-env .replit TS_AUTHKEY <key>
#    -> check passes, edit lands, backup FILE.bak-dtr-<epoch> beside .replit
```
