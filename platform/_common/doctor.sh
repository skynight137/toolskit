# shellcheck shell=bash
# Read-only toolchain self-check (--doctor). Sourced by install.sh.
# Doctor (no-install self-check) ──────────────────────────────────────────────
doctor() {
  step "Environment doctor"
  # Profile-specific vars the doctor reads: default them here so a missing
  # definition in one profile cannot kill the run under set -u. The doctor
  # is shared across muse/repl/ibox, but REPL_HOME / REPLIT_* exist only
  # on repl and several CAMOUFOX_* / HERMES_* vars only where their tool
  # file was sourced. A missing var must read as "not configured", never
  # as a crash (the Camofox + REPL_HOME unbound-variable deaths on muse).
  : "${REPL_HOME:=}"
  : "${REPLIT_MODE:=false}"
  : "${REPLIT_BASHRC_FILE:=}"
  : "${REPLIT_BASHRC:=}"
  : "${CAMOFOX_PLAYWRIGHT_MAX:=}"
  : "${CAMOFOX_ENV_SNIPPET:=}"
  : "${CAMOFOX_CLOSURE_FILE:=}"
  : "${CAMOFOX_PROFILE_DIR:=}"
  : "${NODE_DIR:=}"
  : "${HERMES_LAUNCHER_DIR:=}"
  : "${WORKSPACE:=$HOME/workspace}"
  local fail=0 wfail=0
  local name cmd ver

  check_tool() {
    name="$1"; cmd="$2"
    # Optional 3rd arg: the version flag to probe with. Defaults to GNU
    # --version; FFmpeg only accepts the single-dash -version and exits 8 on
    # --version by design, which used to read as a broken install.
    local vflag="${3:---version}"
    if command -v "$cmd" &>/dev/null; then
      # Gate on the tool's OWN exit status: a pipe under pipefail reports the
      # pipeline (a loader-failed binary exits nonzero but the exit-141 of a
      # short 'head' is noise, and 'grep -q' masks the real code). Capture
      # raw output + rc, then filter. Loader failures (libatomic.so.1) used
      # to print as '✓ Node: error while loading shared libraries...'.
      local _raw _rc=0
      _raw="$("$cmd" "$vflag" 2>&1)" || _rc=$?
      _raw="$(printf '%s\n' "$_raw" | grep -v '^Picked up' | head -1)"
      if (( _rc == 0 )); then
        ok "$name: $_raw"
      else
        warn "$name: found but FAILED to run (exit $_rc): ${_raw:-no output} (check ldd / LD_LIBRARY_PATH wiring; 'bash install.sh --fix' heals the pool+rc wiring — some tools like ffmpeg's static builds exit nonzero on --version by design)"
        fail=1
      fi
    else
      # NOT FOUND is an INSTALLATION state, not a wiring failure — --fix
      # cannot make a never-installed tool appear. Tracked separately from
      # the wiring checks below so the summary doesn't point at --fix for
      # tools the operator deliberately skipped.
      warn "$name: NOT FOUND ($cmd) — install it, or ignore if not used"
      fail=1
    fi
  }

  check_tool "Java" java
  check_tool "Android SDK (adb)" adb
  check_tool "uv" uv
  check_tool "Node" node
  check_tool "npm" npm
  check_tool "OpenCode" "$XDG_BIN_HOME/opencode"
  check_tool "Ollama" ollama
  check_tool "Claude" "$XDG_BIN_HOME/claude"
  # The real launcher (the official installer's .local/bin shim just execs
  # this) — the managed rc block registers this dir on PATH.
  check_tool "Hermes" "$HERMES_HOME/hermes-agent/.hermes/bin/hermes"
  check_tool "rclone" "$XDG_BIN_HOME/rclone"
  check_tool "qBittorrent-nox" "$XDG_BIN_HOME/qbittorrent-nox"
  check_tool "aria2c" "$XDG_BIN_HOME/aria2c"
  # FFmpeg probes with -version (single dash): --version prints the banner
  # and exits 8 by design, so the generic --version probe false-fails.
  check_tool "FFmpeg" "$XDG_BIN_HOME/ffmpeg" -version
  # 7z has no --version (exits 7); the 'i' (info) command prints the
  # banner and exits 0, so it is the probe.
  check_tool "7z" "$XDG_BIN_HOME/7z" i
  # Remote access (see references/exposing-ports.md). All three are optional
  # extras; tailscale takes a SUBCOMMAND ('version'), not a flag.
  check_tool "cloudflared" "$XDG_BIN_HOME/cloudflared"
  # The gate is the EXPORT line, not a marker: tailscale's state dir and socket
  # are consumed by other scripts, so a missing export breaks them silently.
  check_tool "tailscale" "$XDG_BIN_HOME/tailscale" version
  # Gate the wiring on the EXPORT line itself: check_tool returns 0 even on a
  # failure, and these paths are consumed by other scripts, so a lost export
  # breaks them silently.
  if [[ -x "$XDG_BIN_HOME/tailscale" ]] && ! grep -q '^export TS_SOCKET=' "$BASHRC" 2>/dev/null; then
    warn "tailscale: TS_SOCKET/TS_DATA_DIR export missing from the rc block — run 'bash install.sh --fix'"
  fi
  check_tool "sshx" "$XDG_BIN_HOME/sshx"
  # OpenSSH lane (:6800, the fleet standard). Warn-only: the lane is
  # opt-in, so a box without it must not fail its doctor run. When it
  # IS listening, the banner proves the daemon is up (pubkey login is
  # verified separately by the --verify probe / manual ssh).
  local _ssh_banner
  _ssh_banner="$(timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/6800; IFS= read -r -t 1 l <&3; printf "%s" "$l"' 2>/dev/null || true)"
  if [[ -n "$_ssh_banner" ]]; then
    ok "OpenSSH :6800: listening ($_ssh_banner)"
  else
    warn "OpenSSH :6800: not listening — start it: bash install.sh --machine muse --start-sshd (muse) / --openssh (ibox)"
  fi
  # Moli takes the --version FLAG (its `version` is not a subcommand).
  check_tool "Moli" "$XDG_BIN_HOME/moli" --version
  # Tor takes the --version FLAG; the launcher shim sets the bundled lib
  # path, so probe through the shim (a bare bundle binary dies on
  # libevent). The SOCKS egress check is read-only and only runs when
  # the daemon is already up: a live proxy returning IsTor=true proves
  # the egress is Tor, not the box's direct IP. Not a failure when the
  # daemon is simply not running (on-demand start: tor-browser).
  check_tool "Tor" "$XDG_BIN_HOME/tor" --version
  if [[ -x "$XDG_BIN_HOME/tor" ]]; then
    local _tor_socks="${TOR_SOCKS_PORT:-9050}"
    if curl -s --max-time 30 --socks5-hostname "127.0.0.1:$_tor_socks" https://check.torproject.org/api/ip 2>/dev/null | grep -q '"IsTor":true'; then
      ok "tor SOCKS egress: check.torproject.org confirms IsTor=true (127.0.0.1:$_tor_socks)"
    elif curl -s --max-time 2 "http://127.0.0.1:$_tor_socks" >/dev/null 2>&1; then
      warn "tor SOCKS port answers but check.torproject.org did not confirm IsTor — the daemon may still be bootstrapping; run: tor-browser --check"
    else
      warn "tor installed but the daemon is not running (SOCKS 127.0.0.1:$_tor_socks silent) — start on demand: tor-browser <url>"
    fi
  fi
  # Tour venv (tools/tour-venv.sh): the tour's own Playwright runtime.
  # Warn-only — the tour cannot run without it, but a box that never
  # runs a tour must not fail its doctor run over it.
  local _tour_py="${TOUR_VENV:-${TOUR_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/tour}/venv}/bin/python"
  if [[ -x "$_tour_py" ]] && "$_tour_py" -c 'import playwright' 2>/dev/null; then
    ok "tour venv: playwright importable ($_tour_py)"
  else
    warn "tour venv missing or playwright not importable — the tour cannot run; run: bash install.sh --tour-venv"
  fi
  # The .replit TOML writer's interpreter. dotreplit.py is stdlib-only, so
  # the only requirement is a python3 (3.11+ for tomllib; the script falls
  # back to tomli below that). No provisioning, no uv, no venv — a miss
  # here means .replit edits cannot run at all.
  if command -v python3 &>/dev/null; then
    ok "dotreplit writer: python3 $(command -v python3) (stdlib, no provisioning)"
  else
    warn "dotreplit writer: no python3 on PATH — .replit edits will fail; install python3"
  fi
  # Camofox: the npm binary on PATH + engine presence.
  # CAMOUFOX_INSTALL_DIR defaults to the cache dir; guard it so the
  # doctor never dies on an unbound variable under set -u when a profile
  # forgot to source camofox.sh (muse did, before it was wired).
  local _camofox_dir="${CAMOUFOX_INSTALL_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/camoufox}"
  if command -v camofox-browser >/dev/null 2>&1; then
    if [[ -f "$_camofox_dir/version.json" ]]; then
      ok "Camofox: camofox-browser + engine ($(cat "$_camofox_dir/version.json" 2>/dev/null))"
    else
      warn "camofox-browser present but engine missing in $_camofox_dir — run: bash install.sh --camofox"
      fail=1
    fi
  else
    warn "Camofox: NOT FOUND (camofox-browser) — install with --camofox, or ignore if not used"
    fail=1
  fi
  # Muse egress prep: on a Muse VM the server needs the Hatch CA installed
  # via policy + the proxy translated at start (the prepare helper does
  # both; it no-ops off-muse). Gate the check on the bundle's presence.
  if [[ -f /run/hatch/egress-tls/ca-bundle.pem ]]; then
    local _ca_pem="$HOME/.camofox/hatch-egress-ca.pem"
    local _pol="$HOME/.cache/camoufox/distribution/policies.json"
    if [[ -s "$_ca_pem" ]] && grep -qF "$_ca_pem" "$_pol" 2>/dev/null; then
      ok "Camofox: egress CA installed via policy ($_ca_pem)"
    else
      warn "Camofox: egress CA/policy missing — pages will fail SEC_ERROR_UNKNOWN_ISSUER; run: bash install.sh --camofox"
      fail=1
    fi
    [[ -x "${XDG_BIN_HOME:-$HOME/.local/bin}/camofox-prepare-muse" ]] || { warn "Camofox: prepare helper missing — run: bash install.sh --camofox"; fail=1; }
  fi
  case ":$_ENTRY_PATH:" in
    *":$XDG_BIN_HOME:"*) ok "XDG_BIN_HOME on PATH" ;;
    *) warn "XDG_BIN_HOME NOT on PATH (open a new shell)"; fail=1 ;;
  esac

  # --- wiring integrity (repairs: bash install.sh --fix) ---
  if [[ "$REPLIT_MODE" == true ]]; then
    if [[ -f "${REPLIT_BASHRC_FILE:-}" ]]; then
      ok "workflow shim: $REPLIT_BASHRC_FILE"
    else
      warn "workflow shim missing ($REPLIT_BASHRC_FILE) — run: bash install.sh --fix"
      wfail=1
    fi
  fi
  if [[ -f "$BASHRC" ]] && grep -q '# >>> toolchain >>>' "$BASHRC"; then
    ok "managed toolchain block in $BASHRC"
  else
    warn "no managed toolchain block in $BASHRC — run: bash install.sh --fix"
    wfail=1
  fi
  # libatomic pool: the exact v4.5.x failure class ('✓ staged' while node
  # dies) is invisible to every other wiring check — verify the durable copy
  # itself. Skip on boxes where the system loader really resolves it (same
  # trust-but-verify as ensure_libatomic: cached path must exist + be x86-64).
  _doc_la="$(command -v ldconfig &>/dev/null && ldconfig -p 2>/dev/null | grep 'libatomic\.so\.1' | head -1)"; _doc_la="${_doc_la##*=> }"
  if [[ -n "$_doc_la" && -e "$_doc_la" ]] && file -L "$_doc_la" 2>/dev/null | grep -q 'ELF 64-bit LSB shared object, x86-64'; then
    ok "libatomic resolved by the system loader"
  elif [[ -e "$WORKSPACE/.local/lib/libatomic.so.1" ]] \
     && file -L "$WORKSPACE/.local/lib/libatomic.so.1" 2>/dev/null | grep -q 'ELF 64-bit LSB shared object, x86-64'; then
    ok "libatomic in pool ($WORKSPACE/.local/lib)"
  else
    if [[ "${REPLIT_MODE:-false}" == true ]]; then
      warn "libatomic missing/not x86-64 in $WORKSPACE/.local/lib — node will fail to load; run: bash install.sh --fix"
    else
      warn "libatomic missing/not x86-64 (system loader + $WORKSPACE/.local/lib) — node will fail to load; muse: apt-get install -y libatomic1"
    fi
    wfail=1
  fi
  if [[ -d "$HERMES_HOME/tools" ]]; then
    # Hermes wiring lives in the managed toolchain block now (the separate
    # hermes-tools block was folded in): HERMES_HOME / HERMES_MANAGED_DIR as
    # tool vars, the launcher dir as a PATH line.
    if [[ -f "$BASHRC" ]] \
       && grep -qE '^export[[:space:]]+HERMES_HOME=' "$BASHRC" \
       && grep -qF "$HERMES_LAUNCHER_DIR" "$BASHRC"; then
      ok "hermes env + launcher PATH in the managed block of $BASHRC"
    else
      warn "hermes wiring missing from $BASHRC — run: bash install.sh --fix"
      wfail=1
    fi
  fi
  # Camofox closure bus: env.sh + the launcher shim. A NON-interactive shell
  # (every .replit workflow task, the Run button, MCP/cron children) never
  # sources env.sh, so a bare `camofox-browser` there launches Firefox with no
  # GTK closure and dies with `libmozgtk.so: libgtk-3.so.0: cannot open shared
  # object file` — surfacing to the client as an opaque 500 on cookie import
  # (six logged "rp" runs hit this). Gate on the wiring, not just the binary.
  if [[ -x "$XDG_BIN_HOME/camofox-browser" || -x "$NODE_DIR/bin/camofox-browser" ]]; then
    # Replit: the GTK closure is the lib path — without it Firefox cannot
    # start. Debian (muse/ibox): there is no closure; the system GTK from
    # apt is on the loader's default path — verify it is resolvable
    # instead of demanding a closure file that can never exist there.
    if [[ -n "${REPL_HOME:-}" ]]; then
      if [[ -s "$CAMOFOX_CLOSURE_FILE" ]]; then
        ok "camofox lib closure ($(tr ':' '\n' < "$CAMOFOX_CLOSURE_FILE" | grep -c .) lib dirs)"
      else
        warn "camofox lib closure missing/empty ($CAMOFOX_CLOSURE_FILE) — Firefox cannot start; run: bash install.sh --camofox"
        wfail=1
      fi
    elif ldconfig -p 2>/dev/null | grep -q 'libgtk-3.so.0'; then
      ok "camofox lib closure: system GTK (Debian, no closure needed)"
    else
      warn "camofox lib closure: libgtk-3.so.0 not resolvable — install gtk3 (apt install libgtk-3-0)"
      wfail=1
    fi
    if [[ -s "$CAMOFOX_ENV_SNIPPET" ]]; then
      ok "camofox env snippet: $CAMOFOX_ENV_SNIPPET"
    else
      warn "camofox env snippet missing ($CAMOFOX_ENV_SNIPPET) — non-interactive shells get no GTK closure; run: bash install.sh --fix"
      wfail=1
    fi
    if [[ -x "$XDG_BIN_HOME/launch-camofox-browser" ]]; then
      ok "camofox launcher shim: $XDG_BIN_HOME/launch-camofox-browser"
    else
      warn "camofox launcher shim missing ($XDG_BIN_HOME/launch-camofox-browser) — a bare 'camofox-browser' in a workflow shell dies without GTK; run: bash install.sh --fix"
      wfail=1
    fi
    # playwright-core vs the engine's juggler schema: a client newer than the
    # schema breaks EVERY cookie import (storage-state pages pass
    # bypassServiceWorker, which the engine's Protocol.js does not declare)
    # while ordinary tab work keeps working — so a bare `npm install -g`
    # silently re-breaks logins. install.sh --camofox pins it; check the pin here.
    local _pwj; _pwj="$(camofox_pkg_dir)/node_modules/playwright-core/package.json"
    if [[ -f "$_pwj" ]] && command -v node >/dev/null 2>&1; then
      local _pw; _pw="$(node -p "require('$_pwj').version" 2>/dev/null || true)"
      if [[ -z "$_pw" ]]; then
        warn "camofox playwright-core version unreadable ($_pwj)"
        wfail=1
      elif camofox_engine_accepts_bypass_sw; then
        ok "camofox playwright-core $_pw (engine accepts bypassServiceWorker)"
      elif [[ "$(printf '%s\n%s\n' "$CAMOFOX_PLAYWRIGHT_MAX" "$_pw" | sort -V | tail -1)" == "$_pw" && "$_pw" != "$CAMOFOX_PLAYWRIGHT_MAX" ]]; then
        warn "camofox playwright-core $_pw is newer than the engine's juggler schema — every cookie import will 500; run: bash install.sh --camofox (pins $CAMOFOX_PLAYWRIGHT_MAX)"
        wfail=1
      else
        ok "camofox playwright-core $_pw (compatible with the engine)"
      fi
    fi
    # State dir: $HOME is wiped on recreate, so a profile/cookie jar left at the
    # package default (~/.camofox) silently loses the login. Gate on the pins.
    # Replit: $HOME is wiped on recreate — state must be under the workspace.
    # Debian (muse/ibox): $HOME persists across redeploys (restored from
    # backup), so the state dir under $XDG_CONFIG_HOME is persistent there.
    if [[ -n "${REPL_HOME:-}" ]]; then
      if [[ "${CAMOFOX_PROFILE_DIR:-}" == "$WORKSPACE"/* || "${CAMOFOX_PROFILE_DIR:-}" == "$REPL_HOME"/* ]]; then
        ok "camofox state dir: ${CAMOFOX_PROFILE_DIR}"
      elif [[ -n "${CAMOFOX_PROFILE_DIR:-}" ]]; then
        warn "camofox state dir is OUTSIDE the persistent workspace (${CAMOFOX_PROFILE_DIR}) — profiles/cookies die on recreate; run: bash install.sh --fix"
        wfail=1
      else
        warn "camofox state dir not pinned — the server defaults to \$HOME/.camofox (wiped on recreate); run: bash install.sh --fix"
        wfail=1
      fi
    elif [[ -n "${CAMOFOX_PROFILE_DIR:-}" ]]; then
      ok "camofox state dir: ${CAMOFOX_PROFILE_DIR} (persistent on this box)"
    else
      warn "camofox state dir not pinned — the server defaults to \$HOME/.camofox; run: bash install.sh --fix"
      wfail=1
    fi
    # Legacy state still sitting at the volatile $HOME default: only a problem when
    # the persistent target has NOT been populated yet (migration pending). Both
    # dirs holding data is the normal post-migration state — the copy is
    # deliberately non-destructive, so it must not read as a wiring failure.
    if [[ -n "${CAMOFOX_PROFILE_DIR:-}" && "$CAMOFOX_PROFILE_DIR" != "$HOME/.camofox/profiles" ]] \
       && [[ -z "$(find "$CAMOFOX_PROFILE_DIR" -mindepth 1 -print -quit 2>/dev/null)" ]] \
       && [[ -d "$HOME/.camofox/profiles" ]] \
       && [[ -n "$(find "$HOME/.camofox/profiles" -mindepth 1 -print -quit 2>/dev/null)" ]]; then
      warn "camofox state not migrated: \$HOME/.camofox has cookies/profiles but ${CAMOFOX_PROFILE_DIR} is empty — run: bash install.sh --camofox"
      wfail=1
    fi
  fi
  if [[ -f "$HOME/.profile" ]] && grep -qF 'toolchain-profile' "$HOME/.profile"; then
    ok "toolchain lines in ~/.profile"
  else
    warn "no toolchain lines in ~/.profile (login/ssh shells lack PATH) — run: bash install.sh --fix"
    wfail=1
  fi
  if [[ -f "${HERMES_HOME}/config.yaml" ]] \
     && _parse_shell_init "${HERMES_HOME}/config.yaml" | grep -q '~/.profile' \
     && _parse_shell_init "${HERMES_HOME}/config.yaml" | grep -q 'REPLIT_BASHRC'; then
    ok "hermes config shell_init_files chained"
  else
    warn "hermes terminal shells don't source ~/.profile/\$REPLIT_BASHRC — run: bash install.sh --fix"
    wfail=1
  fi

  # Summary: installation gaps (missing tools) and wiring gaps get separate
  # advice — --fix repairs wiring, only an install run brings back binaries.
  if (( fail == 0 && wfail == 0 )); then
    ok "All checks passed"
  else
    (( wfail )) && warn "Wiring incomplete — repair with: bash install.sh --fix"
    (( fail )) && warn "Some tools missing — install them (or ignore if never installed)"
  fi
  (( wfail )) && return 2
  return $fail
}

# Show current toolchain state — read-only, no installs run.
list_state() {
  step "Toolchain state"
  local found
  echo "Mode: $( [[ "$REPLIT_MODE" == true ]] && echo 'replit (persistent)' || echo 'default (HOME)')"
  echo "Workspace: $WORKSPACE"
  echo "XDG_BIN_HOME: $XDG_BIN_HOME"
  echo "XDG_DATA_HOME: $XDG_DATA_HOME"
  echo "BASHRC target: $BASHRC"
  echo

  # Check managed block in BASHRC
  if [[ -f "$BASHRC" ]] && grep -q '# >>> toolchain >>>' "$BASHRC"; then
    echo "=== $BASHRC managed block ==="
    local in_block=0 line
    while IFS= read -r line; do
      case "$line" in
        '# >>> toolchain >>>') in_block=1; continue ;;
        '# <<< toolchain <<<') in_block=0; continue ;;
      esac
      (( in_block )) && echo "$line"
    done < "$BASHRC"
    echo
  else
    echo "=== $BASHRC: no managed block ==="
    echo
  fi

  # Check .replit [userenv.shared]
    local replit_file="${REPL_HOME:-$WORKSPACE}/.replit"
    if [[ "$REPLIT_MODE" == true && -f "$replit_file" ]] && grep -q '^\[userenv\.shared\]' "$replit_file"; then
      echo "=== $replit_file [userenv.shared] ==="
      awk '/^\[userenv\.shared\]/{s=1; print; next} /^\[/{s=0} s' "$replit_file"
      echo
    elif [[ "$REPLIT_MODE" == true ]]; then
      echo "=== $replit_file: no [userenv.shared] section ==="
      echo
    fi

  # Installed binaries
  echo "=== Installed binaries in $XDG_BIN_HOME ==="
  found=false
  local f
  for f in "$XDG_BIN_HOME"/*; do
    [[ -e "$f" && -x "$f" ]] || continue
    found=true
    local bin_name="$(basename "$f")"
    local owner="$(path_dir_owner "$XDG_BIN_HOME")"
    if [[ -n "$owner" ]]; then
      echo "  $bin_name (owned by: $owner)"
    else
      echo "  $bin_name"
    fi
  done
  $found || echo "  (none)"
  echo

  # Tool env vars registered this run (if any)
  echo "=== Tool env vars (current run registrations) ==="
  local var
  if [[ ${#_TOOL_ENV_VARS[@]} -eq 0 ]]; then
    echo "  (none registered this run)"
  else
    for var in "${_TOOL_ENV_VARS[@]}"; do
      local owner="$(env_var_owner "$var")"
      if [[ -n "$owner" ]]; then
        echo "  $var (owned by: $owner)"
      else
        echo "  $var"
      fi
    done
  fi
  echo

  # PATH dirs registered this run
  echo "=== PATH dirs (current run registrations) ==="
  local dir
  if [[ ${#_TOOL_PATH_DIRS[@]} -eq 0 ]]; then
    echo "  (none registered this run)"
  else
    for dir in "${_TOOL_PATH_DIRS[@]}"; do
      local owner="$(path_dir_owner "$dir")"
      if [[ -n "$owner" ]]; then
        echo "  $dir (owned by: $owner)"
      else
        echo "  $dir"
      fi
    done
  fi
}
