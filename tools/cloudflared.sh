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
    cloudflared-linux-amd64)        echo "40733367" ;;
    cloudflared-linux-arm64)        echo "38129246" ;;
    cloudflared-darwin-amd64.tgz)   echo "22082726" ;;
    cloudflared-darwin-arm64.tgz)   echo "20120113" ;;
    *)              die "cloudflared: no size pin recorded for asset $1" ;;
  esac
}

cloudflared_asset_sha256() {
  case "$1" in
    cloudflared-linux-amd64)        echo "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2" ;;
    cloudflared-linux-arm64)        echo "4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947" ;;
    cloudflared-darwin-amd64.tgz)   echo "f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97" ;;
    cloudflared-darwin-arm64.tgz)   echo "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3" ;;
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

