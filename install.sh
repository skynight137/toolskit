#!/usr/bin/env bash
# install.sh — THE setup entry (replaces scripts/setup.sh, retired in
# the layout refactor). One command surface; the machine profile does
# the work:
#
#   bash install.sh [--machine muse|repl|ibox] [profile flags...]
#
# --machine wins when given. Without it the machine is detected:
# REPL_HOME set (a Replit workspace) → repl, otherwise muse.
# Profiles: platform/muse/profile-muse.sh, platform/repl/profile-repl.sh,
# platform/ibox/profile-ibox.sh.
# Shared modules: platform/_common/ (core.sh, connect-tailnet.sh, ...).
# Tool installers: tools/ (one script per tool).
set -euo pipefail
if (( BASH_VERSINFO[0] < 4 )); then
  echo "install: bash >= 4 required (this is bash $BASH_VERSION) — on macOS: brew install bash" >&2
  exit 2
fi
MACHINE=""
ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --machine)   MACHINE="${2:?--machine needs a value}"; shift 2 ;;
    --machine=*) MACHINE="${1#--machine=}"; shift ;;
    *)           ARGS+=("$1"); shift ;;
  esac
done
if [[ -z "$MACHINE" ]]; then
  if [[ -n "${REPL_HOME:-}" ]]; then MACHINE=repl; else MACHINE=muse; fi
fi
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
case "$MACHINE" in
  repl) exec bash "$HERE/platform/repl/profile-repl.sh" "${ARGS[@]}" ;;
  muse) exec bash "$HERE/platform/muse/profile-muse.sh" "${ARGS[@]}" ;;
  ibox) exec bash "$HERE/platform/ibox/profile-ibox.sh" "${ARGS[@]}" ;;
  *)    echo "install: unknown --machine '$MACHINE' (want muse|repl|ibox)" >&2; exit 2 ;;
esac
