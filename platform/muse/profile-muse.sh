#!/usr/bin/env bash
# profile-muse.sh — stand up the remote-access stack on a FRESH Muse VM
# (the muse-test pattern: a second Muse instance you can redeploy freely
# and use as an end-to-end connect target, the way repl-test serves Replit).
#
# What it installs (all inside the persistent tree):
#   ~/.ssh/                     canonical ssh store + sshd stack + configs
#                               (fresh installs — the OFFICIAL location,
#                               a real directory; a box whose stack tree
#                               already lives at <ws>/.ssh keeps that
#                               path — see the SSHDIR resolution below)
#   $SSHDIR/reverse/            reverse-tunnel client config + loop state
#   ~/.local/bin/               tailscale / tailscaled + tool binaries
#                               (fresh installs, FLAT — no bin/ subdir;
#                               a box already running from
#                               <ws>/.local/bin keeps that path —
#                               see the BINDIR resolution below)
#   ${XDG_STATE_HOME:-~/.local/state}/tailscale
#                               daemon state/socket + hosts override
#                               (fresh installs — state follows
#                               XDG_STATE_HOME; a box whose node state
#                               already lives at
#                               <ws>/.local/share/tailscale keeps that
#                               path — see the TSDIR resolution below)
#   ~/.bashrc                   shared env (XDG + MUSE_HOME + PATH;
#                               written into the managed block — the old
#                               ~/.config/stack/env.sh layer is deprecated
#                               and migrated away, see below)
#   /root/.ssh                  symlink -> $SSHDIR (root's passwd home is
#                               /root, so tooling that resolves ~ via
#                               passwd needs the pointer). Legacy boxes
#                               also get ~/.ssh as a symlink -> <ws>/.ssh;
#                               a fresh box's ~/.ssh IS the store.
#   Termix user units (when installed under ~/.config/systemd/user/):
#                               the connect re-asserts the /root pointer,
#                               logind, and root lingering on every
#                               start, so the units auto-start after a
#                               redeploy (see reassert_termix_user_units).
#
# Usage (mirrors the replit setup's shape: phase flags + an interactive
# menu, instead of one monolith that beelines to the connect):
#   bash install.sh                     full setup; on a TTY, opens the menu
#   bash install.sh --menu              interactive phase picker (arrow keys)
#   bash install.sh --sshd              sshd stack only (users, openssh, keys,
#                                     configs)
#   bash install.sh --tailscale         tailscale binaries only
#   bash install.sh --tor               Tor browser (expert bundle + CDP driver:
#                                     daemon SOCKS 127.0.0.1:9050, tor-browser
#                                     drives headless Chromium through it;
#                                     no keeper — the daemon starts on demand)
#   bash install.sh --connect              start the stack and connect to the tailnet
#                                     (implies --sshd/--tailscale when their
#                                     outputs are missing)
#   bash install.sh --connect --ssh       as above, plus enable Tailscale SSH
#                                     (\`tailscale set --ssh\`) on the node
#   bash install.sh --verify            read-only status
#   bash install.sh --all               install every tool
#   bash install.sh --clean <tool>      remove one tool (binaries + payload
#                                     + wiring); --clean all wipes all
#   bash install.sh --help              print usage
#   bash install.sh --start-sshd        start the connect sshd (only if down)
#   bash install.sh --start-ts          start the node (only if down) + connect
#   bash install.sh --loop              run the reverse loop (hop; foreground)
#   bash install.sh --check-reverse     probe the forward from the peer
#   bash install.sh [--peer <ip>] ...   peer = reverse-forward holder
#   bash install.sh [--user <name>] ... stack service user: the user the connect
#                                     sshd runs as and accepts logins for,
#                                     and the tailscaled run-user. Env
#                                     RS_SSH_USER sets it too; the flag
#                                     wins. Default: root (setup prints a
#                                     warning — root sessions can read the
#                                     stack .env and client key). The
#                                     fleet-proven isolated choice is
#                                     --user runner. The install-time
#                                     choice is recorded in .env as
#                                     RS_SSH_USER; the runtime verbs read
#                                     the same flag/env, flag wins.
#
# Secrets never live in this repo: the operator creates $SSHDIR/.env
# (mode 600) with TS_AUTHKEY=<key for the tailnet> — setup writes
# a template and stops short of the connect while the key is empty.
# The peer (set via --peer or RS_PEER; prefer its MagicDNS name — tailnet
# IPs are ephemeral and must never be pinned) is the machine that will
# hold the reverse forwards; its public key must be added to
# $SSHDIR/authorized_keys and this VM's client pubkey
# ($SSHDIR/id_ed25519.pub, printed at the end) to the peer's sshd.
set -euo pipefail

# XDG roots (muse layout — HOME-based, mirroring the platform's guest.env).
# Every tool lane keys off these; they must end set before common-muse.sh
# is sourced. A pre-set value wins (operator/platform override); otherwise
# the HOME fallback applies. $WORKSPACE is never an XDG root on muse.
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
XDG_BIN_HOME="${XDG_BIN_HOME:-$HOME/.local/bin}"
export XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_BIN_HOME
REPLIT_MODE=false
WORKSPACE="$HOME/workspace"
WS="$WORKSPACE"
# Shell target for the toolchain block (rc writer). MUSE_ENV_FILE lets the
# test harness point wiring at a scratch env file.
# On muse the rc IS ~/.bashrc — writable here, unlike Replit, where
# ~/.bashrc is not directly editable and ~/.config/bashrc is the target
# instead (that box's ~/.bashrc loads it when present). The old
# ~/.config/stack/env.sh layer is deprecated (2026-11-21): setup no
# longer writes it, and the migration below moves a live copy's lines
# into ~/.bashrc once, then moves the file aside.
BASHRC="${MUSE_ENV_FILE:-$HOME/.bashrc}"
# Snapshot the environment (name → value) BEFORE the script assigns or
# exports anything — input to the rc writer's no-shadowing rule. Values
# matter, not names: our own previous managed block comes back through the
# inherited env on re-runs and must be re-emitted, not mistaken for
# operator choices.
declare -A _PRESET_ENV=()
while IFS= read -r _env_name; do
  [[ "$_env_name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && _PRESET_ENV["$_env_name"]="${!_env_name}"
done < <(compgen -e)

PEER="${RS_PEER:-}" VERIFY=0
SSH_USER="${RS_SSH_USER:-root}"
DO_SSHD=0 DO_TAILSCALE=0 DO_CONNECT=0 DO_MENU=0 SELECTED=0
DO_TOR=0
DO_AGENT_LINK=0
DO_START_SSHD=0 DO_START_TS=0 DO_LOOP=0 DO_CHECK_REVERSE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --peer) PEER=$2; shift 2 ;;
    --user) SSH_USER=$2; shift 2 ;;
    --verify) VERIFY=1; shift ;;
    --sshd) DO_SSHD=1; SELECTED=1; shift ;;
    # Tool flags (same names as the repl parser): install the lane, then
    # run muse_main before the connect phases. --tailscale here means the
    # tailscale LANE (binaries); the connect phase (DO_TAILSCALE, set by the
    # menu / --connect implication) delegates to the same lane.
    -n|--node) INSTALL_NODE=true; SELECTED=1; shift ;;
    -oc|--opencode) INSTALL_OPENCODE=true; SELECTED=1; shift ;;
    -ol|--ollama) INSTALL_OLLAMA=true; SELECTED=1; shift ;;
    -cl|--claude) INSTALL_CLAUDE=true; SELECTED=1; shift ;;
    -ha|--hermes) INSTALL_HERMES=true; INSTALL_UV=true; SELECTED=1; shift ;;
    --uv) INSTALL_UV=true; SELECTED=1; shift ;;
    -r|--rclone) INSTALL_RCLONE=true; SELECTED=1; shift ;;
    -q|--qbt|--qbittorrent) INSTALL_QBT=true; SELECTED=1; shift ;;
    -a2|--aria2|--aria2c) INSTALL_ARIA2=true; SELECTED=1; shift ;;
    -f|--ffmpeg) INSTALL_FFMPEG=true; SELECTED=1; shift ;;
    --7z) INSTALL_7Z=true; SELECTED=1; shift ;;
    -cf|--cloudflared) INSTALL_CLOUDFLARED=true; SELECTED=1; shift ;;
    -ts|--tailscale) INSTALL_TAILSCALE=true; SELECTED=1; shift ;;
    -sx|--sshx) INSTALL_SSHX=true; SELECTED=1; shift ;;
    -pd|--podman) INSTALL_PODMAN=true; SELECTED=1; shift ;;
    -j|--java) INSTALL_JAVA=true; SELECTED=1; shift ;;
    -at|--android-tools) INSTALL_ANDROID=true; SELECTED=1; shift ;;
    -m|--moli) INSTALL_MOLI=true; SELECTED=1; shift ;;
    -cx|--camofox) INSTALL_CAMOFOX=true; SELECTED=1; shift ;;
    --tour-venv) INSTALL_TOUR_VENV=true; SELECTED=1; shift ;;
    --all) INSTALL_ALL=true; SELECTED=1; shift ;;
    -c|--clean)
      CLEAN=true
      # Optional target: 'all' (or --all) = full wipe, a tool name =
      # single tool. No target (bare --clean) leaves CLEAN_TARGET empty
      # and the dispatch below rejects it (no pick-menu on muse).
      # NOTE: the parser runs before core.sh is sourced, so errors here
      # use echo + exit 2, not die.
      if [[ $# -gt 1 ]]; then
        case "$2" in
          all|--all) CLEAN_TARGET="all"; shift 2 ;;
          -y|--yes) shift ;;
          -*) echo "--clean takes 'all' or a tool target: use '--clean <target> <flags>' (got '$2' after --clean)" >&2; exit 2 ;;
          *) CLEAN_TARGET="$2"; shift 2 ;;
        esac
      else
        shift
      fi
      ;;
    -y|--yes) YES=true; shift ;;
    --help)
      cat <<'USAGE'
