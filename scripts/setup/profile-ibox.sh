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
#   bash setup.sh --machine ibox [--hostname <name>] [--ssh] [--verify]
#   bash setup.sh --machine ibox --tailscale | --node | --fmjs | --connect
#   (no phase flag = full setup: tailscale + node + fmjs unit + connect)
#
# Flags:
#   --hostname <name>   tailnet hostname for the join (default: $(hostname))
#   --ssh               opt-in: enable Tailscale SSH (tailscale set --ssh).
#                       OFF by default — one lane per VM (fleet rule); the
#                       box's OpenSSH stays untouched.
#   --fmjs-root <path>  root dir the file-manager unit serves
#                       (default: $HOME — the persistent disk)
#   --fmjs-port <port>  file-manager listen port (default: 8091 — the
#                       dedicated fmjs route, user rule 2026-12-06)
#   --verify            read-only status, no changes
#
# Secrets come from the environment and are never printed:
#   TS_AUTHKEY_IBOX  join key for tag:ibox (only needed when the node is
#                    not already on the tailnet)
#   FMJS_PW          file-manager password — lands ONLY in a mode-600
#                    EnvironmentFile, never in the unit file or a log.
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
# NODE_DIR lives in scripts/muse/common.sh (muse-only); define it here.
NODE_DIR="${NODE_DIR:-$XDG_DATA_HOME/node}"

_SETUP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$_SETUP_DIR/../.." && pwd)"
source "$_SETUP_DIR/core.sh"     # step/ok/skip/warn/die, need_cmd
source "$_SETUP_DIR/versions.sh" # shared pins (NODE_MAJOR, TS_VERSION, ...)
source "$_SETUP_DIR/bin.sh"      # symlink_bins
source "$_SETUP_DIR/rc.sh"       # record_tool_path_dirs / wire_tool (node lane)
source "$_SETUP_DIR/node.sh"     # install_node (fallback when no system node)

SERVICE_USER="$(id -un)"
if [[ $EUID -eq 0 ]]; then SUDO=""; else
  SUDO="sudo -n"
  $SUDO true 2>/dev/null || die "passwordless sudo required (run as root or fix sudoers for $SERVICE_USER)"
fi

TS_HOSTNAME="$(hostname)"
TS_SSH=0 VERIFY=0 SELECTED=0
DO_TAILSCALE=0 DO_NODE=0 DO_FMJS=0 DO_CONNECT=0
FMJS_ROOT="$HOME"
FMJS_PORT=8091
while [[ $# -gt 0 ]]; do
  case "$1" in
    --hostname)  TS_HOSTNAME="$2"; shift 2 ;;
    --ssh)       TS_SSH=1; SELECTED=1; shift ;;
    --verify)    VERIFY=1; shift ;;
    --tailscale) DO_TAILSCALE=1; SELECTED=1; shift ;;
    --node)      DO_NODE=1; SELECTED=1; shift ;;
    --fmjs)      DO_FMJS=1; SELECTED=1; shift ;;
    --connect)   DO_CONNECT=1; SELECTED=1; shift ;;
    --fmjs-root) FMJS_ROOT="$2"; shift 2 ;;
    --fmjs-port) FMJS_PORT="$2"; shift 2 ;;
    *) echo "profile-ibox: unknown arg: $1" >&2; exit 2 ;;
  esac
done
if [[ $SELECTED -eq 0 ]]; then
  DO_TAILSCALE=1; DO_NODE=1; DO_FMJS=1; DO_CONNECT=1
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

phase_tailscale() {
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
  step "installing tailscale (official installer)"
  curl -fsSL https://tailscale.com/install.sh | sh \
    || die "tailscale installer failed"
  $SUDO systemctl enable --now tailscaled \
    || die "could not start tailscaled"
  ok "tailscaled installed + active ($(tailscale version 2>/dev/null | head -1))"
}

phase_node() {
  step "Node.js (detect-and-reuse)"
  if command -v node >/dev/null 2>&1; then
    ok "system node present: $(node --version) ($(command -v node))"
    return 0
  fi
  step "no system node — managed install (NODE_MAJOR=$NODE_MAJOR)"
  install_node
  ok "node installed: $(node --version)"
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

phase_connect() {
  step "Tailnet connect (detect-and-reuse)"
  # A resumed box comes back NeedsLogin with its node key + IP retained
  # (observed 2026-12-07: BackendState NeedsLogin, TailscaleIPs still
  # [100.64.249.75]) — so `tailscale ip` alone does NOT prove online.
  # The only reliable check is BackendState == Running.
  local backend
  backend="$(tailscale status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null || echo "")"
  if [[ "$backend" == "Running" ]]; then
    ok "already on the tailnet: $(tailscale ip -4 2>/dev/null | head -1)"
    return 0
  fi
  [[ -n "${TS_AUTHKEY_IBOX:-}" ]] || die "tailnet state is $backend and TS_AUTHKEY_IBOX is empty — export it (drawer) and re-run"
  # Re-login after a resume needs root (checkprefs), and `tailscale up`
  # refuses unless every non-default pref is mentioned — operator is one,
  # so it rides along in the up command. NO --reset here: --reset drops
  # the node's tags (tag:ibox comes from the authkey) and would break
  # the ACL grants.
  $SUDO tailscale up --authkey="$TS_AUTHKEY_IBOX" --hostname="$TS_HOSTNAME" --operator="$SERVICE_USER" \
    || die "tailscale up failed"
  ok "joined as $TS_HOSTNAME ($(tailscale ip -4 2>/dev/null | head -1))"
  if [[ $TS_SSH -eq 1 ]]; then
    $SUDO tailscale set --ssh || warn "tailscale set --ssh failed"
    ok "Tailscale SSH enabled"
  fi
}

phase_verify() {
  step "verify (read-only)"
  echo "  box: $(hostname) | $(grep '^PRETTY_NAME=' /etc/os-release | cut -d= -f2- | tr -d '"') | PID 1: $(ps -p 1 -o comm=)"
  echo "  user: $SERVICE_USER (HOME=$HOME) | sudo: ${SUDO:-root}"
  if command -v tailscale >/dev/null 2>&1; then
    echo "  tailscale: $(tailscale version 2>/dev/null | head -1) | unit: $(systemctl is-active tailscaled 2>/dev/null || echo n/a)"
    tailscale status 2>/dev/null | head -3 | sed 's/^/    /' || echo "  tailscale: not on the tailnet"
  else
    echo "  tailscale: not installed"
  fi
  if command -v node >/dev/null 2>&1; then
    echo "  node: $(node --version) ($(command -v node))"
  else
    echo "  node: not installed"
  fi
  if systemctl is-active --quiet file-manager 2>/dev/null; then
    echo "  file-manager: active (port $FMJS_PORT)"
  else
    echo "  file-manager: not active"
  fi
  ok "verify done"
}

if [[ $VERIFY -eq 1 ]]; then phase_verify; exit 0; fi
[[ $DO_TAILSCALE -eq 1 ]] && phase_apt
[[ $DO_TAILSCALE -eq 1 ]] && phase_tailscale
[[ $DO_NODE -eq 1 ]] && phase_node
[[ $DO_FMJS -eq 1 ]] && phase_fmjs
[[ $DO_CONNECT -eq 1 ]] && phase_connect
ok "profile-ibox done: $TS_HOSTNAME"
