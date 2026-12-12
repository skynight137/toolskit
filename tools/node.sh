# shellcheck shell=bash
# Node.js installer (managed tarball). Sourced by install.sh.
# Node.js (managed tarball) ───────────────────────────────────────────────────
install_node() {
  step "Node.js (managed tarball)"
  mkdir -p "$XDG_BIN_HOME" "$XDG_DATA_HOME"

  # wget is not on every box (the Ubuntu-based Replit container ships curl only)
  need_cmd curl
  # Platform/arch in nodejs.org naming — the sibling lanes in this file
  # (OpenCode, Claude) all map uname explicitly; this lane used to
  # hardcode linux-x64, so on macOS it staged an ELF binary that could
  # not load (caught by the probe below, and by the CI macOS leg).
  local os arch
  case "$(uname -s)" in
    Linux)  os="linux" ;;
    Darwin) os="darwin" ;;
    *)      die "Node: unsupported OS $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64)   arch="x64" ;;
    aarch64|arm64)  arch="arm64" ;;
    *)              die "Node: unsupported arch $(uname -m)" ;;
  esac
  local idx="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x/"
  local tar
  tar=$(curl -fsSL "$idx" | grep -oE "node-v[0-9]+\.[0-9]+\.[0-9]+-${os}-${arch}\.tar\.xz" | head -1)
  [[ -n "$tar" ]] || die "Could not resolve Node.js tarball from $idx"
  local url="$idx$tar"
  local tmp="$XDG_DATA_HOME/_node.tar.xz"

  echo "  Downloading $tar..."
  if command -v wget >/dev/null 2>&1; then
    wget -q --show-progress -O "$tmp" "$url" || die "Node.js download failed"
  else
    curl -fL --progress-bar -o "$tmp" "$url" || die "Node.js download failed"
  fi
  # Verify against the release's published SHASUMS256.txt (same dir).
  local sums="$XDG_DATA_HOME/_node-shasums.txt" want got
  curl -fsSL "${idx}SHASUMS256.txt" -o "$sums" \
    || die "Node.js SHASUMS256.txt download failed"
  want="$(grep -F "  $tar" "$sums" | cut -d' ' -f1 | head -1)"
  got="$(sha256sum "$tmp" | cut -d' ' -f1)"
  rm -f "$sums"
  [[ -n "$want" && "$want" == "$got" ]] \
    || die "Node.js tarball checksum mismatch (want $want, got $got)"

  rm -rf "$NODE_DIR"
  mkdir -p "$NODE_DIR"
  tar --no-same-owner -xJf "$tmp" -C "$XDG_DATA_HOME"
  local extracted="$XDG_DATA_HOME/$(tar -tf "$tmp" | head -1 | cut -d/ -f1)"
  { [[ -n "$extracted" ]] && [[ -d "$extracted" ]]; } || die "Node.js extraction produced no directory"
  # BSD cp (macOS) has no --no-preserve long option; GNU cp needs it so a
  # root-owned extract does not carry foreign ownership into $NODE_DIR.
  if cp --version >/dev/null 2>&1; then
    cp -a --no-preserve=ownership "$extracted"/. "$NODE_DIR"/
  else
    cp -a "$extracted"/. "$NODE_DIR"/
  fi
  rm -rf "$tmp" "$extracted"

  symlink_bins "$NODE_DIR/bin" node npm npx
  # A failed $(node --version) inside an ok line does NOT trip set -e — on
  # this exact bug class it printed '✓ Node.js installed: ( )' with an empty
  # version while the binary could not load. Probe explicitly and die.
  local node_ver
  if ! node_ver="$("$NODE_DIR/bin/node" --version 2>&1)"; then
    local _hint
    if [[ "${REPLIT_MODE:-false}" == true ]]; then
      _hint="ensure_libatomic output above? rerun: bash install.sh --fix"
    else
      _hint="muse: ldconfig -p | grep libatomic (system libatomic1)"
    fi
    die "node staged at $NODE_DIR but cannot load: $node_ver ($_hint)"
  fi
  ok "Node.js installed: $NODE_DIR ($node_ver)"
  record_tool_env_vars NODE_DIR npm_config_prefix "${_TLS_ENV_VARS[@]}"
  # $WORKSPACE/node_modules/.bin is a Replit-layout PATH entry (project
  # binaries live under the workspace there); a Muse VM has no such dir.
  if [[ "${REPLIT_MODE:-false}" == true ]]; then
    record_tool_path_dirs "$NODE_DIR/bin" "$WORKSPACE/node_modules/.bin" "$XDG_BIN_HOME"
    wire_tool node NODE_DIR npm_config_prefix "${_TLS_ENV_VARS[@]}" -- "$NODE_DIR/bin" "$WORKSPACE/node_modules/.bin" "$XDG_BIN_HOME"
  else
    record_tool_path_dirs "$NODE_DIR/bin" "$XDG_BIN_HOME"
    wire_tool node NODE_DIR npm_config_prefix "${_TLS_ENV_VARS[@]}" -- "$NODE_DIR/bin" "$XDG_BIN_HOME"
  fi
}

