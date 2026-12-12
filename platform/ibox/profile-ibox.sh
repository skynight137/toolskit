#!/usr/bin/env bash
# profile-ibox.sh — stand up the stack on an InstaBox VM.
#
# The box is a real Debian 13 VM with real systemd (PID 1 = systemd),
# a persistent disk at /data, and guest user `user` (HOME=/data/home,
# passwordless sudo). It is NOT a Muse VM and NOT a Replit box, so this
# profile carries neither machine's imitation hacks:
#   - NO muse: no os-intent replay, no /root/.ssh re-assert, no userspace
#     tailscaled + SOCKS 1055 shim, no ~/.bashrc-not-sourced workarounds.
#   - NO repl: no .replit/workflows, no $REPL_HOME, no REPLIT_BASHRC shim.
# System units live in /etc/systemd/system (simpler than user units +
# linger on a box whose guest already has passwordless sudo), and every
# phase is detect-and-reuse: an existing tailscaled unit, an existing
# node, an existing tailnet join are all adopted, never re-initialised.
#
# Usage (via the unified entry):
#   bash install.sh --machine ibox [--ts-hostname <name>] [--ts-ssh] [--verify]
#   bash install.sh --machine ibox --ts | --node | --uv | --7z | --rclone | --ffmpeg | --cloudflared | --sshx | --aria2c | --claude | --opencode | --qbittorrent | --java | --ollama | --moli | --tor | --fmjs | --openssh | --ts-connect
#   bash install.sh --machine ibox --all
#   bash install.sh --machine ibox --clean <tool> | --clean all
#   (no phase flag = full setup: ts + node + fmjs + ts-connect;
#    --openssh is opt-in, never part of the default or --all)
#
# Flags (namespaced per component — the fmjs pattern: the phase flag is
# the bare namespace, its options carry the prefix):
#   --ts                 install/enable tailscaled (detect-and-reuse)
#   --ts-connect         join the tailnet (detect-and-reuse; no-op when
#                        already Running — never re-joins a live node)
#   --ts-hostname <name> tailnet hostname for the join (default: $(hostname))
#   --ts-ssh             opt-in: enable Tailscale SSH (tailscale set --ssh).
#                        OFF by default — one lane per VM (fleet rule);
#                        mutually exclusive with --openssh. The box's
#                        OpenSSH stays untouched unless --openssh is given.
#   --node               install Node.js (detect-and-reuse)
#   --uv                 install uv, the Python package/runtime manager
#                        (pinned $UV_VERSION; detect-and-reuse)
#   --7z                 install 7-Zip (pinned $SEVENZ_VERSION; detect-and-reuse)
#   --rclone             install rclone (pinned $RCLONE_VERSION; detect-and-reuse)
#   --ffmpeg             install FFmpeg static GPL build (pinned $FFMPEG_VERSION; detect-and-reuse)
#   --cloudflared        install cloudflared tunnel client (pinned $CLOUDFLARED_VERSION; detect-and-reuse)
#   --sshx               install sshx collaborative terminal (versionless upstream tarball; presence check)
#   --aria2c             install aria2c static binary (pinned $ARIA2_VERSION; detect-and-reuse)
#   --claude             install Claude Code (pinned $CLAUDE_VERSION; detect-and-reuse)
#   --opencode           install OpenCode (pinned $OPENCODE_VERSION; detect-and-reuse)
#   --qbittorrent        install qBittorrent-nox (pinned $QBT_VERSION; detect-and-reuse)
#   --java               install Eclipse Temurin JDK (major $JAVA_MAJOR, latest GA; detect-and-reuse by major)
#   --ollama             install Ollama LLM runtime (pinned $OLLAMA_VERSION; detect-and-reuse)
#   --moli               install Moli headless browser (pinned $MOLI_VERSION; detect-and-reuse)
#   --tor                install Tor expert bundle + drivers (pinned $TOR_BROWSER_VERSION / tor $TOR_VERSION; detect-and-reuse)
#   --camofox            install Camofox anti-detection Firefox server (npm-global @askjo/camofox-browser, pinned $CAMOFOX_VERSION; detect-and-reuse; the Nix closure is repl-only and skipped here — system libs come from apt)
#   --hermes             install Hermes Agent (upstream installer; detect-and-reuse)
#   --podman             install static Podman (pinned $PODMAN_VERSION + keeper; detect-and-reuse)
#   --android-tools      install Android SDK toolchain (latest: cmdline-tools + platform android-37.0 + build-tools 37.0.0 + platform-tools; detect-and-reuse; needs ~5 GB in $WORKSPACE)
#   --android            alias for --android-tools
#   --all                install every tool phase + the base setup
#                        (ts, node, fmjs, ts-connect + all --<tool> lanes).
#                        --openssh and --ts-ssh are NOT part of --all.
#   --clean <tool>       remove one tool (binaries + payload + wiring).
#                        Valid targets: all, android-tools, java, uv, node,
#                        oc, opencode, ollama, claude, hermes, camofox,
#                        moli, hermes-chromium, rclone, qbt, aria2, ffmpeg,
#                        cloudflared, tailscale, sshx, 7z, podman,
#                        tour-venv. Bare --clean needs an explicit target
#                        (no pick-menu on ibox).
#   --clean all          wipe the entire toolchain (binaries + payload +
#                        env wiring). Same as --clean --all.
#   --help               print this usage and exit.
#
# Deliberately NOT wired on ibox (step 3 review, 2026-12-07):
#   bin/root   shared modules (platform/_common/), not tools — already
#              sourced where needed; nothing to wire.
#   --fmjs               install the file-manager unit
#   --fmjs-root <path>   root dir the file-manager unit serves
#                        (default: $HOME — the persistent disk)
#   --fmjs-port <port>   file-manager listen port (default: 8091 — the
#                        dedicated fmjs route, user rule 2026-12-06)
#   --openssh            opt-in: provision the OpenSSH lane on :6800 the
#                        toolkit way (~/.ssh store, authorized_keys seeded
#                        with the operator key, own sshd_config + unit).
#                        Never part of the default full setup.
#   --verify             read-only pin-check of every ibox lane against
#                        versions.sh (exit 1 on missing/skew). Exclusive:
#                        combining it with a phase flag is an error.
#
# Secrets come from the environment and are never printed:
#   TS_AUTHKEY        join key for tag:ibox (only needed when the node is
#                    not already on the tailnet); pass the non-ephemeral
#                    drawer key: --env TS_AUTHKEY="$TS_AUTHKEY_IBOX_NO_EPHER"
#   FMJS_PW          file-manager password — lands ONLY in a mode-600
#                    EnvironmentFile, never in the unit file or a log.
#   RS_AUTHORIZED_KEYS  (optional) pubkeys for --openssh, one per line;
#                    default is the muse-hop operator key.
# The first proving unit is file-manager.js on :8091 (the rotation
# transport): the repo's own tools/file-manager.js, run as a systemd
# unit with Restart=always, enabled.
set -euo pipefail

# Guard: this profile runs ONLY on an InstaBox VM. The triple below is
# ibox-specific (muse-hop: HOME=/home/hatch; repl: HOME=/home/runner).
if [[ ! -d /run/systemd/system ]] || [[ "$(ps -p 1 -o comm= 2>/dev/null)" != "systemd" ]]; then
  echo "profile-ibox: no systemd as PID 1 — not an InstaBox VM" >&2; exit 2
fi
if [[ ! -f /etc/os-release ]] || ! grep -q '^ID=debian' /etc/os-release; then
  echo "profile-ibox: /etc/os-release is not Debian — not an InstaBox VM" >&2; exit 2
fi
if [[ "${HOME:-}" != "/data/home" ]]; then
  echo "profile-ibox: HOME=$HOME (want /data/home) — not an InstaBox VM" >&2; exit 2
fi

