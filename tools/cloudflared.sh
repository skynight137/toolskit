# shellcheck shell=bash
# cloudflared installer (Cloudflare Tunnel client, pinned release). Sourced by install.sh.
# install.sh owns this name in $XDG_BIN_HOME. An existing SYMLINK at the
# target is reported before it is replaced (a symlink is the fingerprint
# of a hand-rolled install); a plain file is replaced quietly.
# Report a foreign binary we are about to replace. Only a symlink is worth
# announcing, because only a symlink proves the path came from elsewhere.
# (Shared with the sibling remote-access files cloudflared.sh / tailscale.sh /
# sshx.sh — keep the three copies in sync.)
_bin_replace_note() {
  local p="$1"
  [[ -L "$p" ]] || return 0
  warn "replacing the existing symlink $p -> $(readlink "$p" 2>/dev/null) (left by an older manual install)"
}

# cloudflared — Cloudflare's tunnel client, pinned release
# ($CLOUDFLARED_VERSION in the profile). Versionless asset names, and the
# release publishes no checksum asset (only the binary and the .deb/.rpm
# packages), so the size + SHA256 pins below — computed from the official
# downloads — are the verification; they move WITH CLOUDFLARED_VERSION.
cloudflared_asset_name() {
  local os=linux
  [[ "$(uname -s)" == Darwin ]] && os=darwin
  case "$(uname -m)" in
    x86_64|amd64)   echo "cloudflared-$os-amd64$([[ $os == darwin ]] && echo .tgz)" ;;
    aarch64|arm64)  echo "cloudflared-$os-arm64$([[ $os == darwin ]] && echo .tgz)" ;;
    *)              die "cloudflared: unsupported arch $(uname -m)" ;;
  esac
}

# Pinned size (bytes) + SHA256 of the official $CLOUDFLARED_VERSION asset.
cloudflared_asset_size() {
  case "$1" in
    cloudflared-linux-amd64)        echo "40420102" ;;
    cloudflared-linux-arm64)        echo "37846263" ;;
    cloudflared-darwin-amd64.tgz)   echo "21901409" ;;
    cloudflared-darwin-arm64.tgz)   echo "19979778" ;;
    *)              die "cloudflared: no size pin recorded for asset $1" ;;
  esac
}

cloudflared_asset_sha256() {
  case "$1" in
    cloudflared-linux-amd64)        echo "55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef" ;;
    cloudflared-linux-arm64)        echo "113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373" ;;
    cloudflared-darwin-amd64.tgz)   echo "09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7" ;;
    cloudflared-darwin-arm64.tgz)   echo "898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60" ;;
    *)              die "cloudflared: no SHA256 pin recorded for asset $1" ;;
  esac
}

install_cloudflared() {
  step "cloudflared (Cloudflare Tunnel client, pinned $CLOUDFLARED_VERSION)"
  need_cmd curl
  mkdir -p "$XDG_BIN_HOME"

  local asset url tmp
  asset="$(cloudflared_asset_name)"
  url="$CLOUDFLARED_RELEASE_BASE/$CLOUDFLARED_VERSION/$asset"
  tmp="$XDG_DATA_HOME/_cloudflared.bin"

  echo "  Downloading $asset"
  curl -fsSL "$url" -o "$tmp" || die "cloudflared download failed: $url"
  verify_pinned_asset "$tmp" "$(cloudflared_asset_size "$asset")" "$(cloudflared_asset_sha256 "$asset")" "cloudflared ($asset)"
  if [[ "$asset" == *.tgz ]]; then
    # darwin assets ship as a tarball wrapping the bare binary
    local exdir="$XDG_DATA_HOME/_cloudflared-extract"
    rm -rf "$exdir"; mkdir -p "$exdir"
    tar --no-same-owner -xzf "$tmp" -C "$exdir" || die "cloudflared archive extract failed"
    local inner
    inner="$(find "$exdir" -type f -name cloudflared -print -quit)"
    [[ -n "$inner" ]] || die "cloudflared archive is missing the 'cloudflared' binary"
    mv -f "$inner" "$tmp"; rm -rf "$exdir"
  fi
  chmod +x "$tmp"
  _bin_replace_note "$XDG_BIN_HOME/cloudflared"
  rm -f "$XDG_BIN_HOME/cloudflared"
  mv -f "$tmp" "$XDG_BIN_HOME/cloudflared"
  ok "cloudflared installed: $XDG_BIN_HOME/cloudflared ($("$XDG_BIN_HOME/cloudflared" --version 2>&1 | head -1))"
  ok "  quick tunnel (no account, prints a https://<rand>.trycloudflare.com URL):"
  ok "    cloudflared tunnel --url http://localhost:<port>"
  ok "  named tunnel: cloudflared tunnel run --token \"\$TOKEN\"  (see references/exposing-ports.md)"
  record_tool_path_dirs "$XDG_BIN_HOME"
  wire_tool cloudflared -- "$XDG_BIN_HOME"
}