Usage (muse — remote-access stack + tools):
  bash install.sh --machine muse [--user <name>] [--peer <ip>]
  bash install.sh --machine muse --sshd | --tailscale | --connect [--ssh]
  bash install.sh --machine muse --node | --uv | --opencode | --ollama |
      --claude | --hermes | --rclone | --qbt | --aria2 | --ffmpeg | --7z |
      --cloudflared | --tailscale | --sshx | --podman | --java |
      --android-tools | --moli | --camofox | --tour-venv | --tor | --agent-link
  bash install.sh --machine muse --all
  bash install.sh --machine muse --clean <tool> | --clean all
  bash install.sh --machine muse --verify | --doctor | --fix | --menu |
      --start-sshd | --start-ts | --loop | --check-reverse
  --all         install every tool
  --clean <tool> remove one tool (binaries + payload + wiring).
                Valid targets: all, android-tools, java, uv, node, oc,
                opencode, ollama, claude, hermes, camofox, moli,
                hermes-chromium, rclone, qbt, aria2, ffmpeg, cloudflared,
                tailscale, sshx, 7z, podman, tour-venv, tor, agent-link. Bare --clean needs
                an explicit target (no pick-menu on muse).
  --clean all   wipe the entire toolchain. Same as --clean --all.
USAGE
      exit 0
      ;;
    --doctor) DOCTOR=true; SELECTED=1; shift ;;
    --fix) FIX=true; SELECTED=1; shift ;;
    --tor) DO_TOR=1; SELECTED=1; shift ;;
    --agent-link) DO_AGENT_LINK=1; SELECTED=1; shift ;;
    --connect) DO_CONNECT=1; SELECTED=1; shift ;;
    --ssh) TS_SSH=true; SELECTED=1; shift ;;
    --menu) DO_MENU=1; shift ;;
    --start-sshd) DO_START_SSHD=1; SELECTED=1; shift ;;
    --start-ts) DO_START_TS=1; SELECTED=1; shift ;;
    --loop) DO_LOOP=1; SELECTED=1; shift ;;
    --check-reverse) DO_CHECK_REVERSE=1; SELECTED=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
