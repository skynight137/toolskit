#!/usr/bin/env bash
# manage.sh — hook lifecycle helper: remove + consistency check.
#
# Manual hook removal misses pieces (this afternoon: 8 definitions were
# archived but their .sh scripts were left orphaned in ~/hooks/scripts/,
# and the Governance scan went stale). This helper removes a hook as one
# atomic unit — definition + script + state, all archived — and verifies
# the result, so the data is really consistent.
#
# Usage:
#   bash manage.sh remove <hook-id> [<hook-id>...]   # archive def+script+state
#   bash manage.sh check                              # report inconsistencies
#   bash manage.sh list                               # list live hooks + status
#
# Paths resolve from HOOKS_DIR (default $HOME/hooks). The Governance scan
# (~/workspace/scan_governance.py) is re-run best-effort after a removal
# so the Governance panel matches the live hooks; if the scan script is
# absent the helper prints a reminder instead of failing.
set -euo pipefail
export TZ=Asia/Jakarta

log() { printf '[%s] [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" "$2"; }
info() { log INFO "$*"; }
warn() { log WARN "$*"; }
die() { log ERROR "$*"; exit 1; }

HOOKS_DIR="${HOOKS_DIR:-$HOME/hooks}"
DEF_DIR="$HOOKS_DIR/definitions"
SCRIPT_DIR="$HOOKS_DIR/scripts"
STATE_DIR="$HOOKS_DIR/state"
ARCHIVE_DIR="$HOOKS_DIR/archive"
SCAN_PY="$HOME/workspace/scan_governance.py"

hook_id_of() { basename "$1" | sed -E 's/\.(json|sh)$//'; }

archive_one() { # $1=src $2=archive-name
  local src="$1"
  local name="$2"
  local dst="$ARCHIVE_DIR/$name"
  if [ -e "$dst" ]; then
    dst="$ARCHIVE_DIR/${name%.*}-$(date +%s).${name##*.}"
  fi
  mkdir -p "$ARCHIVE_DIR"
  mv "$src" "$dst" && info "archived: $src -> $dst"
}

rescan_governance() {
  if [ -x "$SCAN_PY" ] || [ -f "$SCAN_PY" ]; then
    if python3 "$SCAN_PY" >/dev/null 2>&1; then
      info "governance scan regenerated: ~/workspace/scan_governance.json"
    else
      warn "governance scan failed to run — re-run: python3 ~/workspace/scan_governance.py"
    fi
  else
    warn "no governance scan script at $SCAN_PY — panel data may go stale; re-run the scan by hand"
  fi
}

cmd_remove() {
  [ $# -ge 1 ] || die "usage: $0 remove <hook-id> [<hook-id>...]"
  local id ts removed=0
  ts="$(date +%s)"
  for id in "$@"; do
    case "$id" in *[!A-Za-z0-9_-]*) die "invalid hook id: $id" ;; esac
    local did=0
    if [ -f "$DEF_DIR/$id.json" ]; then
      archive_one "$DEF_DIR/$id.json" "$id-$ts.json"; did=1
    else
      warn "no definition: $DEF_DIR/$id.json"
    fi
    if [ -f "$SCRIPT_DIR/$id.sh" ]; then
      archive_one "$SCRIPT_DIR/$id.sh" "$id-$ts.sh"; did=1
    else
      warn "no script: $SCRIPT_DIR/$id.sh"
    fi
    # State files for this hook: <id>.* under state/ (last-wake, .state, .json...)
    local s
    shopt -s nullglob
    for s in "$STATE_DIR/$id".*; do
      archive_one "$s" "$(basename "$s" | sed "s/^$id-/$id-$ts-/;s/^$id\./$id-$ts./")"; did=1
    done
    shopt -u nullglob
    # Verify nothing remains for this id.
    if ls "$DEF_DIR/$id.json" "$SCRIPT_DIR/$id.sh" "$STATE_DIR/$id".* >/dev/null 2>&1; then
      die "remove incomplete for $id — leftovers remain, inspect manually"
    fi
    [ "$did" = 1 ] && removed=$((removed + 1)) || warn "nothing found for $id"
  done
  info "removed $removed hook(s)"
  rescan_governance
  cmd_check || true
}

cmd_check() {
  local bad=0
  local id
  # Scripts without a definition (orphan script) and vice versa.
  for f in "$SCRIPT_DIR"/*.sh; do
    [ -e "$f" ] || continue
    id="$(hook_id_of "$f")"
    if [ ! -f "$DEF_DIR/$id.json" ]; then
      warn "orphan script (no definition): $f"; bad=1
    fi
  done
  for f in "$DEF_DIR"/*.json; do
    [ -e "$f" ] || continue
    id="$(hook_id_of "$f")"
    if [ ! -f "$SCRIPT_DIR/$id.sh" ]; then
      warn "orphan definition (no script): $f"; bad=1
    fi
  done
  # State files whose hook has no definition. Only files whose id is a
  # known hook id (live definition OR archived definition) count — the
  # state dir also holds non-hook files (muse-shim-seen,
  # telegram-answerer.*, ...) that must not be flagged.
  python3 - "$STATE_DIR" "$DEF_DIR" "$ARCHIVE_DIR" <<'PYEOF' || bad=1
import json, sys, glob, os
state_dir, def_dir, arc_dir = sys.argv[1], sys.argv[2], sys.argv[3]
live = {os.path.basename(p)[:-5] for p in glob.glob(os.path.join(def_dir, "*.json"))}
arch = set()
for p in glob.glob(os.path.join(arc_dir, "*.json")):
    try:
        arch.add(json.load(open(p)).get("id") or os.path.basename(p).split("-")[0])
    except Exception:
        arch.add(os.path.basename(p).rsplit("-", 1)[0])
known = live | arch
stale = []
for f in sorted(glob.glob(os.path.join(state_dir, "*"))):
    base = os.path.basename(f)
    hid = base.split(".", 1)[0]
    if hid in known and hid not in live:
        stale.append(f)
if stale:
    for f in stale:
        print(f"WARN stale state (hook not defined): {f}")
    sys.exit(1)
PYEOF
  # Governance scan vs live definitions.
  local scan="$HOME/workspace/scan_governance.json"
  if [ -f "$scan" ]; then
    python3 - "$scan" "$DEF_DIR" <<'PYEOF' || bad=1
import json, sys, glob, os
scan_path, def_dir = sys.argv[1], sys.argv[2]
try:
    scan_ids = {h.get("hookId") for h in json.load(open(scan_path)).get("hooks", [])}
except Exception as e:
    print(f"WARN governance scan unreadable: {e}"); sys.exit(1)
live_ids = {os.path.basename(p)[:-5] for p in glob.glob(os.path.join(def_dir, "*.json"))}
stale = sorted(scan_ids - live_ids)
missing = sorted(live_ids - scan_ids)
if stale:
    print(f"WARN governance scan lists removed hooks: {', '.join(stale)}"); sys.exit(1)
if missing:
    print(f"WARN governance scan missing live hooks: {', '.join(missing)}"); sys.exit(1)
PYEOF
  else
    warn "no governance scan file at $scan — panel data unknown"
  fi
  if [ "$bad" = 0 ]; then
    info "check OK: definitions == scripts, no stale state, governance scan matches live"
    return 0
  fi
  return 1
}

cmd_list() {
  local f id en
  for f in "$DEF_DIR"/*.json; do
    [ -e "$f" ] || continue
    id="$(hook_id_of "$f")"
    en="$(python3 -c "import json; print(json.load(open('$f')).get('enabled'))" 2>/dev/null || echo '?')"
    if [ -f "$SCRIPT_DIR/$id.sh" ]; then
      printf '%-28s enabled=%-5s script=present\n' "$id" "$en"
    else
      printf '%-28s enabled=%-5s script=MISSING\n' "$id" "$en"
    fi
  done
}

case "${1:-}" in
  remove) shift; cmd_remove "$@" ;;
  check) cmd_check ;;
  list) cmd_list ;;
  *) die "usage: $0 {remove <hook-id>...|check|list}" ;;
esac
