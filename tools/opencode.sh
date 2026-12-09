# shellcheck shell=bash
# OpenCode installer. Sourced by install.sh.
# ── OpenCode (direct GitHub release — smart installer, no curl|bash) ───────────
# The official installer hardcodes INSTALL_DIR=$HOME/.opencode/bin and just
# downloads opencode-$os-$arch.tar.gz from GitHub releases. We bypass it:
# resolve the asset name ourselves, download the tarball, extract the single
# binary to XDG_DATA_HOME/opencode/bin, symlink into XDG_BIN_HOME.
opencode_asset_name() {
  local os arch combo target
  case "$(uname -s)" in
    Linux)  os="linux" ;;
    Darwin) os="darwin" ;;
    *)      die "OpenCode: unsupported OS $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64)   arch="x64" ;;
    aarch64|arm64)  arch="arm64" ;;
    *)              die "OpenCode: unsupported arch $(uname -m)" ;;
  esac
  combo="$os-$arch"
  target="$combo"
  # musl detection (Alpine / ldd reports musl)
  local is_musl=false
  if [[ "$os" == "linux" ]]; then
    if [[ -f /etc/alpine-release ]] || { command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; }; then
      is_musl=true
    fi
  fi
  # baseline (x64 without AVX2)
  local needs_baseline=false
  if [[ "$target" == "linux-x64" ]] && ! grep -qwi avx2 /proc/cpuinfo 2>/dev/null; then
    needs_baseline=true
  fi
  $needs_baseline && target="$target-baseline"
  $is_musl && target="$target-musl"
  echo "opencode-$target.tar.gz"
}

# Pinned size (bytes) + SHA256 of the official $OPENCODE_VERSION asset,
# keyed by asset name (the release publishes no checksum asset). They
# move WITH OPENCODE_VERSION (profile): bump the version without
# refreshing them and the install dies on the size check, loudly, by
# design. Linux assets only: upstream ships the darwin builds as .zip
# while opencode_asset_name emits .tar.gz — a pre-existing gap with no
# CI leg; a darwin download dies at the 404 before ever reaching here.
opencode_asset_size() {
  case "$1" in
    opencode-linux-x64.tar.gz)                echo "79862500" ;;
    opencode-linux-x64-baseline.tar.gz)       echo "79862500" ;;
    opencode-linux-x64-musl.tar.gz)           echo "79891356" ;;
    opencode-linux-x64-baseline-musl.tar.gz)  echo "79891355" ;;
    opencode-linux-arm64.tar.gz)              echo "78729407" ;;
    opencode-linux-arm64-musl.tar.gz)         echo "78461019" ;;
    *)              die "OpenCode: no size pin recorded for asset $1" ;;
  esac
}

opencode_asset_sha256() {
  case "$1" in
    opencode-linux-x64.tar.gz)                echo "47734e08968b30cc22a0bffb6d9feeed76ad4aa743213a12122040392d09a057" ;;
    opencode-linux-x64-baseline.tar.gz)       echo "8443113b3f3dfebf8b0fa91c4377e5519a62b9231732d9344a5df001e4a852b3" ;;
    opencode-linux-x64-musl.tar.gz)           echo "2a22da39d0b69681272f4daeb51316244eda5c3d606d9e507d61bbf5c1b868a2" ;;
    opencode-linux-x64-baseline-musl.tar.gz)  echo "bc6b0d702163d859161ee8e43ea3f16d1bd43b305ac7ce17742eb01ba72489f3" ;;
    opencode-linux-arm64.tar.gz)              echo "5b68c1f4c5e75b4134e664cc8f36d634d64208d4fcfe5bcf3b48bab699c2dbac" ;;
    opencode-linux-arm64-musl.tar.gz)         echo "45407388777dfc1894591c9727c169f202ad92c75757038950630a0fbb12ca97" ;;
    *)              die "OpenCode: no SHA256 pin recorded for asset $1" ;;
  esac
}

install_opencode() {
  step "OpenCode (direct GitHub release, pinned $OPENCODE_VERSION)"
  need_cmd curl
  need_cmd tar
  mkdir -p "$XDG_BIN_HOME"

  local asset
  asset="$(opencode_asset_name)"
  local url="https://github.com/$OPENCODE_REPO/releases/download/v$OPENCODE_VERSION/$asset"
  local tmp="$XDG_DATA_HOME/_opencode.tar.gz"
  local tmpdir="$XDG_DATA_HOME/_opencode-extract"

  echo "  Downloading $asset"
  curl -fsSL "$url" -o "$tmp" || die "OpenCode download failed: $url"
  verify_pinned_asset "$tmp" "$(opencode_asset_size "$asset")" "$(opencode_asset_sha256 "$asset")" "opencode ($asset)"

  rm -rf "$tmpdir"
  mkdir -p "$tmpdir"
  tar --no-same-owner -xzf "$tmp" -C "$tmpdir"

  # The tarball holds a single 'opencode' binary — drop it straight into
  # XDG_BIN_HOME (already on PATH). No install dir, no symlink needed.
  [[ -f "$tmpdir/opencode" ]] || die "OpenCode archive is missing the 'opencode' binary"
  # Fresh-install contract: remove any stale target before installing.
  rm -f "$XDG_BIN_HOME/opencode"
  mv -f "$tmpdir/opencode" "$XDG_BIN_HOME/opencode"
  chmod +x "$XDG_BIN_HOME/opencode"
  rm -rf "$tmpdir" "$tmp"
  ok "opencode installed: $XDG_BIN_HOME/opencode ($("$XDG_BIN_HOME/opencode" --version 2>&1 | head -1))"
  record_tool_env_vars OPENCODE_CONFIG_DIR
  record_tool_path_dirs "$XDG_BIN_HOME"
  wire_tool opencode OPENCODE_CONFIG_DIR -- "$XDG_BIN_HOME"
}