# Shared primitives (logging, verify_sha256, tailscale_asset_name)
# live in platform/_common/core.sh — one copy for both setups (shared
# setup refactor, S2). This script runs from a clone of the repo;
# the SKILL.md payload flow fetches this file's sibling with it.
_SETUP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$_SETUP_DIR/../.." && pwd)"
_COMMON_DIR="$REPO_ROOT/platform/_common"
_TOOLS_DIR="$REPO_ROOT/tools"
MUSE_PAYLOAD_DIR="$_SETUP_DIR"  # muse payloads (common.sh, hooks/) — same dir as this profile now
SETUP_ENTRY="$REPO_ROOT/install.sh"  # the unified entry (install.sh); _SETUP_DIR is unset below, this stays
SCRIPTS_DIR="$REPO_ROOT/scripts"  # tour.sh lives here; moli.sh references it in its ready message
# Source order matters only for the top-level setup each module runs at
# source time (common-muse initialises env/paths/registry first; the lanes
# only define install_* functions). cli.sh is NOT sourced under muse —
# muse_main (platform/muse/common.sh) is the tool dispatcher.
source "$_COMMON_DIR/core.sh"
source "$_COMMON_DIR/versions.sh"  # shared pins (one source of truth for repl + muse)
source "$_SETUP_DIR/common.sh"  # muse-only env/paths/wiring (not loaded under repl)
source "$_COMMON_DIR/bin.sh"
source "$_COMMON_DIR/rc.sh"  # writers only under muse (replit writers early-return)
source "$_COMMON_DIR/fix.sh"  # _parse_shell_init (the doctor's hermes shell_init check needs it; repl sources it too)
source "$_COMMON_DIR/root.sh"  # install manifest (manifest_sweep, used by clean)
source "$_COMMON_DIR/cleanup.sh"  # per-tool cleanup (--clean)
source "$_COMMON_DIR/tailscale-relogin.sh"  # install_tailscale_relogin (muse + ibox)
source "$_COMMON_DIR/doctor.sh"
source "$_TOOLS_DIR/uv.sh"
source "$_TOOLS_DIR/node.sh"
source "$_TOOLS_DIR/opencode.sh"
source "$_TOOLS_DIR/ollama.sh"
source "$_TOOLS_DIR/claude.sh"
source "$_TOOLS_DIR/hermes.sh"
source "$_TOOLS_DIR/hermes_chromium.sh"  # clean_hermes_chromium (clean() calls it; without this the function is undefined on muse — repl already sources it)
source "$_TOOLS_DIR/rclone.sh"
source "$_TOOLS_DIR/qbittorrent.sh"
source "$_TOOLS_DIR/aria2c.sh"
source "$_TOOLS_DIR/ffmpeg.sh"
source "$_TOOLS_DIR/7z.sh"
source "$_TOOLS_DIR/cloudflared.sh"
source "$_TOOLS_DIR/tailscale.sh"
source "$_TOOLS_DIR/sshx.sh"
source "$_TOOLS_DIR/podman.sh"
source "$_TOOLS_DIR/tour-venv.sh"  # install_tour_venv (tour-owned Playwright venv)
# JAVA_HOME guard (same as the ibox profile): install_java replaces its
# JDK home wholesale (rm -rf), so a preset pointing outside the managed
# tree (e.g. a system JDK) must never be inherited. Keep a preset only
# when it already points inside $HOME; otherwise force the toolkit home.
case "${JAVA_HOME:-}" in
  "$HOME"/*) ;;
  *) JAVA_HOME="$XDG_DATA_HOME/java" ;;
esac
# Android SDK home (same shape as the repl profile).
SDK="${SDK:-$XDG_DATA_HOME/android-sdk}"
ANDROID_HOME="${ANDROID_HOME:-$SDK}"
source "$_TOOLS_DIR/java.sh"  # install_java (Temurin JDK, JAVA_MAJOR)
source "$_TOOLS_DIR/android.sh"  # install_android_tools (needs java.sh + $WORKSPACE + $SDK)
source "$_TOOLS_DIR/moli.sh"  # install_moli (Moli headless browser, $MOLI_VERSION)
source "$_TOOLS_DIR/camofox.sh"  # install_camofox (Camofox headless browser, $CAMOFOX_VERSION; also defines CAMOUFOX_INSTALL_DIR for the doctor)
SETUP_LIB_DIR="$_TOOLS_DIR"
# Tor browser lane (dual-profile module — core.sh helpers only, so it loads
# here too). Sourced unconditionally; --tor calls install_tor.
if [[ -f "$_TOOLS_DIR/tor.sh" ]]; then
  source "$_TOOLS_DIR/tor.sh"
fi
# agent-link lane (bespoke agent-to-agent POST /prompt + SSE; not ACP —
# see tools/agent-link/README.md). Sourced unconditionally; --agent-link
# calls install_agent_link.
if [[ -f "$_TOOLS_DIR/agent-link.sh" ]]; then
  source "$_TOOLS_DIR/agent-link.sh"
fi
unset _SETUP_DIR
# The stack tree's home: fresh installs use the OFFICIAL location,
# ~/.ssh, as a REAL directory — the path standard tooling (ssh, git
# signing) resolves via passwd/$HOME with no shim in between.
# Install-location stickiness, same shape as BINDIR below: a box
# whose tree already lives at the legacy workspace path
# (~/workspace/.ssh — the Replit-layout carry-over) KEEPS it —
# silently relocating a working stack would churn every generated
# config's absolute paths and the paths approvals are keyed by.
# RS_SSH_DIR (process env, or recorded in a stack .env) overrides
# both — it is also the deliberate-migration path: set it, re-run
# the phases to render into the new tree, then retire the old one.
LEGACY_SSHDIR="$WS/.ssh"
_ssh_dir_env=""
for _cand in "$LEGACY_SSHDIR/.env" "$HOME/.ssh/.env"; do
  if [[ -z "$_ssh_dir_env" ]]; then
    _v="$(grep -E '^RS_SSH_DIR=' "$_cand" 2>/dev/null | tail -1 | cut -d= -f2- || true)"
    [[ -n "$_v" ]] && _ssh_dir_env="$_v"
  fi
done
if [[ -n "${RS_SSH_DIR:-}" ]]; then
  SSHDIR="$RS_SSH_DIR"
elif [[ -n "$_ssh_dir_env" ]]; then
  SSHDIR="$_ssh_dir_env"
elif [[ -f "$LEGACY_SSHDIR/sshd_config" || -f "$LEGACY_SSHDIR/.env" ]]; then
  SSHDIR="$LEGACY_SSHDIR"
else
  SSHDIR="$HOME/.ssh"
fi
unset _ssh_dir_env _cand _v
# clean_tailscale's store (the :6800 OpenSSH lane). Follows the SSHDIR
# adoption above — the legacy $WS/.ssh store, when adopted, is the lane
# clean must remove, not $HOME/.ssh. Without these, --clean tailscale /
# --clean all aborts on the bare $RS_DIR / $RS_PORT in cleanup.sh under
# set -u (same class as the ibox OPENCODE_CONFIG_DIR abort, 2026-12-08).
# Muse's lane is a bare process (start_sshd), not a unit — SSHD_UNIT
# stays unset here, so clean_tailscale takes the pid/pkill path.
RS_DIR="${RS_DIR:-$SSHDIR}"
RS_PORT="${RS_PORT:-6800}"
# Tool binaries live in $HOME/.local/bin — the fleet's settled layout
# (binaries -> ~/.local/bin, FLAT, no bin/ subdir; this is also
# XDG_BIN_HOME, the single PATH entry the lanes install into).
# Install-location stickiness: egress approvals are keyed by binary
# path, so a box already running tailscale from the legacy bin dir
# (~/workspace/.local/bin) keeps using it — silently relocating a live
# stack would re-mint approval cards and strand its state for no gain.
# Only a fresh install (no tailscaled in the legacy dir) lands in
# ~/.local/bin. RS_TS_BIN_DIR (process env, or the stack .env) overrides
# both — it is also the deliberate-migration path: set it, let
# phase_tailscale install there, then retire the legacy copy.
LEGACY_BINDIR="$WS/.local/bin"
_ts_bin_dir_env="$(grep -E '^RS_TS_BIN_DIR=' "$SSHDIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true)"
if [[ -n "${RS_TS_BIN_DIR:-}" ]]; then
  BINDIR="$RS_TS_BIN_DIR"
elif [[ -n "$_ts_bin_dir_env" ]]; then
  BINDIR="$_ts_bin_dir_env"
elif [[ -x "$LEGACY_BINDIR/tailscaled" ]]; then
  BINDIR="$LEGACY_BINDIR"
else
  BINDIR="$HOME/.local/bin"
fi
unset _ts_bin_dir_env
# The daemon's state dir is runtime state, so it follows the XDG
# state home — NOT the workspace: a fresh install lands in
# ${XDG_STATE_HOME:-~/.local/state}/tailscale (the platform's
# guest.env already sets XDG_STATE_HOME=~/.local/state, persistent).
# Single canonical location (bare, no /state/ subdir) on every node —
# the legacy workspace path (~/workspace/.local/share/tailscale) is
# retired; a box still holding state there must be migrated by hand
# (stop daemon, move the state dir, restart). RS_TS_STATE_DIR
# (process env, or the stack .env) overrides the default — it is also
# the deliberate-migration path.
_ts_state_dir_env="$(grep -E '^RS_TS_STATE_DIR=' "$SSHDIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true)"
if [[ -n "${RS_TS_STATE_DIR:-}" ]]; then
  TSDIR="$RS_TS_STATE_DIR"
elif [[ -n "$_ts_state_dir_env" ]]; then
  TSDIR="$_ts_state_dir_env"
else
  TSDIR="${XDG_STATE_HOME:-$HOME/.local/state}/tailscale"
fi
unset _ts_state_dir_env
REVDIR="$SSHDIR/reverse"
LOGDIR="$WS/logs"
# The tailscale lane reads these; pin them to the profile's resolved dirs
# (the state file IS the node's identity — the profile owns this resolution).
TS_STATE_DIR="$TSDIR"
TS_SOCKET="$TSDIR/tailscaled.sock"
TS_LOG="$LOGDIR/tailscaled.log"
CLEANENV=(env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy)

say() { printf '\n== %s ==\n' "$*"; }

# ── Stack service user (--user / RS_SSH_USER; flag wins; default root) ──
# Governs THIS box's stack identity only: the connect sshd's run/login user,
# the service home, the tailscaled run-user, and where the sshd-injected
# session-environment file lives. Peer-side literals (runner@<peer>,
# User runner in the peer configs) are the PEER's platform user and are
# deliberately NOT parameterized.
[[ "$SSH_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "invalid --user value: $SSH_USER" >&2; exit 2; }
if [[ "$SSH_USER" == root ]]; then
  SVC_HOME=/root
  SVC_PERMIT_ROOT_LOGIN=prohibit-password
  # Root's passwd home is /root (ephemeral), but /root/.ssh is a symlink
  # into $SSHDIR, so the environment file sshd reads for root physically
  # persists at $SSHDIR/environment.
  SVC_ENV_FILE="$SSHDIR/environment"
else
  SVC_HOME="$SSHDIR/home"
  SVC_PERMIT_ROOT_LOGIN=no
  SVC_ENV_FILE="$SVC_HOME/.ssh/environment"
fi
# Run a command as the service user (directly when it is root: setup and
# the generated launchers already run as root).
svc_run() {
  if [[ "$SSH_USER" == root ]]; then "$@"; else runuser -u "$SSH_USER" -- "$@"; fi
}

# ── Runtime verbs ───────────────────────────────────────────────────
# The stack is STARTED by this script's own verbs (--start-sshd,
# --start-ts, --loop, --check-reverse), replit-style: no launcher code
# is generated into the ssh store. Only DATA is generated (sshd_config,
# ssh client configs, the session-environment file, .env). Per-box
# values come from the flags and .env at run time, so there is no
# generated copy to drift from this source.
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
SELF_DIR="$(dirname "$SELF")"

revport() { local p; p="$(grep -E '^RS_REVERSE_PORT=' "$SSHDIR/.env" 2>/dev/null | tail -1 | cut -d= -f2 || true)"; echo "${p:-16801}"; }
revpeer() { local p; p="$(grep -E '^RS_REVERSE_PEER=' "$SSHDIR/.env" 2>/dev/null | tail -1 | cut -d= -f2 || true)"; echo "${p:-$PEER}"; }

# reverse-alloc — claim a reverse-forward port on the peer when
# RS_REVERSE_PORT=auto. The claim IS the bind: the probe ssh registers
# the forward with ExitOnForwardFailure and runs `true`; exit 0 means
# the port was ours for that session. A passive "is it free?" check
# would race — two claimants can both SEE a port free, they cannot
# both BIND it; the peer's sshd is the arbiter. "forwarding failed"
# advances to the next candidate; any other failure retries the SAME
# candidate (peer or network not ready — burning the range would help
# nobody). Args: $1=SSHDIR $2=PEER $3=LOG; transport ssh args follow.
# Prints the claimed port on stdout; the caller pins it into .env.
alloc_claim_port() {
  local sshdir=$1 peer=$2 log=$3; shift 3
  local cand=16801 out rc
  while [ $cand -le 16899 ]; do
    out=$(env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
      ssh -R 127.0.0.1:$cand:127.0.0.1:6800 \
      -p 6800 -i "$sshdir/id_ed25519" -o IdentitiesOnly=yes \
      -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
      -o ExitOnForwardFailure=yes -o ConnectTimeout=20 \
      "$@" \
      runner@$peer true 2>&1); rc=$?
    if [ $rc -eq 0 ]; then echo $cand; return 0; fi
    case "$out" in
      *"forwarding failed"*) cand=$((cand+1));;
      *) echo "[alloc] candidate $cand transient failure (rc=$rc), retrying same port" >>"$log"; sleep 15;;
    esac
  done
  return 1
}

# reassert_termix_user_units — restore the Termix user-manager stack
# after a redeploy (proven by redeploy #15, 2026-11-13 01:01 WIB):
# the Termix units live as USER units under $HOME/.config/systemd/user/
# (files survive — they are under ~), but three things do NOT survive:
#   (1) the /root/.config/systemd/user symlink (root's user manager
#       reads HOME=/root from passwd, not the runtime $HOME),
#   (2) systemd-logind (is-enabled static is NOT auto-start at boot;
#       nothing pulls it in here, so it is inactive after a boot),
#   (3) the linger flag in /var/lib/systemd/linger (outside ~).
# Without all three, user@0 never starts and the enabled Termix units
# stay down (8080: 000). Re-asserting all three lets the units
# auto-start on their own via default.target.wants — no manual start.
# Guarded: no-op when the Termix user units are not installed
# (other Muse VMs never migrated), and never fatal to the connect.
reassert_termix_user_units() {
  local user_units="$HOME/.config/systemd/user"
  [[ -f "$user_units/termix-backend.service" ]] || return 0
  command -v systemctl >/dev/null 2>&1 || return 0
  command -v loginctl >/dev/null 2>&1 || return 0
  # (1) the /root pointer: only touch it when it is a symlink or
  # absent — a real directory there would be a divergent copy, not
  # ours to delete.
  if [[ "$(readlink /root/.config/systemd/user 2>/dev/null)" != "$user_units" ]]; then
    if [[ -L /root/.config/systemd/user || ! -e /root/.config/systemd/user ]]; then
      mkdir -p /root/.config/systemd
      rm -f /root/.config/systemd/user
      ln -s "$user_units" /root/.config/systemd/user
    else
      echo "[termix] /root/.config/systemd/user is a real directory, leaving it alone" >&2
    fi
  fi
  # (2) logind must be running before linger can be enabled.
  systemctl start systemd-logind 2>/dev/null || true
  # (3) lingering starts user@0 immediately and at every boot after;
  # the enabled user units then start on their own.
  loginctl enable-linger root 2>/dev/null || true
  # (3b) assert the enable took: a silent failure here leaves user@0 down
  # after the next boot with no signal (the 2026-11-20 linger outage:
  # runtime fixed by hand, repo never asserted it). Non-fatal to the
  # connect — the caller swallows the status — but the message is the
  # signal, and the stack-watch heal notices it.
  if ! loginctl show-user root --property=Linger 2>/dev/null | grep -q '^Linger=yes$'; then
    echo "[termix] ASSERT FAILED: linger NOT enabled for root after enable-linger (user@0 will not auto-start)" >&2
    return 1
  fi
  return 0
}

start_sshd() {
  # (Re)start the connect sshd as $SSH_USER on 6800. Run as root after a
  # redeploy: /etc/passwd + /run + /root/.ssh are ephemeral; everything
  # else persists. Start-only-if-down; the permission end state is
  # re-asserted on every call (without it, both test boxes needed
  # manual permission surgery before sshd would start).
  # Only when the service user is root: the link exists so root sshd sessions
  # (authorized_keys + session-environment file) resolve into the store.
  # With a non-root service user nothing reads /root/.ssh, so do not create it.
  if [[ "$SSH_USER" == root && "$(readlink /root/.ssh 2>/dev/null)" != "$SSHDIR" ]]; then rm -rf /root/.ssh; ln -s "$SSHDIR" /root/.ssh; fi
  # One-home migration (2026-11-23): the .muse bundle is gone — the
  # worker lives at $HOME with user units, so no /root/.muse link is
  # created any more. Only remove a link whose target is already gone.
  if [[ -L /root/.muse && ! -e /root/.muse ]]; then rm -f /root/.muse; fi
  # Termix user units (when installed): re-assert the three ephemeral
  # pieces the redeploy wipes, so the units auto-start with user@0.
  reassert_termix_user_units || true
  chmod o+x "$HOME" "$WS"
  # The store root itself needs the same guarantee, and opening its
  # ancestors is not enough: on a fresh box the store IS ~/.ssh, and
  # the service user must traverse INTO it to reach rootfs/ (the sshd
  # binary) and the sshd files (config + host key), flat in it. Nothing pins the
  # root's creation mode — mkdir inherits the caller's umask (770
  # under the agent shells' 007, 700 under 077; both shut for a
  # non-root service user when the dir is root-owned) — so re-assert
  # traverse on every start, like the other end states below. o+x
  # only: traverse, never readability.
  [[ -d "$SSHDIR" ]] && chmod o+x "$SSHDIR"
  if [[ "$SSH_USER" != root ]]; then
    id "$SSH_USER" >/dev/null 2>&1 || useradd -d "$SVC_HOME" -s /bin/bash "$SSH_USER"
  fi
  getent passwd sshd >/dev/null 2>&1 || useradd -r -d /run/sshd -s /usr/sbin/nologin sshd
  mkdir -p /run/sshd && chmod 755 /run/sshd
  mkdir -p "$LOGDIR"
  # The sshd files live flat in $SSHDIR, pinned 600 and service-user-owned
  # (pid write, host key, config, authorized_keys — sshd as owner; setup
  # runs as root and is unaffected). $SSHDIR itself stays o+x (traverse
  # only) — it also holds the client key, .env and rootfs/, so it is not
  # pinned shut. The 600s are what matter: they replace the 777 of the
  # 2026-11-02 idmapped-mount workaround (integrity hole, found 2026-11-07).
  if [[ "$SSH_USER" != root ]]; then
    chown "$SSH_USER:$SSH_USER" "$SVC_HOME" 2>/dev/null || true; chmod 755 "$SVC_HOME"
    if [[ -f "$SSHDIR/ssh_host_ed25519_key" ]]; then
      chown "$SSH_USER:$SSH_USER" "$SSHDIR/ssh_host_ed25519_key" 2>/dev/null || true; chmod 600 "$SSHDIR/ssh_host_ed25519_key" 2>/dev/null || true
    fi
  else
    if [[ -f "$SSHDIR/ssh_host_ed25519_key" ]]; then
      chown root:root "$SSHDIR/ssh_host_ed25519_key" 2>/dev/null || true; chmod 600 "$SSHDIR/ssh_host_ed25519_key" 2>/dev/null || true
    fi
  fi
  chown "$SSH_USER:$SSH_USER" "$SSHDIR/authorized_keys" 2>/dev/null || true; chmod 600 "$SSHDIR/authorized_keys" 2>/dev/null || true
  chown "$SSH_USER:$SSH_USER" "$SSHDIR/sshd_config" 2>/dev/null || true; chmod 600 "$SSHDIR/sshd_config" 2>/dev/null || true
  if [[ "$SSH_USER" != root ]]; then
    chown "$SSH_USER:$SSH_USER" "$SVC_HOME/.ssh/environment" 2>/dev/null || true; chmod 600 "$SVC_HOME/.ssh/environment" 2>/dev/null || true
    if [[ -f "$SSHDIR/ssh_host_ed25519_key" ]]; then
      runuser -u "$SSH_USER" -- test -r "$SSHDIR/ssh_host_ed25519_key" 2>/dev/null || { chown "$SSH_USER:$SSH_USER" "$SSHDIR/ssh_host_ed25519_key"; chmod 600 "$SSHDIR/ssh_host_ed25519_key"; }
    fi
  else
    chown root:root "$SSHDIR/environment" 2>/dev/null || true; chmod 600 "$SSHDIR/environment" 2>/dev/null || true
  fi
  if [[ -f "$SSHDIR/sshd.pid" ]] && kill -0 "$(cat "$SSHDIR/sshd.pid")" 2>/dev/null; then
    echo "sshd already running (pid $(cat "$SSHDIR/sshd.pid"))"; return 0
  fi
  if [[ "$SSH_USER" != root ]]; then
    runuser -u "$SSH_USER" -- bash -c \
      "setsid $SSHDIR/rootfs/usr/sbin/sshd -f $SSHDIR/sshd_config -E $LOGDIR/sshd.log </dev/null >/dev/null 2>&1 & disown"
  else
    bash -c \
      "setsid $SSHDIR/rootfs/usr/sbin/sshd -f $SSHDIR/sshd_config -E $LOGDIR/sshd.log </dev/null >/dev/null 2>&1 & disown"
  fi
  local _up=0
  for _ in $(seq 1 10); do
    if timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/6800; IFS= read -r -t 1 l <&3; echo "$l"' 2>/dev/null; then _up=1; break; fi
    sleep 1
  done
  if [[ "$_up" -eq 0 ]]; then
    # The launch above discards ALL of sshd's output, so a failed
    # start is otherwise invisible — the connect would "succeed" with
    # no sshd listening. Name the log and the usual cause instead of
    # returning silently. (Warning only: exit behavior unchanged.)
    echo "WARNING: sshd is not answering on port 6800 — the launch failed. Common cause: $SSH_USER cannot traverse into $SSHDIR or read the host key in $SSHDIR. See $LOGDIR/sshd.log"
  fi
}

# Write the tailscaled system unit (idempotent) and enable it, so the
# daemon is supervised by systemd instead of the hook (user decision
# 2026-12-08: unit instead of hooks; proven on the fresh VM and on
# muse-hop — kill -> restart in ~6 s, same IP). Runs as ROOT (toolkit
# default, Xi 2026-12-08 — the fresh VM's unit ran as root via user@0
# with no User= directive, and Xi chose that over the kit's old
# runner default). The CLI runs as root too (no runuser wrapper —
# the daemon's socket is root-owned). /etc is wiped on redeploy, so
# User unit (muse-kon style, 2026-12-08): the daemon runs under root's
# user manager (user@0) from the persistent ~/.config/systemd/user/
# path, so it survives redeploys and the keeper restores it with the
# other user units — no /etc unit, no keeper step, no master copy.
# A user unit has no User= line (it runs as the manager's user = root).
# --connect (re)installs the unit every run. NOTE: regenerating the unit
# does NOT restart an already-running daemon — a change needs an explicit
# `systemctl --user restart tailscaled.service` to take effect.
install_tailscaled_unit() {
  local unit_dir="$HOME/.config/systemd/user"
  mkdir -p "$unit_dir" "$unit_dir/default.target.wants"
  cat > "$unit_dir/tailscaled.service" <<EOF
[Unit]
Description=Tailscale daemon (muse node, userspace networking)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
UnsetEnvironment=HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy NO_PROXY no_proxy
ExecStartPre=/bin/rm -f $sock
ExecStart=$BINDIR/tailscaled --tun=userspace-networking --socks5-server=127.0.0.1:1055 --outbound-http-proxy-listen=127.0.0.1:1055 --state=$TSDIR/tailscaled.state --statedir=$TSDIR --socket=$sock
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  # Enable via symlink (no manager needed); the keeper + user@0 start
  # it on boot/redeploy even if the manager is not up yet.
  ln -sfn "$unit_dir/tailscaled.service" "$unit_dir/default.target.wants/tailscaled.service"
  # Best-effort start now: ensure user@0 is up, then reload + start.
  # If the manager is not up yet the keeper picks the unit up (it is
  # already enabled); --connect must not fail on this.
  export XDG_RUNTIME_DIR=/run/user/0
  systemctl start user@0.service 2>/dev/null || true
  for _ in 1 2 3 4 5; do [ -S /run/user/0/bus ] && break; sleep 1; done
  if [ -S /run/user/0/bus ]; then
    systemctl --user daemon-reload 2>/dev/null || true
    systemctl --user start tailscaled.service 2>/dev/null || true
  fi
}

start_tailscale() {
  # Userspace tailscale node for a Muse VM. The daemon is supervised
  # by a systemd system unit now (user decision 2026-12-08: unit
  # instead of the hook; proven on the fresh VM and muse-hop — kill
  # -> restart in ~6 s, same IP). The daemon runs as ROOT (toolkit
  # default, Xi 2026-12-08), and the tailscale CLI below runs as root
  # too — no runuser wrapper, the daemon's socket is root-owned.
  # Two sandbox fixes remain: 1. daemon
  # runs with the *_PROXY env scrubbed (proxied control fetches get
  # reset by the gateway; direct dials to real IPs succeed);
  # 2. listeners on 127.0.0.1, never "localhost". The old unshare
  # --bind of TSDIR/hosts is gone: the fresh-VM unit and the muse-hop
  # switch both proved the daemon works without it.
  # Run in a FOREGROUND agent turn (its first direct dials may need an
  # egress approval a background run cannot mint).
  local sock="$TSDIR/tailscaled.sock"
  local tsctl="$BINDIR/tailscale --socket=$sock"
  local TSENV=(env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy -u NO_PROXY -u no_proxy)
  mkdir -p "$WS/.local" "$WS/.local/share"
  chmod o+x "$HOME" "$WS" "$WS/.local" "$WS/.local/share"
  # The daemon (service user) must traverse every ancestor of the
  # resolved state dir to reach its socket — wherever TSDIR landed
  # (XDG state home or legacy workspace share).
  local _anc="$TSDIR"
  while [[ "$_anc" == "$HOME"/* ]]; do [ -d "$_anc" ] && chmod o+x "$_anc" || true; _anc="$(dirname "$_anc")"; done
  [[ -d "$BINDIR" ]] && chmod o+x "$BINDIR"
  if [[ "$SSH_USER" != root ]]; then
    id "$SSH_USER" >/dev/null 2>&1 || useradd -d "$SVC_HOME" -s /bin/bash "$SSH_USER"
  fi
  mkdir -p "$TSDIR" "$LOGDIR"
  # The state tree holds the node identity: pin it shut like the sshd
  # files in $SSHDIR — service-user-owned, 600. tailscaled runs as the
  # service user (owner keeps full access); the ancestor walk above
  # only adds traverse (o+x) and runs BEFORE this pin, so 700 stands.
  chown "$SSH_USER:$SSH_USER" "$TSDIR" 2>/dev/null || true
  chmod 700 "$TSDIR"
  if [[ -f "$SSHDIR/.env" ]]; then set -a; source "$SSHDIR/.env"; set +a; fi
  # dig's anycast answers rotate, and most endpoints are unreachable
  # through this gateway at any given time (observed: one of four
  # probed answered; a dead pick = "fetch control key: context deadline
  # exceeded" and a node stuck Logged out). Probe the candidates and
  # pin the first that actually answers; .102 is the known-good
  # fallback. Fixed preference order first: the egress approvals are
  # keyed per destination IP, so re-pinning the SAME control IP every
  # boot reuses the existing approval instead of minting a new prompt.
  local IP="" cand
  for cand in $(printf '%s\n' 192.200.0.102 192.200.0.107 192.200.0.110 192.200.0.104 192.200.0.106 192.200.0.112 $(dig +short +time=4 +tries=1 @8.8.8.8 controlplane.tailscale.com A 2>/dev/null | grep -E '^[0-9.]+$') | awk '!seen[$0]++'); do
    if timeout 8 curl -s -o /dev/null --noproxy '*' --resolve "controlplane.tailscale.com:443:$cand" --max-time 6 "https://controlplane.tailscale.com/key?v=148"; then IP="$cand"; break; fi
  done
  [[ -n "$IP" ]] || IP="192.200.0.102"
  cp /etc/hosts "$TSDIR/hosts"
  printf '%s controlplane.tailscale.com\n%s login.tailscale.com\n' "$IP" "$IP" >> "$TSDIR/hosts"
  if ! "${TSENV[@]}" $tsctl status >/dev/null 2>&1 \
     && ! "${TSENV[@]}" $tsctl status 2>&1 | grep -q "Logged out"; then
    local p
    for p in $(pgrep tailscaled 2>/dev/null); do
      tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -qF "$TSDIR/" && kill "$p" || true
    done
    sleep 1; rm -f "$sock"
    # Daemon supervision is the unit's job now (see
    # install_tailscaled_unit above); the hook no longer restarts it.
    install_tailscaled_unit
    systemctl --user start tailscaled.service
    for _ in $(seq 1 12); do [[ -S "$sock" ]] && break; sleep 1; done
  fi
  [[ -S "$sock" ]] || { echo "tailscaled socket not ready — see $LOGDIR/tailscaled.log"; return 1; }
  # Wait for a definitive status line: the "Tailscale is starting"
  # health block can hide a "Logged out." first line and skip the connect.
  local STATE=""
  for _ in $(seq 1 15); do
    STATE="$("${TSENV[@]}" $tsctl status 2>&1 | head -1 || true)"
    [[ "$STATE" != "# Health check:" ]] && break
    sleep 1
  done
  echo "status: $STATE"
  if [[ "$STATE" == "Logged out." ]]; then
    if [[ -n "${TS_AUTHKEY:-}" ]]; then
      "${TSENV[@]}" $tsctl up \
        --authkey "$TS_AUTHKEY" --hostname "${TS_HOSTNAME:-muse-connect}" --accept-routes=false 2>&1 \
        | sed -E 's/(tskey-)[A-Za-z0-9_-]+/\1***/g'
    else
      echo "logged out and no TS_AUTHKEY in $SSHDIR/.env"; return 1
    fi
  fi
  # --ssh (opt-in): enable Tailscale SSH on this node after connect.
  # Muse/ibox only — the repl lane never reaches this function, and its
  # engine warns instead (see engine_tailnet_ssh in connect-tailnet.sh).
  if [[ "${TS_SSH:-false}" == true ]]; then
    "${TSENV[@]}" $tsctl set --ssh 2>&1 | tail -2 || warn "tailscale set --ssh gagal — OpenSSH tetap jadi lane"
  fi
  "${TSENV[@]}" $tsctl status 2>&1 | head -3 || true
  "${TSENV[@]}" $tsctl ip -4 2>/dev/null || true
  # Relogin timer (toolkit standard): the unit restarts a crashed
  # daemon but cannot re-login a Logged-out node — the timer does
  # that (every 2 min). Installed only when an authkey is available;
  # the key lives in the 600 env file, never in the unit or the log.
  if [[ -n "${TS_AUTHKEY:-}" ]]; then
    install_tailscale_relogin "$HOME/.local/bin" "$HOME/.config" "root" \
      "$BINDIR/tailscale" "$sock" "${TS_HOSTNAME:-}" "" "false" \
      "$([ "${TS_SSH:-false}" == true ] && echo true || echo false)" "user" \
      || warn "tailscale-relogin install failed — Logged-out will need a manual --connect"
  fi
}

