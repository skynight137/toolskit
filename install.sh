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
# Global install lock: two install.sh runs must not race the same uv cache
# (uv must be strict 1 path — the lanes force UV_CONCURRENT_DOWNLOADS=1,
# but two parallel install.sh runs, operator + hook watch, still fight
# over the cache). Fail-fast with the holder's PID. The lock is held on
# fd 9 across the exec into the profile, so it covers the whole run.
# The only other flock in the kit is the reverse-tunnel's (fail-fast,
# flock -n); this follows the same pattern but reports the holder instead
# of silently skipping, because a skipped install must not look like a
# successful one.
_INSTALL_LOCKDIR="${XDG_STATE_HOME:-$HOME/.local/state}/toolskit"
_INSTALL_LOCKFILE="$_INSTALL_LOCKDIR/install.lock"
if ! command -v flock >/dev/null 2>&1; then
  # macOS ships no flock(1) (util-linux only) — the lock is Linux-only.
  # Warn and run without it: an unguarded `flock -n 9` exits 127 here,
  # which the branch below misreads as "lock held", failing every
  # macOS install with a bogus "another install.sh is already running".
  echo "install: WARNING: flock not found (macOS has no flock(1)) — running without the install lock (two parallel runs may race the uv cache)" >&2
elif mkdir -p "$_INSTALL_LOCKDIR" 2>/dev/null && touch "$_INSTALL_LOCKFILE" 2>/dev/null; then
  # Append mode: opening must NOT truncate — that would erase the holder's
  # PID written by the run that holds the lock. The holder truncates +
  # writes its PID after acquiring (below).
  exec 9>>"$_INSTALL_LOCKFILE"
  if flock -n 9; then
    : > "$_INSTALL_LOCKFILE"
    printf '%s\n' "$$" >&9
  else
    _holder="$(head -n 1 "$_INSTALL_LOCKFILE" 2>/dev/null | tr -d '[:space:]')"
    echo "install: another install.sh is already running (lock $_INSTALL_LOCKFILE held by pid ${_holder:-unknown}) — wait for it to finish, then re-run" >&2
    exit 2
  fi
else
  echo "install: WARNING: cannot create the install lock ($_INSTALL_LOCKFILE) — running without it (two parallel runs may race the uv cache)" >&2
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
