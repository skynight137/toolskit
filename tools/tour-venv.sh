# shellcheck shell=bash
# Tour venv — the tour client's Python + Playwright, owned by the TOUR.
# Sourced by install.sh.
#
# WHY its own module: Playwright is its own thing, not any browser's.
# The tour (scripts/tour.py) drives its engines over CDP with the
# Playwright client library, and several engines need it (moli). It used to be created by the lightpanda
# lane ($LIGHTPANDA_HOME/venv) because lightpanda was the default
# engine — so the venv was made by one browser and used by another.
# That was the design flaw: the venv is the tour's runtime, so it
# lives in the tour's own home and is created by this module.
#
# Layout: everything lives under $XDG_CONFIG_HOME/tour —
#   venv/             the tour client's Python + playwright
# The tour launcher (scripts/tour.sh) runs tour.py with this venv's
# python. No browser is ever downloaded here — the engines are the
# browsers; this is only the client library.
#
# The pin is the version the fleet trial proved (references/moli.md
# for the moli CDP surface; the pin moves with TOUR_PLAYWRIGHT_VERSION
# in platform/_common/versions.sh).

TOUR_HOME="${TOUR_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/tour}"
TOUR_VENV="${TOUR_VENV:-$TOUR_HOME/venv}"

tour_venv_ok() {
  local py="$TOUR_VENV/bin/python"
  # Version must match the pin: importable-but-old is NOT ok, or a pin
  # bump never rolls out to a box that already has a venv (found
  # 2026-12-14: live venv stayed playwright 1.65.1 after the 1.66.0
  # bump because this check only proved importability).
  [[ -x "$py" ]] && "$py" -c '
import importlib.metadata, sys
sys.exit(0 if importlib.metadata.version("playwright") == sys.argv[1] else 1)
' "$TOUR_PLAYWRIGHT_VERSION" 2>/dev/null
}

# Lane-start preflight for the venv step. Creating the venv needs uv
# or a venv-CAPABLE python3 — a bare python3 is not enough, it must
# bring the venv + ensurepip modules. A fresh Replit connect shell has
# NEITHER (no uv, no python3 on PATH), so without this check the lane
# died mid-run. Die here instead, before any download, naming the
# remedy. A healthy existing venv exempts the run: re-running the
# installer is the repair path and must stay cheap on a box whose
# shell PATH lost python.
tour_preflight_venv() {
  tour_venv_ok && return 0
  if command -v uv >/dev/null 2>&1; then return 0; fi
  if command -v python3 >/dev/null 2>&1 \
     && python3 -c 'import venv, ensurepip' 2>/dev/null; then return 0; fi
  die "tour-venv: cannot create the tour venv — neither uv nor a venv-capable python3 found. Run 'install.sh --uv' first (installs uv), then re-run --tour-venv"
}

tour_ensure_venv() {
  local py="$TOUR_VENV/bin/python"
  if tour_venv_ok; then
    skip "tour venv present ($TOUR_VENV)"
    return 0
  fi
  echo "  creating the tour venv in $TOUR_VENV (playwright==$TOUR_PLAYWRIGHT_VERSION)"
  rm -rf "$TOUR_VENV"
  if command -v uv >/dev/null 2>&1; then
    uv venv "$TOUR_VENV" >/dev/null \
      || die "tour-venv: 'uv venv' failed — cannot create the tour venv"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m venv "$TOUR_VENV" \
      || die "tour-venv: 'python3 -m venv' failed — install uv (install.sh --uv) or a venv-capable python3, then re-run"
  else
    # Unreachable via install_tour_venv (its preflight dies first);
    # kept so this function stays safe if reused standalone.
    die "tour-venv: neither uv nor python3 found — run 'install.sh --uv' first, then re-run"
  fi
  # Install via the venv's own pip ONLY when the venv actually has
  # pip (python3-created venvs); otherwise install through uv against
  # the venv's interpreter (uv-created venvs have no pip — see the
  # note in the old lightpanda lane: `python -m pip` inside a uv venv
  # dies "No module named pip", mid-lane, on both captain boxes).
  if "$py" -m pip --version >/dev/null 2>&1; then
    "$py" -m pip install --quiet "playwright==$TOUR_PLAYWRIGHT_VERSION" \
      || die "tour-venv: pip install playwright==$TOUR_PLAYWRIGHT_VERSION failed in the tour venv"
  elif command -v uv >/dev/null 2>&1; then
    uv pip install --python "$py" "playwright==$TOUR_PLAYWRIGHT_VERSION" \
      || die "tour-venv: 'uv pip install' playwright==$TOUR_PLAYWRIGHT_VERSION failed in the tour venv"
  else
    die "tour-venv: the tour venv has no pip and uv is not available — run 'install.sh --uv' first, then re-run"
  fi
  "$py" -c 'import playwright' 2>/dev/null \
    || die "tour-venv: playwright still not importable in $TOUR_VENV after install"
  ok "tour venv ready: $TOUR_VENV (playwright $TOUR_PLAYWRIGHT_VERSION)"
}

install_tour_venv() {
  step "Tour venv (playwright $TOUR_PLAYWRIGHT_VERSION)"
  tour_preflight_venv
  mkdir -p "$TOUR_HOME"
  tour_ensure_venv
  record_tool_env_vars TOUR_HOME TOUR_VENV
  ok "tour venv ready — tour: bash $SCRIPTS_DIR/tour.sh --browser moli|camofox --machine repl (preflight: tour.sh --check)"
}