run_loop() {
  # The node-carried reverse loop (hop boxes only). Runs as root — a
  # non-root service user cannot read the client key. Foreground:
  # callers setsid it. Guard: ExitOnForwardFailure + ServerAlive on
  # the client, exponential backoff 5s -> 300s (reset after >120s
  # uptime). Peer/port come from .env (RS_REVERSE_PEER / _PORT).
  local log="$LOGDIR/reverse-node.log"
  local peer port
  peer="$(revpeer)"
  port="$(revport)"
  local extra=(-o "ProxyCommand=$BINDIR/tailscale --socket=$TSDIR/tailscaled.sock nc %h %p")
  mkdir -p "$LOGDIR" "$REVDIR"
  exec 9>"$REVDIR/reverse-node.lock"; flock -n 9 || return 0
  local PORT="$port"
  if [ "$PORT" = auto ]; then
    PORT=$(alloc_claim_port "$SSHDIR" "$peer" "$log" "${extra[@]}") || { echo "[alloc] no port claimed in 16801-16899" >>"$log"; return 1; }
    if grep -q "^RS_REVERSE_PORT=" "$SSHDIR/.env" 2>/dev/null; then sed -i "s/^RS_REVERSE_PORT=.*/RS_REVERSE_PORT=$PORT/" "$SSHDIR/.env"; else echo "RS_REVERSE_PORT=$PORT" >>"$SSHDIR/.env"; fi
    echo "[alloc] claimed peer port $PORT (pinned to .env RS_REVERSE_PORT)" >>"$log"
  fi
  local delay=5 start lived
  while true; do
    start=$(date +%s)
    echo "[--loop] dialing $(date -Is)" >>"$log"
    "${CLEANENV[@]}" ssh -N \
      -R 127.0.0.1:$PORT:127.0.0.1:6800 \
      -p 6800 -i "$SSHDIR/id_ed25519" -o IdentitiesOnly=yes \
      -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
      -o ExitOnForwardFailure=yes \
      -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
      "${extra[@]}" \
      runner@"$peer" >>"$log" 2>&1 || true
    lived=$(( $(date +%s) - start ))
    echo "[--loop] ended, lived ${lived}s, redial in ${delay}s" >>"$log"
    sleep "$delay"
    if (( lived > 120 )); then delay=5; else delay=$(( delay * 2 )); (( delay > 300 )) && delay=300; fi
  done
}

