# shellcheck shell=bash
# Shared version / URL pins — one source of truth for both profiles.
# Sourced by profile-repl.sh and profile-muse.sh; lanes read these names.
# A pin moves here, never in a profile or a lane.

# Version / URL config ──────────────────────────────────────────────────────
JAVA_MAJOR="${JAVA_MAJOR:-24}"
NODE_MAJOR="26"
ANDROID_PLATFORM="android-37.0"
ANDROID_BUILD_TOOLS="37.0.0"
CMDLINE_TOOLS_URL="https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
JAVA_TOOL_OPTS_VALUE="-XX:-UsePerfData --enable-native-access=ALL-UNNAMED"
# uv: pinned release, installed from the versioned GitHub tarball
# (astral-sh/uv) with its published .sha256 sidecar — no installer
# script, so the version on the box is the version recorded here.
UV_VERSION="0.13.10"
# ollama: pinned release, installed from the versioned GitHub tarball
# (ollama/ollama) with its published sha256sum.txt — no installer
# script, so the version on the box is the version recorded here.
OLLAMA_VERSION="0.40.19"
OLLAMA_RELEASE_BASE="https://github.com/ollama/ollama/releases/download"

# AI coding (direct binary downloads — no curl|bash installers)
OPENCODE_REPO="anomalyco/opencode"
OPENCODE_VERSION="1.19.6"
CLAUDE_RELEASE_BASE="https://downloads.claude.ai/claude-code-releases"
CLAUDE_VERSION="2.1.332"
# ORI tags its CLI releases cli-<version>-<commit>; the tag is the
# release path segment, so ORI_VERSION carries the whole tag.
ORI_VERSION="cli-0.17.5-acfcfe1"
ORI_RELEASE_BASE="https://github.com/OpenRouterLabs/ori-releases/releases/download"

# Download / media tools (direct binaries — no curl|bash, no installers)
# rclone: pinned release on downloads.rclone.org (the canonical
# mirror of github.com/rclone/rclone/releases); the version dir
# publishes SHA256SUMS, which the lane verifies against.
RCLONE_VERSION="1.76.0"
RCLONE_DOWNLOAD_BASE="https://downloads.rclone.org"
# qbittorrent-nox: static single binary, arch-prefixed asset name.
# The release tag is release-<qbt version>_v<libtorrent version>; the
# release publishes no checksum asset, so scripts/setup/qbittorrent.sh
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
FFMPEG_VERSION="N-129398-gbfce5ca571"
FFMPEG_RELEASE_TAG="autobuild-2026-11-29-12-41"
FFMPEG_RELEASE_BASE="https://github.com/BtbN/FFmpeg-Builds/releases/download"
# 7z: official 7-Zip for Linux (ip7z/7zip releases — 7-zip.org links the
# Linux tarballs there since 26.06; /a/ only hosts the older 23.01). The
# tarball holds a '7zz' binary; the lane installs it as both '7z' (the name
# xbotz's SevenZService resolves) and '7zz'. No checksum asset upstream —
# size + SHA256 pins live in scripts/setup/7z.sh and move with this version.
# Asset name drops the dots: 26.06 -> 7z2606-linux-<arch>.tar.xz.
# (Named SEVENZ_* — a bash variable cannot start with a digit, so 7Z_* is
# not a valid assignment.)
SEVENZ_VERSION="26.06"
SEVENZ_RELEASE_BASE="https://github.com/ip7z/7zip/releases/download"

# Remote access (direct binaries — see references/exposing-ports.md)
# cloudflared: Cloudflare's tunnel client. Versionless asset names,
# and the release publishes NO checksum asset (only the binary and
# the .deb/.rpm packages), so scripts/setup/cloudflared.sh carries size +
# SHA256 pins computed from the official downloads; they move with
# this version.
CLOUDFLARED_VERSION="2026.11.2"
CLOUDFLARED_RELEASE_BASE="https://github.com/cloudflare/cloudflared/releases/download"
# tailscale: official stable channel, pinned version — one pin for both
# machines (the muse profile's old TSVER copy is gone). The tarball name
# embeds the version, and each archive has a `<tarball>.sha256` next to
# it (verified).
TS_VERSION="1.104.7"
TS_PKGS_BASE="https://pkgs.tailscale.com/stable"
# sshx: collaborative web terminal. Its GitHub releases carry NO assets at all
# (checked: v0.4.1 has none); the canonical artifact is the versionless S3
# tarball the sshx.io/get script pulls. No checksum published.
SSHX_DOWNLOAD_BASE="https://s3.amazonaws.com/sshx"

# Lightpanda: lightweight headless browser (CDP server) for keep-alive
# tours. Pinned release — the release publishes NO checksum asset, so
# scripts/setup/lightpanda.sh carries the per-arch size + SHA256 pins computed
# from the official downloads; they move with this version.
LIGHTPANDA_VERSION="1.0.6"
LIGHTPANDA_RELEASE_BASE="https://github.com/lightpanda-io/browser/releases/download"
# The tour client's playwright pin — the version proven against
# Lightpanda 1.0.3's CDP in the fleet trial (references/lightpanda.md).
LIGHTPANDA_PLAYWRIGHT_VERSION="1.65.1"
MOLI_VERSION="1.1.28"
MOLI_RELEASE_BASE="https://github.com/lexmount/moli/releases/download"
# Camofox: the npm package is pinned — a bare `npm install -g` would
# float to latest on every re-run and silently move the browser (and
# the engine camoufox-js fetches for it) under a running fleet.
CAMOFOX_VERSION="1.19.0"

# AI agent
HERMES_INSTALL_URL="https://hermes-agent.nousresearch.com/install.sh"

# podman: static bundle (mgoltzsche/podman-static), pinned release.
# The lane (scripts/setup/podman.sh) verifies the tarball against
# PODMAN_TARBALL_SHA256 — the SHA256 of the v6.1.4 podman-linux-amd64
# asset, computed from the verified bundle already on muse-hop.
# The lane prefers the local eval tarball when its SHA256 matches this
# pin, and downloads from PODMAN_RELEASE_BASE otherwise.
PODMAN_VERSION="6.1.4"
PODMAN_RELEASE_BASE="https://github.com/mgoltzsche/podman-static/releases/download"
PODMAN_TARBALL_SHA256="9dd51073fac5a1742f88cf3caff5554615cb4d67ba554d25e8807be635547af5"
