#!/usr/bin/env bash
# tour.sh — launcher for tour.py, the SHARED tour (scripts/ root —
# a ready-to-run script, NOT part of setup; --machine muse|repl).
# It exists ONLY to do the env assembly the
# program cannot do for itself:
#   1. (nix boxes only — repl) the tour venv's greenlet needs
#      libstdc++.so.6, which on a Replit box lives in the nix store,
#      and LD_LIBRARY_PATH must be exported BEFORE python starts (the
#      running interpreter's loader will not pick it up afterwards).
#      The assembly runs ONLY when a nix store exists; on a muse box
#      there is none and the step is skipped entirely;
#   2. it resolves WHICH python runs the tour (the venv the setup
#      entry created under $TOUR_HOME, falling back to a PATH
#      python3) and the managed engine home, so a workflow/Run-button
#      shell needs no sourcing first;
#   3. NOTHING for the local Playwright engines' lib closure —
#      tour.py scopes that to the browser process alone (the
#      driver Node in this tree must never see the nix glibc).
# All tour logic lives in tour.py; this file adds no behaviour of its
# own — --browser/--machine and every other arg pass straight through.
# (Same justified-shim shape as the camofox-mcp wrapper: env assembly
# for a caller that gets none.)
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"

TOUR_HOME="${TOUR_HOME:-${XDG_CONFIG_HOME:-${REPL_HOME:-$HOME}/.config}/tour}"
export TOUR_HOME

if [ -d /nix/store ]; then
  LIB=$(ls /nix/store/*gcc*lib*/lib/libstdc++.so.6 2>/dev/null | head -1)
  [ -n "$LIB" ] && export LD_LIBRARY_PATH="$(dirname "$LIB")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi

# Local Playwright engine (moli): its browser IS the `moli serve`
# process the tour spawns (or connects to, when a resident launcher
# owns it) — so no per-launch closure plumbing lives in this shell:
# tour.py reads <engine home>/closure.txt itself for the session log.
# The one thing this shell must NOT do is put a closure in the shared
# LD_LIBRARY_PATH — the Playwright driver is a foreign-interp Node
# binary, and the nix glibc in a shared LD_LIBRARY_PATH kills it
# with the same GLIBC_PRIVATE error (the generate-closure.sh
# regression, re-proven on repl-30 2026-11-07). Nothing for this
# shell to do beyond the gcc libstdc++ path above.

if [ -x "$TOUR_HOME/venv/bin/python" ]; then
  PY="$TOUR_HOME/venv/bin/python"
elif command -v python3 >/dev/null 2>&1; then
  PY="$(command -v python3)"
else
  echo "tour: no python found — run: bash $D/../install.sh --tour-venv" >&2
  exit 1
fi
exec "$PY" -u "$D/tour.py" "$@"
