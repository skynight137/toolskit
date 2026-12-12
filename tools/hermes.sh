# shellcheck shell=bash
# Hermes installer. Sourced by install.sh.
# Hermes Agent (AI agent assistant) ──────────────────────────────────────────
# Fresh-install contract: a re-run REPLACES the existing install —
# HERMES_HOME (venv, config, state) and the launcher binaries are removed
# first so no stale files survive. To keep existing Hermes data
# (sessions/memory/config), back up memories/, config.yaml, state.db etc.
# before re-running.
# Fallback for when the upstream installer's own uv sync dies on
# parallel CONNECTs (env not propagated to its uv subprocess — seen
# 2026-11-19 with `hermes pm repair` ignoring exported
# UV_CONCURRENT_DOWNLOADS). Warms the shared uv cache with a direct
# serial sync of the recorded feature set, then lets pm repair commit
# the environment. Proven 2026-11-19: serial sync exit 0, repair
# exit 0, `hermes --version` works. Runs only when the checkout and
# the bundled uv exist; otherwise returns 1.
hermes_serial_repair() {
  local checkout="$HERMES_HOME/hermes-agent"
  local uv_bin
  uv_bin=$(ls -d "$HERMES_HOME"/tools/uv-*/uv 2>/dev/null | head -n 1)
  [[ -d "$checkout" && -x "$uv_bin" ]] || return 1
  ( cd "$checkout" && \
    UV_CACHE_DIR="$HERMES_HOME/cache/uv" UV_HTTP_TIMEOUT=120 \
    UV_CONCURRENT_DOWNLOADS=1 "$uv_bin" sync \
      --extra all --extra doc-extract --extra vision --extra web ) \
    || return 1
  "$checkout/.hermes/bin/hermes" pm repair || return 1
  "$checkout/.hermes/bin/hermes" --version >/dev/null 2>&1
}