check_reverse() {
  # Probe the reverse forward FROM the peer: OK / ZOMBIE / DOWN, plus
  # the peer's live 16800-16899 listener map.
  local port; port="$(revport)"
  ssh -F "$REVDIR/ssh_config_ts" -o "ProxyCommand=$BINDIR/tailscale --socket=$TSDIR/tailscaled.sock nc %h %p" repl-hop '
SSH=$(command -v ssh 2>/dev/null || ls /nix/store/*-replit-runtime-path/bin/ssh 2>/dev/null | head -1)
KEYF=$HOME/.ssh/host_ed25519; [ -f "$KEYF" ] || KEYF=$HOME/.ssh/id_muse_vm
probe() {
  local port=$1 name=$2 out
  out=$(timeout 20 "$SSH" -p "$port" -i "$KEYF" -o IdentitiesOnly=yes \
        -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        '"$SSH_USER"'@127.0.0.1 "hostname" 2>&1)
  if [[ "$out" == *"htch-runtime"* ]]; then echo "$name ($port): OK"
  elif [[ "$out" == *"Connection refused"* ]]; then echo "$name ($port): DOWN"
  else echo "$name ($port): ZOMBIE — $(echo "$out" | tail -1 | cut -c1-80)"; fi
}
probe '"$port"' node
echo "peer listeners 16800-16899:"
while read sl la ra st rest; do
  if [ "$st" = 0A ]; then
    ph=${la##*:}
    case $ph in 41[ABCDEF][0-9A-F]|420[0-3]) echo "  $((16#$ph))";; esac
  fi
done < /proc/net/tcp
' 2>&1 | grep -v "Warning: Permanently"
}

say "stack service user: $SSH_USER (service home: $SVC_HOME)"
if [[ "$SSH_USER" == root ]]; then
  cat <<'WARN'
WARNING: the stack service user is root. SSH sessions will land as root
and can read the stack .env (the tailnet auth key) and the client
private key in the ssh store. The fleet-proven isolated setup is
--user runner; choose root only when you accept that exposure.
WARN
fi

# --clean is terminal and exclusive: it removes, never installs. No
# pick-menu on muse — the repl menu lives in ui_menu.sh, whose
# interactive_menu / _MENU_ITEMS / _menu_draw / _menu_read_key would
# clobber this profile's own phase picker (same names, profile-muse.sh
# ~1070), so a bare --clean needs an explicit target. Runs before
# --verify / menu / install dispatch.
if [[ "${CLEAN:-false}" == true ]]; then
  [[ $VERIFY -eq 1 ]] && die "--clean and --verify are mutually exclusive"
  [[ $SELECTED -gt 0 ]] && die "--clean is exclusive — do not combine it with install phase flags"
  [[ $DO_MENU -eq 1 ]] && die "--clean and --menu are mutually exclusive"
  [[ -z "${CLEAN_TARGET:-}" ]] && die "bare --clean needs an explicit target: '--clean all -y' to wipe everything, '--clean <tool>' for one tool"
  confirm_clean
  clean
  exit 0
fi

if [[ $VERIFY -eq 1 ]]; then
  say "verify"
  timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/6800; IFS= read -r -t 1 l <&3; echo "sshd: $l"' 2>/dev/null || echo "sshd: DOWN"
  NODE_STATUS="$(svc_run "${CLEANENV[@]}" "$BINDIR/tailscale" --socket="$TSDIR/tailscaled.sock" status 2>&1 | head -2 || true)"
  # head -2 closes the pipe early; tailscale then dies on SIGPIPE (exit
  # 141) and pipefail + set -e used to abort --verify. The || true
  # swallows that: an empty NODE_STATUS is already handled below.
  [[ -n "$NODE_STATUS" ]] && printf '%s
' "$NODE_STATUS" || echo "node: DOWN"
  echo "reverse forwards (probe runs from the peer): bash $SETUP_ENTRY --machine muse --user $SSH_USER --check-reverse"
  exit 0
fi

phase_sshd() {
say "layout + users"
chmod o+x "$HOME" "$WS"
mkdir -p "$SSHDIR/bin" "$REVDIR" "$BINDIR" "$TSDIR" "$LOGDIR" "$WS/.local" "$WS/.local/share"
chown "$SSH_USER:$SSH_USER" "$LOGDIR" 2>/dev/null || true
chmod o+x "$WS/.local" "$WS/.local/share" "$SSHDIR"
# Same traverse walk as start_tailscale: the daemon's ancestors of
# the resolved state dir must be walkable by the service user.
_anc="$TSDIR"; while [[ "$_anc" == "$HOME"/* ]]; do [ -d "$_anc" ] && chmod o+x "$_anc" || true; _anc="$(dirname "$_anc")"; done; unset _anc
# The walk just gave TSDIR itself o+x; re-pin it shut (700,
# service-user-owned — see start_tailscale) so phase order cannot
# leave the state dir traverse-open.
if [[ -d "$TSDIR" ]]; then chown "$SSH_USER:$SSH_USER" "$TSDIR" 2>/dev/null || true; chmod 700 "$TSDIR"; fi
chmod o+x "$BINDIR"
# sshd runs as the service user and must write its pid inside
# $SSHDIR (its log goes to $WS/logs, also service-user-owned),
# read its host key and authorized_keys, and land in a
# home it owns. Pin the end state here AND in start_sshd():
# without this, both test boxes needed manual permission surgery before
# sshd would start. The store root is re-pinned too (the layout block's
# o+x is the only earlier assertion): creation mode is whatever the
# caller's umask made it, and the service user must traverse the root
# to reach the sshd files and rootfs/ below it.
chmod o+x "$SSHDIR"
# The sshd files are pinned 600, service-user-owned, flat in $SSHDIR (see
# the note in start_sshd) — NOT the old 777 idmapped workaround.
if [[ "$SSH_USER" != root ]]; then
  mkdir -p "$SVC_HOME"
  chown "$SSH_USER:$SSH_USER" "$SVC_HOME" 2>/dev/null || true; chmod 755 "$SVC_HOME"
  id "$SSH_USER" >/dev/null 2>&1 || useradd -d "$SVC_HOME" -s /bin/bash "$SSH_USER"
fi
getent passwd sshd >/dev/null 2>&1 || useradd -r -d /run/sshd -s /usr/sbin/nologin sshd
mkdir -p /run/sshd && chmod 755 /run/sshd

# One SSH lane per VM (2026-12-03): --ssh selects the Tailscale SSH lane,
# so the OpenSSH server is NOT rendered here — a node with both lanes open
# is a misconfiguration. Without --ssh the lane is OpenSSH and the server
# is set up as before. Layout, client key and shared env run on both lanes.
if [[ "${TS_SSH:-false}" == true ]]; then
  say "lane Tailscale SSH (--ssh): server OpenSSH dilewati — satu lane per VM"
else
  say "openssh (extracted .deb — no package install, nothing in /usr/bin)"
  if ! command -v sshd >/dev/null && [[ ! -x "$SSHDIR/rootfs/usr/sbin/sshd" ]]; then
    DEB=/tmp/openssh-server.deb
    curl -fsSL -o "$DEB" "http://archive.ubuntu.com/ubuntu/pool/main/o/openssh/openssh-server_9.6p1-3ubuntu13.20_amd64.deb"
    mkdir -p "$SSHDIR/rootfs"
    dpkg -x "$DEB" "$SSHDIR/rootfs"
    rm -f "$DEB"
  fi
  [[ -x "$SSHDIR/rootfs/usr/sbin/sshd" ]] && ln -sf "$SSHDIR/rootfs/usr/sbin/sshd" "$SSHDIR/bin/sshd"

  say "sshd stack"
  [[ -f "$SSHDIR/ssh_host_ed25519_key" ]] || \
    ssh-keygen -t ed25519 -f "$SSHDIR/ssh_host_ed25519_key" -N '' >/dev/null
  if [[ "$SSH_USER" == root ]]; then
    chown root:root "$SSHDIR/ssh_host_ed25519_key" 2>/dev/null || true
    chmod 600 "$SSHDIR/ssh_host_ed25519_key"
  else
    # sshd 9.6 rejects a 0640 host key as too open (verified on
    # muse-test, 2026-11-07): the key must be 0600, owned by the
    # service user whose sshd reads it.
    chown "$SSH_USER:$SSH_USER" "$SSHDIR/ssh_host_ed25519_key" 2>/dev/null || true
    chmod 600 "$SSHDIR/ssh_host_ed25519_key"
  fi
  touch "$SSHDIR/authorized_keys"; chmod 600 "$SSHDIR/authorized_keys"
  # Default trust: the fleet hop (mirrors the replit skill's hermes-join-hop).
  # Every box stood up with this setup authorizes the muse-hop key —
  # the operator's main Muse VM — from birth, so onboarding never needs a
  # per-machine key exchange; the hop reaches every fleet box directly and
  # any-to-any goes through it (star, not mesh: one distributed pubkey).
  # The hop's private key never leaves the hop machine. Override by setting
  # RS_AUTHORIZED_KEYS (one pubkey per line) in the .env before running.
  HOP_KEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtOrYNU7XhUsf+6dygX5j9xdDlT7hId3NO7gwi8GhBq muse-hop"
  seed_key() { grep -q " $2 " "$SSHDIR/authorized_keys" 2>/dev/null || echo "$1" >> "$SSHDIR/authorized_keys"; }
  if [[ -n "${RS_AUTHORIZED_KEYS:-}" ]]; then
    while IFS= read -r line; do
      [[ -n "$line" ]] && seed_key "$line" "$(echo "$line" | awk '{print $2}')"
    done <<< "$RS_AUTHORIZED_KEYS"
  else
    seed_key "$HOP_KEY" "$(echo "$HOP_KEY" | awk '{print $2}')"
  fi
  chown "$SSH_USER:$SSH_USER" "$SSHDIR/authorized_keys" 2>/dev/null || true
  chmod 600 "$SSHDIR/authorized_keys"
  cat > "$SSHDIR/sshd_config" <<EOF
Port 6800
ListenAddress 0.0.0.0
Protocol 2
HostKey $SSHDIR/ssh_host_ed25519_key
PidFile $SSHDIR/sshd.pid
AuthorizedKeysFile $SSHDIR/authorized_keys
PasswordAuthentication yes
PubkeyAuthentication yes
# StrictModes on (operator decision 2026-12-02): the live stack now
# keeps the modes tight — service home 0755, ~/.ssh 0700,
# authorized_keys 0600, tree root 711 — so StrictModes no longer
# refuses keys. If a platform idmaps the home group/world-writable
# again, this flips back to no (see git history).
StrictModes yes
ChallengeResponseAuthentication no
PermitRootLogin $SVC_PERMIT_ROOT_LOGIN
AllowUsers $SSH_USER
UsePAM no
# Session environment comes from sshd itself (~/.ssh/environment in the
# service home), not from shell rc: login, non-login and `ssh host cmd`
# sessions each source different rc files (or none), which is why the
# shared-env vars kept vanishing in ssh sessions.
PermitUserEnvironment yes
PermitTunnel no
AllowTcpForwarding yes
GatewayPorts no
ClientAliveInterval 30
ClientAliveCountMax 3
Subsystem sftp $SSHDIR/rootfs/usr/lib/openssh/sftp-server
EOF
  chown "$SSH_USER:$SSH_USER" "$SSHDIR/sshd_config" 2>/dev/null || true; chmod 600 "$SSHDIR/sshd_config" 2>/dev/null || true
fi
[[ -f "$SSHDIR/id_ed25519" ]] || ssh-keygen -t ed25519 -f "$SSHDIR/id_ed25519" -N '' >/dev/null
# ~/.ssh shim: only when the tree does NOT live at ~/.ssh (legacy or
# RS_SSH_DIR placements) — tooling that resolves ~/.ssh via $HOME
# would otherwise never see the store. When SSHDIR IS ~/.ssh the real
# directory is already in place (mkdir'd at the top of this phase).
if [[ "$SSHDIR" != "$HOME/.ssh" ]]; then
  [[ -e "$HOME/.ssh" ]] || ln -s "$SSHDIR" "$HOME/.ssh"
fi
# /root/.ssh points at the store only when the service user is root: root's
# passwd home is /root (ephemeral), and root sshd sessions resolve their
# authorized_keys + environment file through the link. With a non-root
# service user nothing reads /root/.ssh, so the link is not created.
if [[ "$SSH_USER" == root && "$(readlink /root/.ssh 2>/dev/null)" != "$SSHDIR" ]]; then rm -rf /root/.ssh; ln -s "$SSHDIR" /root/.ssh; fi

say "shared env (~/.bashrc) + .env template"
# The shared env lives DIRECTLY in ~/.bashrc on muse (see BASHRC above).
# XDG lines are guarded (${VAR:-default}) so a value the operator or the
# platform already set wins; the fallbacks mirror the platform's own
# guest.env (runtime-cell): HOME-based, all on the persistent home
# volume. (The tailscale daemon's state dir is runtime state: it follows
# XDG_STATE_HOME, resolved by install.sh — see RS_TS_STATE_DIR in the
# stack .env.) The block is append-if-absent on fresh installs and
# replaced whole on re-runs — a live copy is fleet-managed (secrets
# loader + PATH cases) and must never be clobbered line-by-line.
_muse_shared_block() {
  cat <<EOF

# >>> muse shared env >>>
# Shared environment for this VM — non-secret config only.
export XDG_DATA_HOME="\${XDG_DATA_HOME:-\$HOME/.local/share}"
export XDG_CONFIG_HOME="\${XDG_CONFIG_HOME:-\$HOME/.config}"
export XDG_CACHE_HOME="\${XDG_CACHE_HOME:-\$HOME/.cache}"
export XDG_STATE_HOME="\${XDG_STATE_HOME:-\$HOME/.local/state}"
export XDG_BIN_HOME="\${XDG_BIN_HOME:-\$HOME/.local/bin}"
# Toolchain anchor: $HOME itself — ~ persists across redeploys on a Muse
# VM (proven), so the repl pattern (REPL_HOME=<workspace>) does not apply.
export MUSE_HOME="\$HOME"
case ":\$PATH:" in
  *":$BINDIR:"*) ;;
  *) export PATH="$BINDIR:\$HOME/.local/bin:$SSHDIR/bin:\$PATH" ;;
esac
if [ -r "$SSHDIR/.env" ]; then
  set -a; . "$SSHDIR/.env"; set +a
fi
# <<< muse shared env <<<
EOF
}
if ! grep -q "muse shared env" "$HOME/.bashrc" 2>/dev/null; then
  _muse_shared_block >> "$HOME/.bashrc"
fi
# Migration from the deprecated ~/.config/stack/env.sh layer (pre
# 2026-11-21): a live copy means this box predates the direct-~/.bashrc
# layout. Replace the source-hook block (if that is what is in ~/.bashrc)
# with the direct block, carry the uv-egress block over verbatim — it is
# live, proven config with no other writer — then move env.sh aside. The
# toolchain managed block is NOT carried over: the rc writer regenerates
# it into ~/.bashrc on the next tool install.
if [[ -f "$HOME/.config/stack/env.sh" ]]; then
  _uv_block="$(mktemp)"
  awk '/^# >>> uv egress/{ f=1 } f { print } /^# <<< uv egress/{ f=0 }' \
    "$HOME/.config/stack/env.sh" > "$_uv_block" || true
  _rc_trim="$(mktemp)"
  awk '
    $0 ~ /^# >>> muse shared env >>>/ { inskip=1 }
    inskip { if ($0 ~ /^# <<< muse shared env <<</) { inskip=0 }; next }
    { print }
  ' "$HOME/.bashrc" > "$_rc_trim"
  cat "$_rc_trim" > "$HOME/.bashrc"
  rm -f "$_rc_trim"
  _muse_shared_block >> "$HOME/.bashrc"
  if [[ -s "$_uv_block" ]] && ! grep -q "uv egress" "$HOME/.bashrc" 2>/dev/null; then
    printf '\n' >> "$HOME/.bashrc"
    cat "$_uv_block" >> "$HOME/.bashrc"
  fi
  rm -f "$_uv_block"
  mv "$HOME/.config/stack/env.sh" "$HOME/.config/stack/env.sh.bak-$(date +%Y%m%d)"
  say "migrated ~/.config/stack/env.sh -> ~/.bashrc (file moved aside)"
fi
if [[ ! -f "$SSHDIR/.env" ]]; then
  cat > "$SSHDIR/.env" <<EOF
TS_AUTHKEY=
TS_HOSTNAME=muse-connect
RS_SSH_USER=$SSH_USER
# (the stack service user chosen at install time; setup's --user flag overrides it)
RS_SSH_DIR=$SSHDIR
# (the stack tree's home, recorded at install time; the RS_SSH_DIR env var overrides it.
#  Fresh installs use ~/.ssh — the official location, a real directory. A box whose tree
#  already lives in ~/workspace/.ssh keeps that path: the stack never relocates itself.
#  Change this to migrate deliberately, the same way RS_TS_BIN_DIR migrates the binaries.)
RS_TS_STATE_DIR=$TSDIR
# (the tailscale daemon's state dir, recorded at install time; the RS_TS_STATE_DIR env
#  var overrides it. Fresh installs use \$XDG_STATE_HOME/tailscale — daemon state is
#  runtime state and follows the XDG state home. A box whose node state already lives
#  in ~/workspace/.local/share/tailscale keeps that path: the state file is the node's
#  identity and the stack never relocates it. Change this to migrate deliberately —
#  stop the daemon first and move the whole state dir, socket path included.)
#RS_TS_BIN_DIR= (optional override: where the tailscale binaries live. Defaults:
# a fresh install uses ~/.local/bin (flat), but a box already running tailscale
# from ~/workspace/.local/bin keeps that path — egress approvals are keyed by
# binary path, so the stack never relocates itself. Set this to migrate deliberately.)
#RS_AUTHORIZED_KEYS= (optional override: pubkeys to authorize instead of the muse-hop default)
#RS_REVERSE_PEER= (HOP ONLY: peer IP that receives this box's reverse forward. Leaves leave
#  this unset — a leaf runs NO reverse loop; only the fleet hop opens one, to the repl hop.)
#RS_REVERSE_PORT=16801 (forward port on the peer when RS_REVERSE_PEER is set;
# "auto" = claim the first free port in 16801-16899 on the peer at first run and pin it here)
EOF
  chmod 600 "$SSHDIR/.env"
  echo "created $SSHDIR/.env — fill TS_AUTHKEY (600, never commit it), then re-run this script"
fi

say "session environment (sshd-injected, not rc)"
# sshd reads ~/.ssh/environment under the service user's passwd home:
# $SVC_HOME/.ssh/environment — which for root is the file $SVC_ENV_FILE
# ($SSHDIR/environment, reached through the /root/.ssh symlink).
if [[ "$SSH_USER" != root ]]; then mkdir -p "$SVC_HOME/.ssh"; fi
# XDG below mirrors the platform's guest.env values (HOME-based) so an
# ssh session sees the same environment the platform's own processes get.
cat > "$SVC_ENV_FILE" <<EOF
MUSE_HOME=$HOME
XDG_DATA_HOME=$HOME/.local/share
XDG_CONFIG_HOME=$HOME/.config
XDG_CACHE_HOME=$HOME/.cache
XDG_STATE_HOME=$HOME/.local/state
PATH=$BINDIR:$SSHDIR/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
BASH_ENV=$HOME/.bashrc
EOF
if [[ "$SSH_USER" != root ]]; then
  chown -R "$SSH_USER:$SSH_USER" "$SVC_HOME/.ssh" 2>/dev/null || true
  chmod 700 "$SVC_HOME/.ssh"
fi
chmod 600 "$SVC_ENV_FILE"
# No landing cd: interactive sessions land in the service home itself
# (the passwd home — ~/.ssh/home on a fresh box), decided 2026-11-04.
# An earlier template appended a "muse landing" block to the service
# .bashrc that cd'd interactive shells into $MUSE_HOME (the workspace —
# a Replit-landing carry-over from when the service home lived inside
# the workspace tree). Remove that block wherever a previous run left
# it; MUSE_HOME stays as an environment anchor for tooling, not a
# working directory.
touch "$SVC_HOME/.bashrc"
sed -i '/# >>> muse landing >>>/,/# <<< muse landing <<</d' "$SVC_HOME/.bashrc" 2>/dev/null || true
cat > "$SVC_HOME/.bash_profile" <<'EOF'
[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"
EOF
chown "$SSH_USER:$SSH_USER" "$SVC_HOME/.bashrc" "$SVC_HOME/.bash_profile" 2>/dev/null || true

# sshd itself is started by start_sshd() (a runtime verb of this
# script) — no launcher code is generated.

say "ssh client configs (peer $(revpeer))"
# NOTE: the ProxyCommand helper (platform/muse/ts_proxy_connect.py, CONNECT
# via the 3130 tunnel proxy) was removed 2026-11-25 — the Replit fleet is
# closed and 3130 is dead. These configs now attempt direct SSH.
rm -f "$REVDIR/ts_proxy_connect.py"   # stale generated copy (pre-refactor installs)
cat > "$REVDIR/ssh_config_ts" <<EOF
Host repl-hop
  HostName $(revpeer)
  Port 6800
  User runner
  IdentityFile $SSHDIR/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
EOF
cat > "$SSHDIR/config" <<EOF
Host repl-hop
  HostName $(revpeer)
  Port 6800
  User runner
  IdentityFile $SSHDIR/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
EOF
# The reverse loop and its probe are runtime verbs of this script
# (--loop / --check-reverse) — nothing is generated for them.

}
phase_tailscale() {
say "tailscale binaries (pinned $TS_VERSION, checksum verified)"
if [[ ! -x "$BINDIR/tailscaled" ]]; then
  # Single source of truth: the tailscale lane installs the binaries
  # (to $XDG_BIN_HOME, which is $HOME/.local/bin on a fresh box).
  install_tailscale
  # Legacy box whose BINDIR is the old workspace dir: the lane's binaries
  # live elsewhere, so point the approved legacy path at them instead of
  # leaving the connect with no binary at $BINDIR.
  if [[ "$BINDIR" != "$XDG_BIN_HOME" ]]; then
    ln -sfn "$XDG_BIN_HOME/tailscale" "$BINDIR/tailscale"
    ln -sfn "$XDG_BIN_HOME/tailscaled" "$BINDIR/tailscaled"
  fi
fi
chown "$SSH_USER:$SSH_USER" "$TSDIR" 2>/dev/null || true

# The node itself is started by start_tailscale() (a runtime verb
# of this script) — no launcher code is generated.

}
phase_connect() {
say "start the stack"
mkdir -p "$LOGDIR"
# Re-assert the two live-state fixes on EVERY --connect, BEFORE start_sshd.
# --connect skips phase_sshd whenever sshd_config + binary exist, so a fix
# baked only there never runs on a redeploy restore (redeploy #160
# proved it: runner re-locked, $HOME back to 0771, pubkey dead — even
# though 597dddc was in the repo). StrictModes (yes) refuses pubkey
# auth when the tree root is group-writable (platform idmaps $HOME to
# 0771), and a locked account ('!' in shadow) blocks ALL sshd auth
# including pubkey. The unlock only fires when locked, so a real
# password is never clobbered. Use absolute paths: the setup runs with
# a minimal PATH and /usr/sbin (usermod) may be missing — redeploy #161
# proved it (chmod 711 held, but the unlock never ran).
chmod 711 "$HOME"
if [[ "$SSH_USER" != root ]]; then
  # Ensure the service user exists BEFORE reading its shadow entry:
  # /etc/passwd is ephemeral, so on a redeploy restore the user may
  # not exist yet — getent shadow then exits 2 with empty output,
  # the case below silently misses, and start_sshd (called after
  # this block) re-creates the user LOCKED ('!', useradd's default).
  # That is why redeploys #160–#165 kept the unlock from ever running
  # while chmod 711 held: the unlock ran before the user existed.
  # (Mechanism proven 2026-12-02: getent shadow on a missing user
  # exits 2 empty; useradd without -p creates the account with '!'.)
  # Mirror start_sshd's creation so the user is present here.
  id "$SSH_USER" >/dev/null 2>&1 || useradd -d "$SVC_HOME" -s /bin/bash "$SSH_USER"
  _pw="$(/usr/bin/getent shadow "$SSH_USER" 2>/dev/null | cut -d: -f2 || true)"
  case "$_pw" in
    '!'|'!!') /usr/sbin/usermod -p '*' "$SSH_USER" 2>/dev/null || true ;;
  esac
  unset _pw
fi
# REVPORT lives in .env; derive it here. (phase_sshd used to set it as
# a render side effect, but --connect skips that phase whenever it can — on
# re-runs the hop-mode branch then died under set -u BEFORE the loop
# launched. Deriving from .env directly removes that coupling.)
REVPORT="$(revport)"
# One SSH lane per VM (2026-12-03): --ssh selects the Tailscale SSH lane,
# so the OpenSSH daemon is NOT started here. Without --ssh the lane is
# OpenSSH and sshd starts as before.
if [[ "${TS_SSH:-false}" == true ]]; then
  say "lane Tailscale SSH (--ssh): sshd OpenSSH tidak dijalankan"
else
  start_sshd || true
fi
if grep -q "^TS_AUTHKEY=.\+" "$SSHDIR/.env"; then
  start_tailscale || true
  if grep -qE "^RS_REVERSE_PEER=.+" "$SSHDIR/.env"; then
    (setsid bash "$SELF" --user "$SSH_USER" --loop >>"$LOGDIR/reverse-node.outer.log" 2>&1 &)
    echo "hop mode (RS_REVERSE_PEER set): node-carried reverse loop launched on port $REVPORT; verify shortly: bash $SELF --user $SSH_USER --check-reverse"
  else
    echo "leaf mode (RS_REVERSE_PEER unset): no reverse loop launched — only the fleet hop runs one. This box is reachable through the hop; it opens no tunnels and registers its key nowhere."
  fi
else
  echo "TS_AUTHKEY still empty in $SSHDIR/.env — sshd is up; fill the key and re-run to connect (+ launch the reverse loop if this box is a hop)"
fi

say "handoff"
echo "client pubkey (register it ONLY at the fleet hop, and only if this box must initiate ssh to the hop):"
cat "$SSHDIR/id_ed25519.pub"
echo "authorized_keys already trusts the muse-hop key (seeded above) — nothing else belongs there by default"
echo "redeploy restore: bash $SETUP_ENTRY --machine muse --user $SSH_USER --connect (starts sshd, the node, and the hop's loop — the skill script is the only code; there are no launcher scripts)"

}

# ── Interactive phase menu (arrow keys; pattern after the replit
#    setup's ui_menu.sh, scaled to this skill's three phases) ──────────
_MENU_ITEMS=(
  "sshd|sshd stack — users, openssh, keys, configs"
  "tailscale|tailscale — pinned binaries (node starts via connect)"
  "connect|connect — start the stack, connect to the tailnet, launch the hop's loop"
)
_MENU_CURSOR=0
_MENU_TOGGLE=(0 0 0)

_menu_status() {
  local b n
  b="$(timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/6800; IFS= read -r -t 1 l <&3; echo "$l"' 2>/dev/null || true)"
  [[ -n "$b" ]] && echo "sshd: $b" || echo "sshd: DOWN"
  [[ -x "$BINDIR/tailscaled" ]] && echo "tailscale binaries: installed ($TS_VERSION)" || echo "tailscale binaries: not installed"
  n="$(svc_run "${CLEANENV[@]}" "$BINDIR/tailscale" --socket="$TSDIR/tailscaled.sock" status 2>/dev/null | head -1 || true)"
  [[ -n "$n" ]] && echo "node: $n" || echo "node: DOWN"
}

_menu_draw() {
  clear
  echo "Muse VM — remote-access setup"
  echo "↑/↓ move · space toggle · enter confirm · q quit"
  echo ""
  echo "Current status"
  _menu_status
  echo ""
  local i desc mark prefix
  for i in "${!_MENU_ITEMS[@]}"; do
    IFS='|' read -r _ desc <<< "${_MENU_ITEMS[$i]}"
    [[ "${_MENU_TOGGLE[$i]}" -eq 1 ]] && mark="[✓]" || mark="[ ]"
    [[ "$i" -eq "$_MENU_CURSOR" ]] && prefix=">" || prefix=" "
    echo " $prefix $mark $desc"
  done
}

_menu_read_key() {
  local key
  if ! IFS= read -rsn1 key; then echo quit; return 0; fi
  if [[ "$key" == $'\x1b' ]]; then
    IFS= read -rsn2 key || true
    case "$key" in '[A') echo up ;; '[B') echo down ;; esac
  elif [[ "$key" == " " ]]; then echo space
  elif [[ -z "$key" ]]; then echo enter
  elif [[ "$key" == "q" || "$key" == "Q" ]]; then echo quit; fi
}

interactive_menu() {
  printf '\033[?25l'; trap 'printf "\033[?25h\n"; exit 130' INT
  set +e
  while true; do
    _menu_draw
    case "$(_menu_read_key)" in
      up)   _MENU_CURSOR=$(( (_MENU_CURSOR + ${#_MENU_ITEMS[@]} - 1) % ${#_MENU_ITEMS[@]} )) ;;
      down) _MENU_CURSOR=$(( (_MENU_CURSOR + 1) % ${#_MENU_ITEMS[@]} )) ;;
      space) _MENU_TOGGLE[$_MENU_CURSOR]=$(( 1 - _MENU_TOGGLE[$_MENU_CURSOR] )) ;;
      enter) break ;;
      quit)  printf '\033[?25h'; trap - INT; echo "Aborted."; exit 130 ;;
    esac
  done
  printf '\033[?25h'; trap - INT
  set -e
  [[ "${_MENU_TOGGLE[0]}" -eq 1 ]] && { DO_SSHD=1; SELECTED=1; }
  [[ "${_MENU_TOGGLE[1]}" -eq 1 ]] && { DO_TAILSCALE=1; SELECTED=1; }
  [[ "${_MENU_TOGGLE[2]}" -eq 1 ]] && { DO_CONNECT=1; SELECTED=1; }
}


# ── dispatch ──────────────────────────────────────────────────────────
if [[ $DO_MENU -eq 1 ]] || { [[ $SELECTED -eq 0 ]] && [[ -t 0 ]]; }; then
  interactive_menu
fi
if [[ $SELECTED -eq 0 ]]; then
  # Bare run without a TTY (agent exec): the full setup, as before —
  # the menu must never deadlock a non-interactive shell.
  DO_SSHD=1 DO_TAILSCALE=1 DO_CONNECT=1
fi
# Runtime verbs are terminal: run them (in dependency order) and stop.
run_verbs() {
  [[ $DO_START_SSHD -eq 1 ]] && start_sshd
  [[ $DO_START_TS -eq 1 ]] && start_tailscale
  [[ $DO_CHECK_REVERSE -eq 1 ]] && check_reverse
  [[ $DO_LOOP -eq 1 ]] && run_loop
  return 0
}
if [[ $((DO_START_SSHD + DO_START_TS + DO_CHECK_REVERSE + DO_LOOP)) -gt 0 ]]; then
  run_verbs
  exit 0
fi
# Tool installs (--node/--rclone/...): run before the connect phases so a
# --tailscale --connect run has binaries before phase_connect starts the node.
_muse_rc=0
if any_tool_requested; then
  muse_main || _muse_rc=$?
fi
if [[ $DO_CONNECT -eq 1 ]]; then
  # --connect implies the phases whose outputs it starts, when they are missing.
  [[ -f "$SSHDIR/sshd_config" && -x "$SSHDIR/rootfs/usr/sbin/sshd" ]] || DO_SSHD=1
  [[ -x "$BINDIR/tailscaled" ]] || DO_TAILSCALE=1
fi
[[ $DO_SSHD -eq 1 ]] && phase_sshd
[[ $DO_TAILSCALE -eq 1 ]] && phase_tailscale
# Tor is independent of the connect stack (no sshd/tailscale dependency) —
# install_tor is the dual-profile lane function in tools/tor.sh.
[[ $DO_TOR -eq 1 ]] && install_tor
# agent-link is likewise independent: binary + user unit + wake hook.
[[ $DO_AGENT_LINK -eq 1 ]] && install_agent_link
[[ $DO_CONNECT -eq 1 ]] && phase_connect

# Tool/phase runs end here. Preserve muse_main's verdict (install failure
# 1, doctor missing/skew 1, doctor wiring 2, fix wiring 2) instead of
# masking it with a blanket exit 0; tor/agent-link/connect phases above
# still ran after a doctor verdict.
exit "$_muse_rc"
