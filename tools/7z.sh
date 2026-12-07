# shellcheck shell=bash
# 7z installer (official 7-Zip for Linux, pinned release). Sourced by install.sh.
# 7-Zip — the console version from ip7z/7zip releases (7-zip.org links the
# Linux tarballs there since 26.06; the /a/ dir on 7-zip.org only hosts the
# older 23.01). The tarball holds a single top-level '7zz' binary (+ '7zzs',
# docs) — no checksum asset upstream, so the size + SHA256 pins below
# (computed from the official downloads, moved with SEVENZ_VERSION) are the
# verification. Installed as BOTH '7z' (the name xbotz's SevenZService
# resolves via shutil.which) and '7zz' (the upstream binary name).
sevenz_tar_name() {
  case "$(uname -m)" in
    x86_64|amd64)   echo "7z${SEVENZ_VERSION//./}-linux-x64.tar.xz" ;;
    aarch64|arm64)  echo "7z${SEVENZ_VERSION//./}-linux-arm64.tar.xz" ;;
    *)              die "7z: unsupported arch $(uname -m)" ;;
  esac
}

# Pinned size (bytes) + SHA256 of the official $SEVENZ_VERSION asset.
sevenz_asset_size() {
  case "$(uname -m)" in
    x86_64|amd64)   echo "1575552" ;;
    aarch64|arm64)  echo "1326668" ;;
    *)              die "7z: unsupported arch $(uname -m)" ;;
  esac
}

sevenz_asset_sha256() {
  case "$(uname -m)" in
    x86_64|amd64)   echo "2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e" ;;
    aarch64|arm64)  echo "edcc408aacce77da5223728f2eceb5e9f6dc713b8a9df934ad21e2a7f7560627" ;;
    *)              die "7z: unsupported arch $(uname -m)" ;;
  esac
}

install_7z() {
  step "7z (official 7-Zip for Linux, pinned $SEVENZ_VERSION)"
  need_cmd curl
  need_cmd tar
  mkdir -p "$XDG_BIN_HOME"

  local asset
  asset="$(sevenz_tar_name)"
  local url="$SEVENZ_RELEASE_BASE/$SEVENZ_VERSION/$asset"
  local tmp="$XDG_DATA_HOME/_7z.tar.xz"
  local tmpdir="$XDG_DATA_HOME/_7z-extract"

  echo "  Downloading $asset"
  curl -fsSL "$url" -o "$tmp" || die "7z download failed: $url"
  verify_pinned_asset "$tmp" "$(sevenz_asset_size)" "$(sevenz_asset_sha256)" "7z ($asset)"

  rm -rf "$tmpdir"
  mkdir -p "$tmpdir"
  tar --no-same-owner -xJf "$tmp" -C "$tmpdir"
  [[ -f "$tmpdir/7zz" ]] || die "7z archive is missing the '7zz' binary"
  rm -f "$XDG_BIN_HOME/7z" "$XDG_BIN_HOME/7zz"
  cp -f "$tmpdir/7zz" "$XDG_BIN_HOME/7z"
  cp -f "$tmpdir/7zz" "$XDG_BIN_HOME/7zz"
  chmod +x "$XDG_BIN_HOME/7z" "$XDG_BIN_HOME/7zz"
  rm -rf "$tmpdir" "$tmp"
  ok "7z installed: $XDG_BIN_HOME/7z ($("$XDG_BIN_HOME/7z" 2>&1 | head -1))"
  record_tool_path_dirs "$XDG_BIN_HOME"
  wire_tool 7z -- "$XDG_BIN_HOME"
}
