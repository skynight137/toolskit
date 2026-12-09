#!/usr/bin/env bash
# install.sh — install the toolkit watcher hooks from this repo into
# the live hook locations.
#
# Repo is the source of truth; live copies are synced from here (repo ->
# live, never the reverse). The hook runner only executes scripts under
# ~/hooks/scripts/, so the live script must stay there — this repo holds
# the versioned copies (platform/muse/hooks/).
#
# Usage (from the repo root, after clone or after a VM migration):
#   bash platform/muse/hooks/install.sh [podman|all]
# No argument installs all hooks. A single target installs only that
# hook. Idempotent: safe to re-run. A live copy that differs from the
# repo version is overwritten with the repo version and the overwrite
# is logged.
#
# The tailscale watcher (toolkit-tailscale-watch) was REMOVED
# 2026-12-08 (user decision: the tailscaled systemd unit supervises
# the daemon now, and the relogin timer covers Logged-out) — do not
# re-add a tailscale target here.
#
# Verification after copying: script exists + executable, definition
# parses as JSON, and the installed script is dry-run once
# (HATCH_HOOK_DRY_RUN=1 — no state written, no wake emitted). If the
# platform hook runtime is not present yet (fresh VM), the dry-run is
# skipped with a warning instead of failing the install.
set -euo pipefail
export TZ=Asia/Jakarta

log() {
  local level="$1"; shift
  printf '[%s] [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$level" "$*"
}
die() { log ERROR "$*"; exit 1; }

TARGET="${1:-all}"
case "$TARGET" in
  podman|all) ;;
  *) die "usage: $0 [podman|all] (got '$TARGET')" ;;
esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SRC_DIR="$REPO_ROOT/platform/muse/hooks"
HOOKS_DIR="${HOME}/hooks"
RUNTIME="${HATCH_HOOK_RUNTIME:-$HOOKS_DIR/runtime/hatch_hook_runtime.sh}"

command -v jq >/dev/null 2>&1 || die "jq not found on PATH"
mkdir -p "$HOOKS_DIR/scripts" "$HOOKS_DIR/definitions" "$HOOKS_DIR/state"

install_file() {
  local src="$1" dst="$2" mode="$3"
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    log INFO "unchanged: $dst"
  else
    [ -f "$dst" ] && log INFO "overwriting live copy with repo version (repo is source of truth): $dst"
    cp "$src" "$dst" || die "copy failed: $src -> $dst"
    log INFO "installed: $dst"
  fi
  chmod "$mode" "$dst" || die "chmod $mode failed: $dst"
}

install_hook() {
  local id="$1"
  local script_src="$SRC_DIR/scripts/$id.sh"
  local def_src="$SRC_DIR/definitions/$id.json"
  local script_dst="$HOOKS_DIR/scripts/$id.sh"
  local def_dst="$HOOKS_DIR/definitions/$id.json"

  [ -f "$script_src" ] || die "missing source: $script_src"
  [ -f "$def_src" ] || die "missing source: $def_src"

  install_file "$script_src" "$script_dst" 755
  install_file "$def_src" "$def_dst" 644

  [ -x "$script_dst" ] || die "not executable after install: $script_dst"
  jq -e . "$def_dst" >/dev/null || die "definition is not valid JSON: $def_dst"
  log INFO "definition parses as JSON: $def_dst"

  if [ ! -f "$RUNTIME" ]; then
    log WARN "hook runtime not found at $RUNTIME — skipping dry-run (platform hook runtime not present yet on this VM); files are installed, the runner will pick them up once the runtime exists"
  else
    local result
    result="$(HATCH_HOOK_RUNTIME="$RUNTIME" HATCH_HOOK_STATE_DIR="$HOOKS_DIR/state" HATCH_HOOK_ID="$id" HATCH_HOOK_DRY_RUN=1 bash "$script_dst")" \
      || die "dry-run of installed script failed (exit $?)"
    log INFO "dry-run OK: $result"
  fi

  log INFO "$id installed"
}

case "$TARGET" in
  podman)    install_hook toolkit-podman-watch ;;
  all)
    install_hook toolkit-podman-watch
    ;;
esac