# XDG roots (ibox layout — HOME-based, /data/home is the persistent disk).
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_BIN_HOME="${XDG_BIN_HOME:-$HOME/.local/bin}"
export XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_BIN_HOME
# NODE_DIR lives in platform/muse/common.sh (muse-only); define it here.
NODE_DIR="${NODE_DIR:-$XDG_DATA_HOME/node}"
# JAVA_HOME lives in platform/repl/common.sh (repl-only); define it here.
# Single-major home: installing a JDK replaces whatever major sits there.
# The Debian image presets JAVA_HOME to the system JDK
# (/usr/lib/jvm/java-21-openjdk-amd64), and install_java replaces its JDK
# home wholesale (rm -rf) — inheriting that preset would aim the delete
# at the system JDK (proved on xbotz 2026-12-07: the rm failed on
# permissions only because exec runs as non-root user). Keep a preset
# only when it already points inside the managed tree; otherwise force
# the toolkit home. The operator knob for the major is JAVA_MAJOR, not
# JAVA_HOME.
case "${JAVA_HOME:-}" in
  "$HOME"/*) ;;
  *) JAVA_HOME="$XDG_DATA_HOME/java" ;;
esac
# HERMES_HOME (venv, config, state) — the toolskit home, not the repl
# workspace path. install_hermes wipes + reinstalls this dir.
HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
HERMES_LAUNCHER_DIR="${HERMES_LAUNCHER_DIR:-$HERMES_HOME/hermes-agent/.hermes/bin}"
# OLLAMA_INSTALL_DIR / OLLAMA_MODELS live in platform/repl/common.sh
# and platform/muse/common.sh; define them here. Same guard as
# JAVA_HOME: install_ollama replaces the install dir wholesale
# (rm -rf), so a preset pointing outside the managed tree must never
# be inherited (no such preset exists on xbotz today — this is the
# java lesson applied before it can bite).
case "${OLLAMA_INSTALL_DIR:-}" in
  "$HOME"/*) ;;
  *) OLLAMA_INSTALL_DIR="$XDG_DATA_HOME/ollama" ;;
esac
OLLAMA_MODELS="${OLLAMA_MODELS:-$OLLAMA_INSTALL_DIR/models}"
# clean() defaults — every var a clean_* function reads bare must have a
# profile-level default. instabox exec runs non-interactive bash -lc and
# Debian's default .bashrc returns early there, so the toolskit rc block
# (where these vars also live) is never sourced at clean time; a var that
# only exists in the rc block is an unbound-variable abort under set -u
# (proved by --clean --all on xbotz 2026-12-08: OPENCODE_CONFIG_DIR
# aborted run 1 at cleanup.sh:208).
OPENCODE_CONFIG_DIR="${OPENCODE_CONFIG_DIR:-$XDG_CONFIG_HOME/opencode}"
# npm's global prefix (tarball node: the node install dir). clean_* uses it
# bare to uninstall global packages; muse sets the same shape in common.sh.
NPM_GLOBAL_PREFIX="${NPM_GLOBAL_PREFIX:-${npm_config_prefix:-$NODE_DIR}}"
# Tailscale connect lane: the :6800 OpenSSH store + the tailscale state
# dirs. RS_DIR IS ~/.ssh on ibox (phase_openssh writes sshd_config +
# sshd-6800.pid there). The tailscale dirs are the system layout —
# tailscaled is the official apt install, state in /var/lib/tailscale.
RS_DIR="${RS_DIR:-$HOME/.ssh}"
RS_PORT="${RS_PORT:-6800}"
TS_DATA_DIR="${TS_DATA_DIR:-/var/lib/tailscale}"
TS_STATE_DIR="${TS_STATE_DIR:-/var/lib/tailscale}"
# TS_SOCKET is deliberately NOT defaulted here: clean_tailscale keys its
# tailscaled kill on a set TS_SOCKET, and on ibox the socket belongs to
# the SYSTEM tailscaled (official apt install, systemd unit) — clean must
# never pkill it. Leaving TS_SOCKET unset is the "do not touch the system
# daemon" signal; the identity message still resolves via TS_STATE_DIR.
# The toolkit OpenSSH lane's systemd unit (phase_openssh): clean_tailscale
# stops + disables it before deleting the lane's config.
SSHD_UNIT="${SSHD_UNIT:-sshd-6800.service}"

# Platform identity for the shared rc writer (mirrors profile-muse.sh):
# this box is not Replit, the rc target is ~/.bashrc, and the wiring
# registries start empty. Installers (tools/*.sh) call record_tool_* /
# wire_tool and read REPLIT_MODE — all of it must exist here, because the
# ibox profile does not source platform/muse/common.sh.
REPLIT_MODE=false
BASHRC="$HOME/.bashrc"
declare -A _PRESET_ENV=()
while IFS= read -r _env_name; do
  [[ "$_env_name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && _PRESET_ENV["$_env_name"]="${!_env_name}"
done < <(compgen -e)
_TOOL_ENV_VARS=()
_TOOL_PATH_DIRS=()
declare -A _WIRE_OWNER=()
record_tool_env_vars() {
  local v
  for v in "$@"; do
    [[ " ${_TOOL_ENV_VARS[*]-} " == *" $v "* ]] || _TOOL_ENV_VARS+=("$v")
  done
}
record_tool_path_dirs() {
  local d
  for d in "$@"; do
    [[ " ${_TOOL_PATH_DIRS[*]-} " == *" $d "* ]] || _TOOL_PATH_DIRS+=("$d")
  done
}
wire_tool() {
  # Ownership map for --clean; record it so clean can resolve line owners.
  local tool="$1"; shift
  local item
  for item in "$@"; do
    [[ "$item" == "--" ]] && continue
    [[ -n "${_WIRE_OWNER[$item]:-}" ]] && _WIRE_OWNER["$item"]+="," || true
    _WIRE_OWNER["$item"]+="$tool"
  done
}
# Ownership resolution for --clean (mirrors platform/muse/common.sh and
# platform/repl/common.sh): strip_tool_wiring in cleanup.sh resolves each
# rc-block line's owner through these. Without them a per-target
# --clean <tool> dies "command not found" under set -e (the `all` path
# uses strip_rc_block, not strip_tool_wiring, so --clean --all never hit it).
env_var_owner()  { printf '%s' "${_WIRE_OWNER[$1]:-}"; }
path_dir_owner() { printf '%s' "${_WIRE_OWNER[$1]:-}"; }
owned_only_by(){
  # True when EVERY owner in comma-joined $1 appears in space-joined $2.
  # Empty owner list -> false (unregistered lines are always kept).
  local owners cleaned it
  owners="${1//,/ }"
  [[ -n "${owners// /}" ]] || return 1
  cleaned=" $2 "
  for it in $owners; do
    [[ "$cleaned" == *" $it "* ]] || return 1
  done
  return 0
}

seed_tool_wiring() {
  # Static ownership registrations (mirrors the wire_tool calls in the
  # install functions) so --clean can resolve line owners without
  # running an installer. wire_tool is an idempotent map assignment.
  # Same shape as muse/repl common.sh seed_tool_wiring, adapted to the
  # ibox paths (no repl $WORKSPACE/node_modules/.bin entry, no
  # hermes-chromium AGENT_BROWSER_EXECUTABLE_PATH re-derivation).
  wire_tool uv UV_PYTHON_DOWNLOADS UV_PYTHON_PREFERENCE PYTHONPATH -- "$XDG_BIN_HOME"
  wire_tool android JAVA_HOME ANDROID_HOME JAVA_TOOL_OPTIONS -- "$JAVA_HOME/bin" "$SDK/cmdline-tools/latest/bin" "$SDK/platform-tools" "$XDG_BIN_HOME"
  wire_tool node NODE_DIR npm_config_prefix "${_TLS_ENV_VARS[@]}" -- "$NODE_DIR/bin" "$XDG_BIN_HOME"
  wire_tool opencode OPENCODE_CONFIG_DIR -- "$XDG_BIN_HOME"
  wire_tool ollama OLLAMA_INSTALL_DIR OLLAMA_MODELS -- "$XDG_BIN_HOME"
  wire_tool claude CLAUDE_CONFIG_DIR -- "$XDG_BIN_HOME"
  wire_tool hermes HERMES_HOME HERMES_MANAGED_DIR -- "$XDG_BIN_HOME" "$HERMES_LAUNCHER_DIR"
  wire_tool rclone -- "$XDG_BIN_HOME"
  wire_tool qbt -- "$XDG_BIN_HOME"
  wire_tool aria2 -- "$XDG_BIN_HOME"
  wire_tool ffmpeg -- "$XDG_BIN_HOME"
  wire_tool 7z -- "$XDG_BIN_HOME"
  wire_tool cloudflared -- "$XDG_BIN_HOME"
  wire_tool tailscale TS_DATA_DIR TS_STATE_DIR TS_SOCKET TS_LOG -- "$XDG_BIN_HOME"
  wire_tool sshx -- "$XDG_BIN_HOME"
  wire_tool camofox CAMOUFOX_INSTALL_DIR -- "$XDG_BIN_HOME"
  wire_tool moli MOLI_HOME MOLI_BIN -- "$XDG_BIN_HOME"
  wire_tool tor TOR_HOME TOR_BIN_DIR -- "$TOR_BIN_DIR"
  wire_tool hermes-chromium -- "$XDG_BIN_HOME"
}

_SETUP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$_SETUP_DIR/../.." && pwd)"
SETUP_ENTRY="$REPO_ROOT/install.sh"  # the unified entry (install.sh); camofox's launcher shim bakes it in
# SCRIPTS_DIR lives in platform/repl/profile-repl.sh (repl-only);
# define it here — install_moli references it in
# their closing ok line, and under set -u an unset SCRIPTS_DIR dies
# AFTER the binary is installed.
SCRIPTS_DIR="$REPO_ROOT/scripts"
_COMMON_DIR="$REPO_ROOT/platform/_common"
_TOOLS_DIR="$REPO_ROOT/tools"
source "$_COMMON_DIR/core.sh"     # step/ok/skip/warn/die, need_cmd
source "$_COMMON_DIR/versions.sh" # shared pins (NODE_MAJOR, TS_VERSION, ...)
source "$_COMMON_DIR/bin.sh"      # symlink_bins
source "$_COMMON_DIR/rc.sh"       # record_tool_path_dirs / wire_tool (node lane)
source "$_COMMON_DIR/root.sh"     # install manifest (manifest_sweep, used by clean)
source "$_COMMON_DIR/cleanup.sh"  # per-tool cleanup (--clean)
source "$_COMMON_DIR/tailscale-relogin.sh"  # install_tailscale_relogin (muse + ibox)
source "$_TOOLS_DIR/node.sh"      # install_node (fallback when no system node)
source "$_TOOLS_DIR/uv.sh"        # install_uv
source "$_TOOLS_DIR/7z.sh"        # install_7z
source "$_TOOLS_DIR/rclone.sh"    # install_rclone
source "$_TOOLS_DIR/ffmpeg.sh"    # install_ffmpeg
source "$_TOOLS_DIR/cloudflared.sh"  # install_cloudflared
source "$_TOOLS_DIR/sshx.sh"        # install_sshx
source "$_TOOLS_DIR/aria2c.sh"      # install_aria2
source "$_TOOLS_DIR/claude.sh"      # install_claude
source "$_TOOLS_DIR/opencode.sh"    # install_opencode
source "$_TOOLS_DIR/qbittorrent.sh"  # install_qbt
source "$_TOOLS_DIR/java.sh"        # install_java_tools, java_major_of, ensure_java
source "$_TOOLS_DIR/android.sh"     # install_android_tools (needs java.sh + $WORKSPACE + $SDK)
source "$_TOOLS_DIR/ollama.sh"      # install_ollama
source "$_TOOLS_DIR/moli.sh"        # install_moli
source "$_TOOLS_DIR/tor.sh"         # install_tor (TOR_HOME/TOR_VERSION defined here)
source "$_TOOLS_DIR/camofox.sh"     # install_camofox (npm-global; Nix steps skipped off repl)
source "$_TOOLS_DIR/hermes.sh"      # install_hermes
source "$_TOOLS_DIR/hermes_chromium.sh"  # clean_hermes_chromium (clean() calls it; without this the function is undefined on ibox)
source "$_TOOLS_DIR/podman.sh"      # install_podman (static bundle + keeper)

SERVICE_USER="$(id -un)"
if [[ $EUID -eq 0 ]]; then SUDO=""; else
  SUDO="sudo -n"
  $SUDO true 2>/dev/null || die "passwordless sudo required (run as root or fix sudoers for $SERVICE_USER)"
fi

TS_HOSTNAME="$(hostname)"
TS_SSH=0 VERIFY=0 SELECTED=0 DO_ALL=0 DO_ALL=0
# --clean state (mirrors repl/common.sh): CLEAN_TARGET empty means a bare
# --clean, which this profile rejects (no pick-menu here); an explicit
# target ('all' or a tool name) runs confirm_clean + clean and exits.
# _BACKUPS_TAKEN / _CLEAN_SKIPPED / CLEAN_TOOLS are the accumulator arrays
# clean() reads — they must exist (set -u) even though this profile never
# opens the menu that fills CLEAN_TOOLS.
CLEAN=false CLEAN_TARGET="" YES=false
_BACKUPS_TAKEN=() _CLEAN_SKIPPED=() CLEAN_TOOLS=()
# TLS CA env var names the node lane owns in the rc block (seed_tool_wiring
# expands this; empty here — the ibox node installer registers none).
_TLS_ENV_VARS=()
# WORKSPACE is the general box pattern (~/workspace); create it when
# missing (user rule 2026-12-08). The Android lane needs it for the
# disk check and local.properties. It can be root-owned (created by an
# earlier root run) while the ibox exec user is `user`, so re-own it
# to the current user when it is not writable.
WORKSPACE="${WORKSPACE:-$HOME/workspace}"
mkdir -p "$WORKSPACE"
if [[ ! -w "$WORKSPACE" ]]; then
  ${SUDO:-} chown "$(id -un):$(id -gn)" "$WORKSPACE" 2>/dev/null \
    || warn "cannot chown $WORKSPACE — Android local.properties may fail"
fi
# Android SDK home (same shape as the repl profile).
SDK="${SDK:-$XDG_DATA_HOME/android-sdk}"
ANDROID_HOME="${ANDROID_HOME:-$SDK}"
DO_TS=0 DO_NODE=0 DO_UV=0 DO_7Z=0 DO_RCLONE=0 DO_FFMPEG=0 DO_CLOUDFLARED=0 DO_SSHX=0 DO_ARIA2C=0 DO_CLAUDE=0 DO_OPENCODE=0 DO_QBITTORRENT=0 DO_JAVA=0 DO_ANDROID=0 DO_OLLAMA=0 DO_MOLI=0 DO_TOR=0 DO_CAMOFOX=0 DO_HERMES=0 DO_PODMAN=0 DO_FMJS=0 DO_OPENSSH=0 DO_TS_CONNECT=0
FMJS_ROOT="$HOME"
FMJS_PORT=8091
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ts-hostname) TS_HOSTNAME="$2"; shift 2 ;;
    --ts-ssh)      TS_SSH=1; shift ;;
    --ts-connect)  DO_TS_CONNECT=1; SELECTED=1; shift ;;
    --ts)          DO_TS=1; SELECTED=1; shift ;;
    --node)        DO_NODE=1; SELECTED=1; shift ;;
    --uv)          DO_UV=1; SELECTED=1; shift ;;
    --7z)          DO_7Z=1; SELECTED=1; shift ;;
    --rclone)      DO_RCLONE=1; SELECTED=1; shift ;;
    --ffmpeg)      DO_FFMPEG=1; SELECTED=1; shift ;;
    --cloudflared) DO_CLOUDFLARED=1; SELECTED=1; shift ;;
    --sshx)        DO_SSHX=1; SELECTED=1; shift ;;
    --aria2c|--aria2) DO_ARIA2C=1; SELECTED=1; shift ;;
    --claude)      DO_CLAUDE=1; SELECTED=1; shift ;;
    --opencode)    DO_OPENCODE=1; SELECTED=1; shift ;;
    --qbittorrent|--qbt) DO_QBITTORRENT=1; SELECTED=1; shift ;;
    --java)        DO_JAVA=1; SELECTED=1; shift ;;
    --android-tools|--android) DO_ANDROID=1; SELECTED=1; shift ;;
    --ollama)      DO_OLLAMA=1; SELECTED=1; shift ;;
    --moli)        DO_MOLI=1; SELECTED=1; shift ;;
    --tor)         DO_TOR=1; SELECTED=1; shift ;;
    --camofox)     DO_CAMOFOX=1; SELECTED=1; shift ;;
    --hermes)      DO_HERMES=1; SELECTED=1; shift ;;
    --podman)      DO_PODMAN=1; SELECTED=1; shift ;;
    --fmjs)        DO_FMJS=1; SELECTED=1; shift ;;
    --openssh)     DO_OPENSSH=1; SELECTED=1; shift ;;
    --all)         DO_ALL=1; SELECTED=1; shift ;;
    -c|--clean)
      CLEAN=true
      # Optional target: 'all' (or --all) = full wipe, a tool name =
      # single tool. No target (bare --clean) leaves CLEAN_TARGET empty
      # and the dispatch below rejects it (no pick-menu on ibox).
      if [[ $# -gt 1 ]]; then
        case "$2" in
          all|--all) CLEAN_TARGET="all"; shift 2 ;;
          -y|--yes)  shift ;;  # consumed by the loop on the next pass
          -*)        die "--clean takes 'all' or a tool target: use '--clean <target> <flags>' (got '$2' after --clean)" ;;
          *)         CLEAN_TARGET="$2"; shift 2 ;;
        esac
      else
        shift
      fi
      ;;
    -y|--yes)      YES=true; shift ;;
    --help)
      # Print the header comment (everything up to the first code line).
      awk '/^set -euo pipefail/{exit} {print}' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    --fmjs-root)   FMJS_ROOT="$2"; shift 2 ;;
    --fmjs-port)   FMJS_PORT="$2"; shift 2 ;;
    --verify)      VERIFY=1; shift ;;
    --user|--user=*) die "--user is not a flag of the ibox profile (the box user is fixed and detected: $SERVICE_USER)" ;;
    *) echo "profile-ibox: unknown arg: $1" >&2; exit 2 ;;
  esac
done
# --verify is a read-only mode: combining it with a phase flag used to
# silently ignore the phases (only verify ran). Fail loudly instead.
if [[ $VERIFY -eq 1 && $SELECTED -gt 0 ]]; then
  die "--verify is read-only — do not combine it with a phase flag (--ts, --node, --uv, --7z, --rclone, --ffmpeg, --cloudflared, --sshx, --aria2c, --claude, --opencode, --qbittorrent, --java, --android-tools, --ollama, --moli, --tor, --camofox, --hermes, --podman, --fmjs, --openssh, --ts-connect, --all)"
fi
# One SSH lane per VM (fleet rule 2026-12-03): Tailscale SSH and the
# OpenSSH lane are mutually exclusive.
if [[ $DO_OPENSSH -eq 1 && $TS_SSH -eq 1 ]]; then
  die "--openssh and --ts-ssh are mutually exclusive (one SSH lane per VM)"
fi
# --clean is terminal and exclusive: it removes, never installs. It must
# not run alongside --verify or any install phase flag, and a bare
# --clean needs an explicit target — there is no pick-menu on ibox (the
# repl menu lives in ui_menu.sh; ibox runs non-interactively via
# instabox exec, so a menu would never open here anyway).
if [[ "$CLEAN" == true ]]; then
  [[ $VERIFY -eq 1 ]] && die "--clean and --verify are mutually exclusive"
  [[ $SELECTED -gt 0 ]] && die "--clean is exclusive — do not combine it with install phase flags"
  [[ -z "$CLEAN_TARGET" ]] && die "bare --clean needs an explicit target: '--clean all -y' to wipe everything, '--clean <tool>' for one tool"
  confirm_clean
  clean
  exit 0
fi
# --all: every tool phase + the base setup. --openssh and --ts-ssh are
# deliberately NOT part of --all (opt-in SSH lanes, mutually exclusive).
if [[ $DO_ALL -eq 1 ]]; then
  DO_TS=1; DO_NODE=1; DO_FMJS=1; DO_TS_CONNECT=1
  DO_UV=1; DO_7Z=1; DO_RCLONE=1; DO_FFMPEG=1; DO_CLOUDFLARED=1; DO_SSHX=1; DO_ARIA2C=1; DO_CLAUDE=1; DO_OPENCODE=1; DO_QBITTORRENT=1; DO_JAVA=1; DO_ANDROID=1; DO_OLLAMA=1; DO_MOLI=1; DO_TOR=1; DO_CAMOFOX=1; DO_HERMES=1; DO_PODMAN=1
fi
if [[ $SELECTED -eq 0 ]]; then
  DO_TS=1; DO_NODE=1; DO_FMJS=1; DO_TS_CONNECT=1
fi

phase_apt() {
  step "apt prerequisites (curl, ca-certificates, git)"
  need_cmd curl
  $SUDO apt-get update -qq \
    || die "apt-get update failed"
  $SUDO apt-get install -y -qq curl ca-certificates git \
    || die "apt-get install failed"
  ok "apt prerequisites present"
}

phase_ts() {
  step "Tailscale (detect-and-reuse)"
  if systemctl is-active --quiet tailscaled 2>/dev/null; then
    ok "tailscaled already active ($(tailscale version 2>/dev/null | head -1))"
    return 0
  fi
  if command -v tailscale >/dev/null 2>&1; then
    ok "tailscale binary present ($(tailscale version 2>/dev/null | head -1)), enabling unit"
    $SUDO systemctl enable --now tailscaled \
      || die "could not start tailscaled"
    ok "tailscaled active"
    return 0
  fi
  # Pinned tarball, never curl|sh: same TS_VERSION + published .sha256
  # sidecar as the muse/repl lane. The tarball ships the systemd unit.
  step "installing tailscale $TS_VERSION (pinned tarball)"
  local _arch _tar _tmp _want _got
  case "$(uname -m)" in
    x86_64|amd64)   _arch="amd64" ;;
    aarch64|arm64)  _arch="arm64" ;;
    *)              die "tailscale: unsupported arch $(uname -m)" ;;
  esac
  _tar="tailscale_${TS_VERSION}_${_arch}.tgz"
  _tmp="$(mktemp -d)"
  curl -fsSL "$TS_PKGS_BASE/$_tar" -o "$_tmp/$_tar" \
    || die "tailscale tarball download failed"
  _want="$(curl -fsSL "$TS_PKGS_BASE/$_tar.sha256" | cut -d' ' -f1)" \
    || die "tailscale checksum download failed"
  _got="$(sha256sum "$_tmp/$_tar" | cut -d' ' -f1)"
  [[ -n "$_want" && "$_want" == "$_got" ]] \
    || die "tailscale tarball checksum mismatch (want $_want, got $_got)"
  tar --no-same-owner -xzf "$_tmp/$_tar" -C "$_tmp" \
    || die "tailscale tarball extract failed"
  local _dir="$_tmp/tailscale_${TS_VERSION}_${_arch}"
  $SUDO install -m 0755 "$_dir/tailscale" "$_dir/tailscaled" /usr/local/bin/ \
    || die "tailscale binary install failed"
  $SUDO install -m 0644 "$_dir/systemd/tailscaled.service" /etc/systemd/system/ \
    || die "tailscaled unit install failed"
  $SUDO install -m 0644 "$_dir/systemd/tailscaled.defaults" /etc/default/tailscaled \
    || die "tailscaled defaults install failed"
  rm -rf "$_tmp"
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now tailscaled \
    || die "could not start tailscaled"
  ok "tailscaled installed + active ($(tailscale version 2>/dev/null | head -1))"
}

phase_node() {
  step "Node.js (detect-and-reuse)"
  # The reuse test is the MAJOR, not mere presence: the toolskit uses
  # Node latest (NODE_MAJOR=$NODE_MAJOR) and a box whose only node is
  # the image's system node (v22 on the ibox image) must get the managed
  # v$NODE_MAJOR install, not a "system node present" pass.
  if command -v node >/dev/null 2>&1; then
    local _have_major
    _have_major="$(node --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
    if [[ "$_have_major" == "$NODE_MAJOR" ]]; then
      ok "node already installed: $(node --version) ($(command -v node))"
      return 0
    fi
    step "node v${_have_major:-unknown} present, want major $NODE_MAJOR — managed install"
  fi
  # install_node already reports the managed version from $NODE_DIR/bin/node;
  # do not re-probe via `node --version` here — PATH may still resolve the
  # old system node until the shell is reloaded.
  install_node
}

phase_uv() {
  step "uv (detect-and-reuse)"
  if command -v uv >/dev/null 2>&1; then
    local _have
    _have="$(uv --version 2>/dev/null | awk '{print $2}')"
    if [[ "$_have" == "$UV_VERSION" ]]; then
      ok "uv already installed: $(uv --version 2>/dev/null | head -1)"
      return 0
    fi
    step "uv $_have present, pinned is $UV_VERSION — reinstalling"
  fi
  install_uv
}

phase_7z() {
  step "7z (detect-and-reuse)"
  if command -v 7z >/dev/null 2>&1; then
    local _have
    # 7z prints a blank first line; the version banner is on line 2.
    # The || true keeps pipefail from aborting when the banner is absent.
    _have="$(7z 2>&1 | head -2 | grep -oE '[0-9]+\.[0-9]+' | head -1 || true)"
    if [[ "$_have" == "$SEVENZ_VERSION" ]]; then
      ok "7z already installed: 7z $_have"
      return 0
    fi
    step "7z ${_have:-unknown} present, pinned is $SEVENZ_VERSION — reinstalling"
  fi
  install_7z
}

phase_rclone() {
  step "rclone (detect-and-reuse)"
  if command -v rclone >/dev/null 2>&1; then
    local _have
    _have="$(rclone --version 2>/dev/null | head -1 | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
    if [[ "$_have" == "v$RCLONE_VERSION" ]]; then
      ok "rclone already installed: rclone $_have"
      return 0
    fi
    step "rclone ${_have:-unknown} present, pinned is v$RCLONE_VERSION — reinstalling"
  fi
  # install_rclone needs unzip, which the image does not ship; the
  # phase_apt prerequisites (curl, ca-certificates, git) do not cover
  # it, so install it here like phase_openssh does for openssh-server.
  if ! command -v unzip >/dev/null 2>&1; then
    step "unzip missing — installing (rclone prerequisite)"
    $SUDO apt-get update -qq || warn "apt-get update failed (continuing)"
    $SUDO apt-get install -y -qq unzip || die "unzip install failed"
  fi
  install_rclone
}

phase_ffmpeg() {
  step "FFmpeg (detect-and-reuse)"
  if command -v ffmpeg >/dev/null 2>&1; then
    local _have
    _have="$(ffmpeg -version 2>/dev/null | head -1 | grep -oE 'N-[0-9]+-g[0-9a-f]+' | head -1 || true)"
    if [[ "$_have" == "$FFMPEG_VERSION" ]]; then
      ok "ffmpeg already installed: ffmpeg $_have"
      return 0
    fi
    step "ffmpeg ${_have:-unknown} present, pinned is $FFMPEG_VERSION — reinstalling"
  fi
  install_ffmpeg
}

phase_cloudflared() {
  step "cloudflared (detect-and-reuse)"
  if command -v cloudflared >/dev/null 2>&1; then
    local _have
    _have="$(cloudflared --version 2>/dev/null | head -1 | grep -oE '[0-9]{4}\.[0-9]+\.[0-9]+' | head -1 || true)"
    if [[ "$_have" == "$CLOUDFLARED_VERSION" ]]; then
      ok "cloudflared already installed: cloudflared $_have"
      return 0
    fi
    step "cloudflared ${_have:-unknown} present, pinned is $CLOUDFLARED_VERSION — reinstalling"
  fi
  install_cloudflared
}

phase_sshx() {
  step "sshx (detect-and-reuse)"
  # No version pin upstream (versionless S3 tarball, no checksum):
  # presence + a working --version is the reuse test.
  if command -v sshx >/dev/null 2>&1 && sshx --version >/dev/null 2>&1; then
    ok "sshx already installed: $(sshx --version 2>&1 | head -1)"
    return 0
  fi
  install_sshx
}

phase_aria2c() {
  step "aria2c (detect-and-reuse)"
  if command -v aria2c >/dev/null 2>&1; then
    local _have
    _have="$(aria2c --version 2>/dev/null | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
    if [[ "$_have" == "$ARIA2_VERSION" ]]; then
      ok "aria2c already installed: aria2c $_have"
      return 0
    fi
    step "aria2c ${_have:-unknown} present, pinned is $ARIA2_VERSION — reinstalling"
  fi
  # install_aria2 needs unzip; the phase_apt prerequisites do not
  # cover it, so install it here like the rclone phase does.
  if ! command -v unzip >/dev/null 2>&1; then
    step "unzip missing — installing (aria2c prerequisite)"
    $SUDO apt-get update -qq || warn "apt-get update failed (continuing)"
    $SUDO apt-get install -y -qq unzip || die "unzip install failed"
  fi
  install_aria2
}

phase_claude() {
  step "Claude Code (detect-and-reuse)"
  if command -v claude >/dev/null 2>&1; then
    local _have
    _have="$(claude --version 2>/dev/null | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
    if [[ "$_have" == "$CLAUDE_VERSION" ]]; then
      ok "claude already installed: claude $_have"
      return 0
    fi
    step "claude ${_have:-unknown} present, pinned is $CLAUDE_VERSION — reinstalling"
  fi
  install_claude
}


phase_opencode() {
  step "OpenCode (detect-and-reuse)"
  if command -v opencode >/dev/null 2>&1; then
    local _have
    _have="$(opencode --version 2>/dev/null | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
    if [[ "$_have" == "$OPENCODE_VERSION" ]]; then
      ok "opencode already installed: opencode $_have"
      return 0
    fi
    step "opencode ${_have:-unknown} present, pinned is $OPENCODE_VERSION — reinstalling"
  fi
  install_opencode
}

phase_qbittorrent() {
  step "qBittorrent-nox (detect-and-reuse)"
  if command -v qbittorrent-nox >/dev/null 2>&1; then
    local _have _want
    _have="$(qbittorrent-nox --version 2>/dev/null | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
    # QBT_VERSION is "5.3.1_v2.1.3" (upstream qBittorrent + static
    # build suffix); the binary reports only the qBittorrent part.
    _want="${QBT_VERSION%%_*}"
    if [[ "$_have" == "$_want" ]]; then
      ok "qbittorrent-nox already installed: qbittorrent-nox $_have"
      return 0
    fi
    step "qbittorrent-nox ${_have:-unknown} present, pinned is $_want — reinstalling"
  fi
  install_qbt
}

phase_java() {
  step "Java (detect-and-reuse)"
  # The JDK is pinned by MAJOR only (Temurin latest GA for $JAVA_MAJOR),
  # so the reuse test is the major, not a patch version — java_major_of
  # is the installer's own helper for exactly this.
  if [[ "$(java_major_of "$JAVA_HOME/bin/java")" == "$JAVA_MAJOR" ]]; then
    ok "java already installed: Java $JAVA_MAJOR ($("$JAVA_HOME/bin/java" --version 2>&1 | grep -v '^Picked up' | head -1))"
    return 0
  fi
  # install_java needs wget, which the Debian image does not ship; the
  # phase_apt prerequisites do not cover it, so install it here like
  # the rclone phase does for unzip.
  if ! command -v wget >/dev/null 2>&1; then
    step "wget missing — installing (java prerequisite)"
    $SUDO apt-get update -qq || warn "apt-get update failed (continuing)"
    $SUDO apt-get install -y -qq wget || die "wget install failed"
  fi
  install_java_tools
}

phase_android() {
  step "Android SDK (detect-and-reuse)"
  # Reuse test: adb present + the pinned platform installed. The
  # installer (install_android_tools) re-installs cmdline-tools + Java
  # and re-accepts licenses on a fresh run, so this cheap check is the
  # idempotency guard. Install only — no emulator, no device, no
  # service. (User rule 2026-12-08, reversing the warn-only: the
  # toolskit uses latest versions and some projects need the latest
  # SDK to be compatible.)
  if [[ -x "$SDK/platform-tools/adb" ]] \
     && [[ -d "$SDK/platforms/$ANDROID_PLATFORM" ]] \
     && [[ -f "$WORKSPACE/local.properties" ]]; then
    ok "android SDK already installed: $ANDROID_PLATFORM ($SDK)"
    return 0
  fi
  install_android_tools
}

phase_ollama() {
  step "Ollama (detect-and-reuse)"
  # install_ollama has no self-detect — it always re-downloads the
  # ~700 MB tarball. The phase detect is what makes a re-run cheap.
  if command -v ollama >/dev/null 2>&1; then
    local _have
    # --version warns about the (not running) server on line 1 and
    # reports the client version on line 2, so grep the whole output,
    # not just the first line.
    _have="$(ollama --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
    if [[ "$_have" == "$OLLAMA_VERSION" ]]; then
      ok "ollama already installed: ollama $_have"
      return 0
    fi
    step "ollama ${_have:-unknown} present, pinned is $OLLAMA_VERSION — reinstalling"
  fi
  # install_ollama needs zstd and installs it with a bare apt-get
  # (it assumes root); on ibox exec runs as non-root user with
  # passwordless sudo, so install it here first with $SUDO — the
  # installer's own block then finds it present and skips.
  if ! command -v zstd >/dev/null 2>&1; then
    step "zstd missing — installing (ollama prerequisite)"
    $SUDO apt-get update -qq || warn "apt-get update failed (continuing)"
    $SUDO apt-get install -y -qq zstd || die "zstd install failed"
  fi
  install_ollama
}

phase_moli() {
  step "Moli (detect-and-reuse)"
  # Mirror the installer's own reuse test (moli --version prints
  # "moli <version>" exactly). The installer re-checks internally,
  # so this is the cheap path, not the only guard.
  if [[ -x "$MOLI_BIN" ]] \
     && [[ "$("$MOLI_BIN" --version 2>/dev/null || true)" == "moli $MOLI_VERSION" ]]; then
    ok "moli already installed: moli $MOLI_VERSION ($MOLI_BIN)"
    return 0
  fi
  install_moli
}

phase_tor() {
  step "Tor (detect-and-reuse)"
  # Mirror the installer's own reuse test (the bundle binary with
  # its own lib dir on LD_LIBRARY_PATH, not the launcher shim).
  if [[ -x "$TOR_HOME/bundle/tor/tor" ]] \
     && [[ "$(LD_LIBRARY_PATH="$TOR_HOME/bundle/tor" "$TOR_HOME/bundle/tor/tor" --version 2>/dev/null | head -1 || true)" == "Tor version $TOR_VERSION"* ]]; then
    ok "tor already installed: tor $TOR_VERSION ($TOR_HOME/bundle)"
    return 0
  fi
  install_tor
}

phase_camofox() {
  step "Camofox (detect-and-reuse)"
  # The installer is pinned ($CAMOFOX_VERSION) and idempotent; the
  # phase's cheap check is the npm-global package version. The Nix
  # closure is repl-only and skipped here (tools/camofox.sh) — the
  # system libs come from apt.
  local _installed
  _installed=$(npm list -g @askjo/camofox-browser --depth=0 2>/dev/null | grep -oE '@askjo/camofox-browser@[0-9.]+' | head -1 || true)
  if [[ "$_installed" == "@askjo/camofox-browser@$CAMOFOX_VERSION" ]]; then
    ok "camofox already installed: $CAMOFOX_VERSION (npm-global)"
    return 0
  fi
  install_camofox
}

phase_hermes() {
  step "Hermes (detect-and-reuse)"
  # No version pin (upstream installer, rolling) — presence of the
  # launcher is the reuse test. The installer itself wipes + reinstalls
  # on a fresh run, so this cheap check is the idempotency guard.
  if command -v hermes >/dev/null 2>&1; then
    ok "hermes already installed: $(command -v hermes)"
    return 0
  fi
  install_hermes
}

phase_podman() {
  step "Podman (detect-and-reuse)"
  # Mirror the installer's own reuse test (static bundle binary at
  # the pinned version). Static was chosen because it is the easiest
  # setup (user decision); the keeper survives redeploys.
  local _podman_bin="$HOME/podman-static/podman-linux-amd64/usr/local/bin/podman"
  if [[ -x "$_podman_bin" ]] \
     && "$_podman_bin" --version 2>/dev/null | grep -q "$PODMAN_VERSION"; then
    ok "podman already installed: static $PODMAN_VERSION ($_podman_bin)"
    return 0
  fi
  install_podman
}

phase_fmjs() {
  step "file-manager.js unit (:$FMJS_PORT, root $FMJS_ROOT)"
  local src="$REPO_ROOT/tools/file-manager.js"
  [[ -f "$src" ]] || die "tools/file-manager.js not in repo tree ($src)"
  [[ -n "${FMJS_PW:-}" ]] || die "FMJS_PW is empty — export it (drawer) and re-run; no default password"
  local dst_dir="$XDG_DATA_HOME/file-manager"
  local dst="$dst_dir/file-manager.js"
  mkdir -p "$dst_dir"
  cp -a "$src" "$dst"
  local node_bin
  node_bin="$(command -v node)" || die "node not found — run --node first"
  # Secret lands ONLY in a mode-600 EnvironmentFile, never in the unit.
  local env_dir="$XDG_CONFIG_HOME/file-manager"
  local env_file="$env_dir/env"
  mkdir -p "$env_dir"
  umask 077
  cat > "$env_file" <<EOF
AUTH_PWD=$FMJS_PW
ROOT_DIR=$FMJS_ROOT
PORT=$FMJS_PORT
EOF
  chmod 600 "$env_file"
  $SUDO tee /etc/systemd/system/file-manager.service >/dev/null <<EOF
[Unit]
Description=file-manager.js (rotation transport, tailnet :$FMJS_PORT)
After=network-online.target tailscaled.service
Wants=network-online.target
[Service]
Type=simple
User=$SERVICE_USER
EnvironmentFile=$env_file
ExecStart=$node_bin $dst
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now file-manager \
    || die "could not start file-manager"
  sleep 2
  if ss -ltn 2>/dev/null | grep -q ":$FMJS_PORT "; then
    ok "file-manager listening on :$FMJS_PORT"
  else
    warn "file-manager unit started but :$FMJS_PORT is not listening — check journalctl -u file-manager"
  fi
  # 401 without auth is the expected proof the server is up (auth on).
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$FMJS_PORT/" || echo 000)"
  if [[ "$code" == "401" ]]; then
    ok "file-manager answers 401 without auth (expected)"
  else
    warn "file-manager HTTP check returned $code (want 401)"
  fi
}

phase_openssh() {
  step "OpenSSH lane :6800 (detect-and-reuse)"
  # Toolskit standard (fleet decision 2026-12-03): ~/.ssh is the canonical
  # store, authorized_keys plants the operator's pubkey (muse-hop by
  # default, override with RS_AUTHORIZED_KEYS), sshd :6800 with
  # PubkeyAuthentication yes + AuthorizedKeysFile, PasswordAuthentication
  # yes in config but inert (no passwords set). The box's shipped sshd on
  # :22 is left exactly as-is; this lane is a second instance on :6800
  # with its own config + unit, so the two never interfere.
  local sshdir="$HOME/.ssh"
  mkdir -p "$sshdir"
  chmod 700 "$sshdir"
  # Host key: reuse the system's — the shipped sshd on :22 already uses
  # it, so the box keeps one SSH identity on both ports. Fall back to a
  # store-generated key if the system one is ever missing.
  local hostkey="/etc/ssh/ssh_host_ed25519_key"
  if [[ ! -f "$hostkey" ]]; then
    hostkey="$sshdir/ssh_host_ed25519_key"
    if [[ ! -f "$hostkey" ]]; then
      ssh-keygen -t ed25519 -f "$hostkey" -N '' >/dev/null \
        || die "could not generate $sshdir host key"
      chmod 600 "$hostkey"
    fi
  fi
  # authorized_keys: seed the operator key (idempotent — seed_key appends
  # only when the key blob is absent).
  local hop_key="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtOrYNU7XhUsf+6dygX5j9xdDlT7hId3NO7gwi8GhBq muse-hop"
  touch "$sshdir/authorized_keys"; chmod 600 "$sshdir/authorized_keys"
  seed_key() { grep -q " $2 " "$sshdir/authorized_keys" 2>/dev/null || echo "$1" >> "$sshdir/authorized_keys"; }
  if [[ -n "${RS_AUTHORIZED_KEYS:-}" ]]; then
    while IFS= read -r line; do
      [[ -n "$line" ]] && seed_key "$line" "$(echo "$line" | awk '{print $2}')"
    done <<< "$RS_AUTHORIZED_KEYS"
  else
    seed_key "$hop_key" "$(echo "$hop_key" | awk '{print $2}')"
  fi
  # sshd_config for the :6800 lane (lives in the store, like the muse lane).
  local sftp_line=""
  [[ -x /usr/lib/openssh/sftp-server ]] && sftp_line="Subsystem sftp /usr/lib/openssh/sftp-server"
  cat > "$sshdir/sshd_config" <<EOF
Port 6800
ListenAddress 0.0.0.0
Protocol 2
HostKey $hostkey
PidFile $sshdir/sshd-6800.pid
AuthorizedKeysFile $sshdir/authorized_keys
PasswordAuthentication yes
PubkeyAuthentication yes
StrictModes yes
ChallengeResponseAuthentication no
PermitRootLogin no
AllowUsers $SERVICE_USER
UsePAM no
PermitUserEnvironment no
AllowTcpForwarding yes
ClientAliveInterval 30
ClientAliveCountMax 3
$sftp_line
EOF
  chmod 600 "$sshdir/sshd_config"
  # sshd binary: the image ships it; install if it is ever missing.
  # (Check the absolute path too: /usr/sbin is often not on the
  # guest user's PATH, so `command -v sshd` alone misses it.)
  if ! command -v sshd >/dev/null 2>&1 && [[ ! -x /usr/sbin/sshd ]]; then
    step "openssh-server missing — installing"
    $SUDO apt-get update -qq || warn "apt-get update failed (continuing)"
    $SUDO apt-get install -y -qq openssh-server || die "openssh-server install failed"
  fi
  $SUDO /usr/sbin/sshd -t -f "$sshdir/sshd_config" \
    || die "sshd_config failed validation (sshd -t)"
  $SUDO tee /etc/systemd/system/sshd-6800.service >/dev/null <<EOF
[Unit]
Description=OpenSSH lane :6800 (toolkit, authorized_keys in ~/.ssh)
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
ExecStart=/usr/sbin/sshd -D -f $sshdir/sshd_config
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now sshd-6800 \
    || die "could not start sshd-6800"
  sleep 1
  local banner=""
  banner="$(timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/6800; IFS= read -r -t 1 l <&3; echo "$l"' 2>/dev/null || true)"
  if [[ "$banner" == SSH-* ]]; then
    ok "sshd-6800 answering on :6800 ($banner)"
  else
    warn "sshd-6800 unit started but :6800 is not answering — check journalctl -u sshd-6800"
  fi
}

phase_ts_connect() {
  step "Tailnet connect (detect-and-reuse)"
  # A resumed box comes back NeedsLogin with its node key + IP retained
  # (observed 2026-12-07: BackendState NeedsLogin, TailscaleIPs still
  # [100.64.249.75]) — so `tailscale ip` alone does NOT prove online.
  # The only reliable check is BackendState == Running.
  local backend
  backend="$(tailscale status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null || echo "")"
  if [[ "$backend" == "Running" ]]; then
    ok "already on the tailnet: $(tailscale ip -4 2>/dev/null | head -1)"
    # Already online — still (re)install the relogin timer so a later
    # logout self-heals. Needs the key; without it the timer cannot
    # be installed (warn only, the node itself is fine).
    if [[ -n "${TS_AUTHKEY:-}" ]]; then
      install_tailscale_relogin "$HOME/.local/bin" "$HOME/.config" "root" \
        "tailscale" "" "$TS_HOSTNAME" "$SERVICE_USER" "" \
        "$([ $TS_SSH -eq 1 ] && echo true || echo false)" \
        || warn "tailscale-relogin install failed — Logged-out will need a manual --ts-connect"
    fi
    return 0
  fi
  [[ -n "${TS_AUTHKEY:-}" ]] || die "tailnet state is $backend and TS_AUTHKEY is empty — export it (drawer: TS_AUTHKEY_IBOX_NO_EPHER) and re-run"
  # Re-login after a resume needs root (checkprefs), and `tailscale up`
  # refuses unless every non-default pref is mentioned — operator is one,
  # so it rides along in the up command. NO --reset here: --reset drops
  # the node's tags (tag:ibox comes from the authkey) and would break
  # the ACL grants.
  $SUDO tailscale up --authkey="$TS_AUTHKEY" --hostname="$TS_HOSTNAME" --operator="$SERVICE_USER" \
    || die "tailscale up failed"
  ok "joined as $TS_HOSTNAME ($(tailscale ip -4 2>/dev/null | head -1))"
  if [[ $TS_SSH -eq 1 ]]; then
    $SUDO tailscale set --ssh || warn "tailscale set --ssh failed"
    ok "Tailscale SSH enabled"
  fi
  # Relogin timer (toolkit standard): the unit restarts a crashed
  # daemon but cannot re-login a Logged-out node — the timer does
  # that (every 2 min). The key lives in the 600 env file, never in
  # the unit or the log. On ibox the service runs as root (the system
  # daemon's socket is root-owned); the up re-asserts --operator.
  install_tailscale_relogin "$HOME/.local/bin" "$HOME/.config" "root" \
    "tailscale" "" "$TS_HOSTNAME" "$SERVICE_USER" "" \
    "$([ $TS_SSH -eq 1 ] && echo true || echo false)" \
    || warn "tailscale-relogin install failed — Logged-out will need a manual --ts-connect"
}

phase_verify() {
  step "verify (read-only, pin-check)"
  echo "  box: $(hostname) | $(grep '^PRETTY_NAME=' /etc/os-release | cut -d= -f2- | tr -d '"') | PID 1: $(ps -p 1 -o comm=)"
  echo "  user: $SERVICE_USER (HOME=$HOME) | sudo: ${SUDO:-root}"
  local fail=0
  # vcheck <name> <bin> [version-flag] [expected-substring]
  # Same contract as the shared doctor: presence is not enough, the probe
  # output must contain the pin; probes are time-boxed; skew/missing/
  # timeout fail the verify (exit 1) instead of printing a green summary.
  vcheck() {
    local _name="$1" _bin="$2" _vflag="${3:---version}" _expected="${4:-}"
    local _cmd=""
    if [[ -x "$XDG_BIN_HOME/$_bin" ]]; then
      _cmd="$XDG_BIN_HOME/$_bin"
    elif command -v "$_bin" >/dev/null 2>&1; then
      _cmd="$(command -v "$_bin")"
    fi
    if [[ -z "$_cmd" ]]; then
      warn "$_name: NOT FOUND ($_bin)"
      fail=1
      return 0
    fi
    local _raw _rc=0 _line
    _raw="$(timeout 15 "$_cmd" "$_vflag" 2>&1)" || _rc=$?
    _line="$(printf '%s\n' "$_raw" | grep -v '^[[:space:]]*$' | head -1 || true)"
    if [[ -n "$_expected" && "$_raw" == *"$_expected"* ]]; then
      _line="$(printf '%s\n' "$_raw" | grep -F "$_expected" | head -1 || true)"
    fi
    if (( _rc == 124 )); then
      warn "$_name: probe timed out after 15s ($_cmd $_vflag)"
      fail=1
    elif (( _rc != 0 )); then
      warn "$_name: found but FAILED to run (exit $_rc): ${_line:-no output}"
      fail=1
    elif [[ -n "$_expected" && "$_raw" != *"$_expected"* ]]; then
      warn "$_name: version skew (got ${_line:-no version output}; pinned $_expected)"
      fail=1
    else
      ok "$_name: $_line"
    fi
  }
  # Tailscale on ibox is detect-and-reuse (system unit adopted as-is), so
  # a version different from the muse/repl pin is reported, not failed.
  # The unit being down or the binary missing IS a failure.
  if command -v tailscale >/dev/null 2>&1; then
    local _ts_ver; _ts_ver="$(timeout 10 tailscale version 2>/dev/null | head -1)"
    if systemctl is-active --quiet tailscaled 2>/dev/null; then
      if [[ "$_ts_ver" == "$TS_VERSION" ]]; then
        ok "tailscale: $_ts_ver | unit: active"
      else
        warn "tailscale: $_ts_ver | unit: active (reused system install; toolskit pin $TS_VERSION)"
      fi
    else
      warn "tailscale: $_ts_ver | unit: not active"
      fail=1
    fi
  else
    warn "tailscale: NOT FOUND"
    fail=1
  fi
  vcheck "node" node --version "v$NODE_MAJOR."
  vcheck "uv" uv --version "uv $UV_VERSION"
  vcheck "7z" 7z i "7-Zip (z) $SEVENZ_VERSION"
  vcheck "rclone" rclone --version "rclone v$RCLONE_VERSION"
  vcheck "ffmpeg" ffmpeg -version "ffmpeg version $FFMPEG_VERSION"
  vcheck "cloudflared" cloudflared --version "cloudflared version $CLOUDFLARED_VERSION"
  vcheck "sshx" sshx
  vcheck "aria2c" aria2c --version "aria2 version $ARIA2_VERSION"
  vcheck "claude" claude --version "$CLAUDE_VERSION"
  vcheck "opencode" opencode --version "$OPENCODE_VERSION"
  vcheck "qbittorrent-nox" qbittorrent-nox --version "qBittorrent v${QBT_VERSION%%_*}"
  vcheck "java" java --version " $JAVA_MAJOR."
  if [[ -x "$SDK/platform-tools/adb" ]]; then
    ok "android adb: $("$SDK/platform-tools/adb" --version 2>/dev/null | head -1)"
  else
    warn "android adb: NOT FOUND ($SDK/platform-tools/adb)"
    fail=1
  fi
  vcheck "ollama" ollama --version "$OLLAMA_VERSION"
  vcheck "moli" moli --version "moli $MOLI_VERSION"
  vcheck "tor" tor --version "Tor version $TOR_VERSION"
  # Camofox: package pin + engine presence (same checks as the doctor).
  local _camofox_pkg="$NODE_DIR/lib/node_modules/@askjo/camofox-browser/package.json"
  local _camofox_ver=""
  if [[ -f "$_camofox_pkg" ]] && command -v node >/dev/null 2>&1; then
    _camofox_ver="$(timeout 10 node -p "require('$_camofox_pkg').version" 2>/dev/null || true)"
  fi
  if [[ "$_camofox_ver" == "$CAMOFOX_VERSION" && -f "${XDG_CACHE_HOME:-$HOME/.cache}/camoufox/version.json" ]]; then
    ok "camofox: package $_camofox_ver + engine present"
  elif [[ -n "$_camofox_ver" ]]; then
    warn "camofox: version skew or engine missing (package ${_camofox_ver:-unknown}; pinned $CAMOFOX_VERSION)"
    fail=1
  else
    warn "camofox: NOT FOUND"
    fail=1
  fi
  # Hermes: checkout tag is the fast version proof (launcher probe is slow).
  local _hermes_tag=""
  if [[ -d "$HERMES_HOME/hermes-agent/.git" ]] && command -v git >/dev/null 2>&1; then
    _hermes_tag="$(timeout 10 git -C "$HERMES_HOME/hermes-agent" describe --tags --always 2>/dev/null || true)"
  fi
  if [[ -n "$_hermes_tag" && -x "$HERMES_HOME/hermes-agent/.hermes/bin/hermes" ]]; then
    ok "hermes: $_hermes_tag (checkout tag; launcher present)"
  else
    warn "hermes: NOT FOUND or checkout unreadable ($HERMES_HOME/hermes-agent)"
    fail=1
  fi
  vcheck "podman" podman --version "podman version $PODMAN_VERSION"
  if systemctl is-active --quiet file-manager 2>/dev/null; then
    ok "file-manager: active (port $FMJS_PORT)"
  else
    warn "file-manager: not active"
    fail=1
  fi
  # OpenSSH is opt-in on ibox: report only, never fail the verify.
  if systemctl is-active --quiet sshd-6800 2>/dev/null; then
    ok "openssh :6800: active"
  else
    warn "openssh :6800: not active (opt-in lane)"
  fi
  if (( fail )); then
    warn "verify FAILED — missing/skewed tools above; reinstall the lane(s)"
    return 1
  fi
  ok "verify done — all pins match"
  return 0
}

if [[ $VERIFY -eq 1 ]]; then phase_verify; exit $?; fi
[[ $DO_TS -eq 1 ]] && phase_apt
[[ $DO_TS -eq 1 ]] && phase_ts
[[ $DO_NODE -eq 1 ]] && phase_node
[[ $DO_UV -eq 1 ]] && phase_uv
[[ $DO_7Z -eq 1 ]] && phase_7z
[[ $DO_RCLONE -eq 1 ]] && phase_rclone
[[ $DO_FFMPEG -eq 1 ]] && phase_ffmpeg
[[ $DO_CLOUDFLARED -eq 1 ]] && phase_cloudflared
[[ $DO_SSHX -eq 1 ]] && phase_sshx
[[ $DO_ARIA2C -eq 1 ]] && phase_aria2c
[[ $DO_CLAUDE -eq 1 ]] && phase_claude
[[ $DO_OPENCODE -eq 1 ]] && phase_opencode
[[ $DO_QBITTORRENT -eq 1 ]] && phase_qbittorrent
[[ $DO_JAVA -eq 1 ]] && phase_java
[[ $DO_ANDROID -eq 1 ]] && phase_android
[[ $DO_OLLAMA -eq 1 ]] && phase_ollama
[[ $DO_MOLI -eq 1 ]] && phase_moli
[[ $DO_TOR -eq 1 ]] && phase_tor
[[ $DO_CAMOFOX -eq 1 ]] && phase_camofox
[[ $DO_HERMES -eq 1 ]] && phase_hermes
[[ $DO_PODMAN -eq 1 ]] && phase_podman
[[ $DO_FMJS -eq 1 ]] && phase_fmjs
[[ $DO_OPENSSH -eq 1 ]] && phase_openssh
[[ $DO_TS_CONNECT -eq 1 ]] && phase_ts_connect
# Persist this run's tool wiring into ~/.bashrc (minimal block). No-op
# when nothing was registered — write_bashrc checks that itself.
write_bashrc
ok "profile-ibox done: $TS_HOSTNAME"