# Resolve the latest STABLE Hermes release tag, mirroring the upstream
# installer's fallback chain (API -> web redirect -> ls-remote). The tag
# must match the strict ^vX.Y.Z$ pattern: a loose version sort once
# picked v2026.9.24 (a dated pre-release), which is not a stable release.
# Prints the tag on stdout; returns 1 when none of the sources yields
# a valid tag (the GitHub API is flaky on single-egress VMs).
hermes_resolve_tag() {
  local tag=""
  tag=$(curl -fsSL --max-time 30 \
    "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest" 2>/dev/null \
    | grep -o '"tag_name": *"[^"]*"' | head -n 1 \
    | sed 's/.*"tag_name": *"\([^"]*\)".*/\1/')
  if [[ -z "$tag" ]]; then
    tag=$(curl -fsSL --max-time 30 -o /dev/null -w '%{redirect_url}' \
      "https://github.com/NousResearch/hermes-agent/releases/latest" 2>/dev/null \
      | sed 's|.*/tag/||')
  fi
  if [[ -z "$tag" ]]; then
    tag=$(git ls-remote --tags --refs "$HERMES_REPO_URL" 'refs/tags/v*' 2>/dev/null \
      | awk '{print $2}' | sed 's|refs/tags/||' \
      | grep -E '^v(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' \
      | sort -V | tail -n 1)
  fi
  [[ "$tag" =~ ^v(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || return 1
  printf '%s' "$tag"
}

# Stage the Hermes checkout from the release tarball instead of a git
# clone (toolskit standard, 2026-12-08: single-egress git is ~0.33 MB/s
# and the upstream blobless/promisor clone takes ~20 min; the tarball
# is ~2.4 MB/s, ~40 s for the same ~99 MB tree). The tarball supplies
# the tree; a blobless tag fetch supplies commits/trees, so the staged
# .git satisfies the upstream installer's existing-checkout path
# (HEAD resolves, release is an ancestor) and the installer skips its
# own clone. Sets _hermes_tag on success; returns 1 on failure (the
# caller falls back to letting the installer clone). Never run git
# status/diff/checkout in the staged checkout: on a blobless repo they
# lazily fetch every file blob over the slow git path (proven
# 2026-12-08: `git status` hung 26 min on a lazy fetch). rev-parse /
# merge-base only touch commits/trees, which the blob:none fetch
# includes, and are the only git reads this path needs.
hermes_stage_tarball() {
  local tag tarball stage
  tag=$(hermes_resolve_tag) || { echo "  tarball: could not resolve latest stable tag"; return 1; }
  echo "  tarball: latest stable tag $tag"
  tarball="$XDG_DATA_HOME/_hermes-$tag.tar.gz"
  curl -fsSL -C - --retry 3 --max-time 600 \
    "https://codeload.github.com/NousResearch/hermes-agent/tar.gz/refs/tags/$tag" \
    -o "$tarball" \
    || { echo "  tarball: download failed"; rm -f "$tarball"; return 1; }
  stage="$XDG_DATA_HOME/_hermes-stage-$tag"
  rm -rf "$stage"; mkdir -p "$stage"
  tar -xzf "$tarball" -C "$stage" --strip-components=1 \
    || { echo "  tarball: unpack failed"; rm -rf "$stage" "$tarball"; return 1; }
  rm -f "$tarball"
  ( cd "$stage" && \
    git -c gc.auto=0 -c maintenance.auto=false init -q && \
    git -c gc.auto=0 -c maintenance.auto=false remote add origin "$HERMES_REPO_URL" && \
    git -c gc.auto=0 -c maintenance.auto=false fetch --depth 1 --filter=blob:none origin "+refs/tags/$tag:refs/tags/$tag" && \
    git -c gc.auto=0 -c maintenance.auto=false update-ref HEAD "$(git -c gc.auto=0 -c maintenance.auto=false rev-parse "$tag^{commit}")" && \
    git -c gc.auto=0 -c maintenance.auto=false read-tree HEAD ) \
    || { echo "  tarball: git plumbing failed"; rm -rf "$stage"; return 1; }
  # Do NOT publish yet: the caller wipes HERMES_HOME only after staging
  # AND the installer download both succeeded, so a failed download
  # cannot destroy the previous install/state.
  _hermes_tag="$tag"
  _hermes_stage="$stage"
  return 0
}

install_hermes() {
  step "Hermes Agent (AI agent assistant)"
  need_cmd curl git
  mkdir -p "$XDG_BIN_HOME" "$XDG_DATA_HOME"

  # Stage BEFORE wiping: tarball staging and the installer download
  # both complete while the previous HERMES_HOME is still intact, so
  # a network failure cannot destroy the existing install/state.
  # Tarball-first (toolskit standard): stage the checkout from the
  # release tarball so the upstream installer takes its existing-
  # checkout path and skips its ~20 min blobless clone. On staging
  # failure, warn and fall through to the installer clone (old path).
  local _hermes_tag="" _hermes_stage="" _hermes_source="installer-clone"
  if hermes_stage_tarball; then
    _hermes_source="tarball $_hermes_tag"
    echo "  checkout staged from tarball ($_hermes_tag) — installer will skip its clone"
  else
    echo "  WARNING: tarball staging failed — falling back to the installer clone (slow)"
  fi

  local installer="$XDG_DATA_HOME/_hermes-install.sh"
  curl -fsSL "$HERMES_INSTALL_URL" -o "$installer" \
    || die "could not download Hermes installer: $HERMES_INSTALL_URL"
  chmod +x "$installer"

  # Everything downloadable is on disk; now the fresh-install wipe.
  rm -rf "$HERMES_HOME"
  rm -f "$XDG_BIN_HOME/hermes" "$XDG_BIN_HOME/hermes-agent" "$XDG_BIN_HOME/hermes-acp"
  mkdir -p "$HERMES_HOME"
  if [[ -n "$_hermes_stage" ]]; then
    mv "$_hermes_stage" "$HERMES_HOME/hermes-agent" \
      || die "could not publish staged Hermes checkout"
  fi

  # The installer places the `hermes` launcher in `$HOME/.local/bin` and only
  # appends that dir to `$HOME/.bashrc` when it is NOT on PATH. We
  # exploit that guard so no real rc is touched:
  #   replit mode: run with HOME=$WORKSPACE (the read-only/ephemeral Replit
  #     $HOME would fail the write anyway); $WORKSPACE/.local/bin == XDG_BIN_HOME
  #   default: run with the real $HOME — $HOME/.local/bin == XDG_BIN_HOME, the
  #     script's exported PATH contains it, and the
  #     installer's PATH check skips the .bashrc append.
  # HERMES_HOME governs the data dir (INSTALL_DIR=$HERMES_HOME/hermes-agent).
  # Skip the bundled Playwright Chromium; we hand Hermes the Replit Chromium.
  local chrome="${REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE:-}"
  if [[ -n "$chrome" && -x "$chrome" ]]; then
    export AGENT_BROWSER_EXECUTABLE_PATH="$chrome"
    echo "  reusing Replit Chromium for Hermes browser tools: $chrome"
  fi

  # repl mode: HOME=$WORKSPACE (the read-only/ephemeral Replit $HOME
  # would fail the write anyway); otherwise HOME=$HOME. WORKSPACE is
  # repl-only, so default to $HOME when it is unset (muse/ibox).
  local hermes_home="$HOME"
  if [[ "$REPLIT_MODE" == true ]]; then
    hermes_home="${WORKSPACE:-$HOME}"
  fi
  # muse-hop egress stalls on parallel uv downloads (uv default ~50
  # concurrent CONNECTs time out; proven 2026-11-19: serial uv sync
  # installed 66 pkgs in 122s where parallel died repeatedly ~45s).
  # The serial knobs live in env.sh (written by the uv lane on muse,
  # so every `source env.sh && uv ...` gets them). This prefix is
  # belt-and-braces for the installer invocation itself: the setup
  # process may not have sourced env.sh yet. Correct order on a Muse
  # VM: toolskit uv first, then Hermes (-ha implies -u).
  local uv_serial=()
  if [[ "$REPLIT_MODE" != true ]]; then
    uv_serial=(UV_CONCURRENT_DOWNLOADS=1 UV_HTTP_TIMEOUT=120)
  fi
  # Retry the upstream installer: when tarball staging failed it clones
  # the repo (--filter=blob:none) and fetches the release at checkout,
  # both over the egress proxy — a transient connect timeout (or a
  # GitHub API 403 rate limit) fails the whole install even though a
  # re-run succeeds (solo run 2026-12-08 took ~20 min; the --all run
  # died on a connect timeout). 3 attempts, 60s apart (the sleep also
  # lets a rate-limit window pass). A deterministic failure fails 3x
  # and falls through to the serial repair below.
  local _hermes_attempt=1 _hermes_ok=0
  while (( _hermes_attempt <= 3 )); do
    if env "${uv_serial[@]}" HERMES_HOME="$HERMES_HOME" HOME="$hermes_home" \
      bash "$installer" --skip-setup --skip-browser --skip-computer-use; then
      _hermes_ok=1; break
    fi
    if (( _hermes_attempt < 3 )); then
      echo "  installer failed (attempt $_hermes_attempt/3) — retrying in 60s..."
      sleep 60
    fi
    _hermes_attempt=$(( _hermes_attempt + 1 ))
  done
  if (( _hermes_ok == 0 )); then
    echo "  installer failed after 3 attempts — trying the proven serial repair (uv sync + pm repair)"
    hermes_serial_repair || die "Hermes installer failed"
  fi
  rm -f "$installer"

  # Hermes publishes its own convenience forwarders (`hermes`, `hermes-acp`,
  # `hermes-agent`) into $HOME/.local/bin via _launchers.expose_cli; each
  # forwards to the durable launcher under $HERMES_HOME. Leave them alone:
  # deleting them is futile (Hermes republishes on every install/update) and
  # breaks `hermes-agent`, which has no .hermes/bin entry of its own.
  local real_bin="$HERMES_HOME/hermes-agent/.hermes/bin/hermes"
  [[ -x "$real_bin" ]] || warn "expected Hermes launcher at $real_bin — check the install"
  ok "HERMES_HOME=$HERMES_HOME launcher=$real_bin source=$_hermes_source browser=$([ -n "$chrome" ] && echo 'replit chromium' || echo 'none')"
  record_tool_env_vars HERMES_HOME HERMES_MANAGED_DIR
  record_tool_path_dirs "$XDG_BIN_HOME" "$HERMES_LAUNCHER_DIR"
  wire_tool hermes HERMES_HOME HERMES_MANAGED_DIR -- "$XDG_BIN_HOME" "$HERMES_LAUNCHER_DIR"
}

