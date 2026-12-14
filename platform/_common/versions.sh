# shellcheck shell=bash
# Shared version / URL pins — one source of truth for both profiles.
# Sourced by profile-repl.sh and profile-muse.sh; lanes read these names.
# A pin moves here, never in a profile or a lane.

# Version / URL config ──────────────────────────────────────────────────────
JAVA_MAJOR="${JAVA_MAJOR:-25}"
NODE_MAJOR="26"
# Node: pinned exact release (security bump 2026-12-14, 26.15.0);
# lane installs this version, doctor fails on skew. Move pin here only.
NODE_VERSION="26.15.0"
ANDROID_PLATFORM="android-37.0"
ANDROID_BUILD_TOOLS="37.0.0"
CMDLINE_TOOLS_URL="https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
# Google publishes no checksum file next to the zip; size + SHA256 pins
# computed from the official download, move with the URL above.
CMDLINE_TOOLS_SIZE="153607504"
CMDLINE_TOOLS_SHA256="2d2d50857e4eb553af5a6dc3ad507a17adf43d115264b1afc116f95c92e5e258"
JAVA_TOOL_OPTS_VALUE="-XX:-UsePerfData --enable-native-access=ALL-UNNAMED"
# uv: pinned release, installed from the versioned GitHub tarball
# (astral-sh/uv) with its published .sha256 sidecar — no installer
# script, so the version on the box is the version recorded here.
UV_VERSION="0.13.15"
# ollama: pinned release, installed from the versioned GitHub tarball
# (ollama/ollama) with its published sha256sum.txt — no installer
# script, so the version on the box is the version recorded here.
OLLAMA_VERSION="0.40.22"
OLLAMA_RELEASE_BASE="https://github.com/ollama/ollama/releases/download"

# AI coding (direct binary downloads — no curl|bash installers)
OPENCODE_REPO="anomalyco/opencode"
OPENCODE_VERSION="1.19.6"
CLAUDE_RELEASE_BASE="https://downloads.claude.ai/claude-code-releases"
CLAUDE_VERSION="2.1.346"

# Download / media tools (direct binaries — no curl|bash, no installers)
# rclone: pinned release on downloads.rclone.org (the canonical
# mirror of github.com/rclone/rclone/releases); the version dir
# publishes SHA256SUMS, which the lane verifies against.
RCLONE_VERSION="1.76.1"
RCLONE_DOWNLOAD_BASE="https://downloads.rclone.org"
# qbittorrent-nox: static single binary, arch-prefixed asset name.
# The release tag is release-<qbt version>_v<libtorrent version>; the
# release publishes no checksum asset, so tools/qbittorrent.sh
# carries size + SHA256 pins that move with this version.
QBT_VERSION="5.3.1_v2.1.3"
QBT_RELEASE_BASE="https://github.com/userdocs/qbittorrent-nox-static/releases/download"
# aria2c: github.com/aria2/aria2 releases ship SOURCE ONLY (no Linux binary);
# abcfy2/aria2-static-build repackages those releases as static musl binaries.
# No checksum asset either — size + SHA256 pins live in aria2c.sh.
ARIA2_VERSION="1.37.0"
ARIA2_RELEASE_BASE="https://github.com/abcfy2/aria2-static-build/releases/download"
# ffmpeg: BtbN static GPL builds (newer than the Replit Nix-built ffmpeg 6.1.2).
# BtbN publishes no numbered-release tarballs: the pinned form is one
# dated autobuild release (immutable) whose assets are named by the
# exact master commit they were built from; its checksums.sha256 is
# verified by the lane.
FFMPEG_VERSION="N-129944-ge061d2c014"
FFMPEG_RELEASE_TAG="autobuild-2026-12-13-12-49"
FFMPEG_RELEASE_BASE="https://github.com/BtbN/FFmpeg-Builds/releases/download"
# 7z: official 7-Zip for Linux (ip7z/7zip releases — 7-zip.org links the
# Linux tarballs there since 26.06; /a/ only hosts the older 23.01). The
# tarball holds a '7zz' binary; the lane installs it as both '7z' (the name
# xbotz's SevenZService resolves) and '7zz'. No checksum asset upstream —
# size + SHA256 pins live in tools/7z.sh and move with this version.
# Asset name drops the dots: 26.06 -> 7z2606-linux-<arch>.tar.xz.
# (Named SEVENZ_* — a bash variable cannot start with a digit, so 7Z_* is
# not a valid assignment.)
SEVENZ_VERSION="26.06"
SEVENZ_RELEASE_BASE="https://github.com/ip7z/7zip/releases/download"

# Remote access (direct binaries — see references/exposing-ports.md)
# cloudflared: Cloudflare's tunnel client. Versionless asset names,
# and the release publishes NO checksum asset (only the binary and
# the .deb/.rpm packages), so tools/cloudflared.sh carries size +
# SHA256 pins computed from the official downloads; they move with
# this version.
CLOUDFLARED_VERSION="2026.12.0"
CLOUDFLARED_RELEASE_BASE="https://github.com/cloudflare/cloudflared/releases/download"
# tailscale: official stable channel, pinned version — one pin for both
# machines (the muse profile's old TSVER copy is gone). The tarball name
# embeds the version, and each archive has a `<tarball>.sha256` next to
# it (verified).
TS_VERSION="1.106.5"
TS_PKGS_BASE="https://pkgs.tailscale.com/stable"
# sshx: collaborative web terminal. Its GitHub releases carry NO assets at all
# (checked: v0.4.1 has none); the canonical artifact is the versionless S3
# tarball the sshx.io/get script pulls. No checksum published.
SSHX_DOWNLOAD_BASE="https://s3.amazonaws.com/sshx"
SSHX_VERSION="0.4.1"

# The tour client's playwright pin — the version proven for the tour
# venv (tools/tour-venv.sh). Playwright is the tour's own runtime,
# not any browser's.
TOUR_PLAYWRIGHT_VERSION="1.66.0"
MOLI_VERSION="1.1.31"
MOLI_RELEASE_BASE="https://github.com/lexmount/moli/releases/download"
# Camofox: the npm package is pinned — a bare `npm install -g` would
# float to latest on every re-run and silently move the browser (and
# the engine camoufox-js fetches for it) under a running fleet.
CAMOFOX_VERSION="1.19.0"

# AI agent
HERMES_INSTALL_URL="https://hermes-agent.nousresearch.com/install.sh"
HERMES_REPO_URL="https://github.com/NousResearch/hermes-agent.git"

# podman: static bundle (mgoltzsche/podman-static), pinned release.
# The lane (tools/podman.sh) verifies the tarball against
# PODMAN_TARBALL_SHA256 — the SHA256 of the v6.2.1 podman-linux-amd64
# asset, computed from the verified bundle already on muse-hop.
# PODMAN_TARBALL_SIZE is its byte size (same bundle). The lane prefers
# the local eval tarball when its SHA256 matches this pin, and downloads
# from PODMAN_RELEASE_BASE otherwise.
PODMAN_VERSION="6.2.1"
PODMAN_RELEASE_BASE="https://github.com/mgoltzsche/podman-static/releases/download"
PODMAN_TARBALL_SHA256="e95435d3ad37be41ec00a6b10ea5063563c9f8b485da47fbb1cbc21eb102464f"
PODMAN_TARBALL_SIZE="35490537"
