#!/usr/bin/env bash
# podman-keeper.sh — keep the static Podman install alive across redeploys.
# Source of truth: this file in the toolskit repo (scripts/setup/podman-keeper.sh).
# The installer (scripts/setup/podman.sh) copies it to $XDG_BIN_HOME/podman-keeper
# (persistent — $HOME survives redeploys) and registers the systemd timer
# (every 5 min). /etc is WIPED on redeploy, so after a redeploy the timer
# must be re-registered (the installer does that; the toolkit-podman-watch
# hook runs the installer when the timer is missing).
#
# This keeper keeps PODMAN itself alive — nothing else. It does NOT manage
# n8n (n8n is outside Podman by operator decision), it does NOT restore
# the box config (apt sources, timezone — that is the restore layer's job,
# run by install.sh step 0). It checks: static binary present, containers.conf
# present, crun wrapper present, and podman executes.
#
# Home resolution: the systemd unit sets PODMAN_HOME to the owning user's
# home; when run by hand it falls back to $HOME. Never hardcode /home/hatch
# — this script must work on any muse VM.
#
# Idempotent: safe to run repeatedly; only acts when something is missing.
set -u
PODMAN_HOME="${PODMAN_HOME:-$HOME}"
LOG="$PODMAN_HOME/workspace/logs/podman-keeper.log"
STATIC_DIR="$PODMAN_HOME/podman-static/podman-linux-amd64"
STATIC_PODMAN="$STATIC_DIR/usr/local/bin/podman"
STATIC_ROOT="$PODMAN_HOME/.local/share/containers-static/storage"
STATIC_RUNROOT=/run/containers/storage-static
EVAL_TARBALL="$PODMAN_HOME/workspace/podman-static-eval/podman-linux-amd64.tar.gz"
CRUN_WRAPPER="$PODMAN_HOME/.local/bin/crun"
mkdir -p "$(dirname "$LOG")"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG"; }

export http_proxy=http://hatch-egress-proxy:3128 https_proxy=http://hatch-egress-proxy:3128 \
       HTTP_PROXY=http://hatch-egress-proxy:3128 HTTPS_PROXY=http://hatch-egress-proxy:3128

sp() {
    "$STATIC_PODMAN" --root "$STATIC_ROOT" --runroot "$STATIC_RUNROOT" \
        --storage-driver=vfs --runtime="$CRUN_WRAPPER" "$@"
}

# 1. Static binary present? If not, restore from the eval tarball
# (same bundle, already verified). If the tarball is gone too, give up —
# the toolkit-podman-watch hook runs the installer, which re-downloads it.
if [ ! -x "$STATIC_PODMAN" ]; then
    log "static podman missing — restoring"
    if [ -f "$EVAL_TARBALL" ]; then
        log "extracting from eval tarball $EVAL_TARBALL"
        mkdir -p "$PODMAN_HOME/podman-static"
        if tar -xzf "$EVAL_TARBALL" -C "$PODMAN_HOME/podman-static" >> "$LOG" 2>&1 \
           && [ -x "$STATIC_PODMAN" ]; then
            log "static podman restored from tarball: $($STATIC_PODMAN --version 2>/dev/null)"
        else
            log "tarball extraction FAILED — giving up this run, will retry"
            exit 1
        fi
    else
        log "eval tarball missing too — cannot restore static podman (installer must re-download it)"
        exit 1
    fi
fi

# 1b. containers.conf: static podman's conmon/netavark live in the bundle,
# not in system paths. The $HOME copy is the source of truth; the keeper
# runs with HOME=/root (systemd service as root), so ensure the /root copy
# exists too (recreate it from the $HOME copy if wiped).
if [ ! -f /root/.config/containers/containers.conf ]; then
    if [ -f "$PODMAN_HOME/.config/containers/containers.conf" ]; then
        mkdir -p /root/.config/containers
        cp "$PODMAN_HOME/.config/containers/containers.conf" /root/.config/containers/containers.conf
        log "containers.conf restored to /root/.config/containers/"
    else
        log "containers.conf missing in BOTH $PODMAN_HOME and /root — podman will fail (installer must rewrite it)"
        exit 1
    fi
fi

# 1c. crun wrapper present? Podman invokes the runtime through it (it injects
# --no-new-keyring, which this kernel needs). The installer writes it; if it
# is gone, the installer must restore it — fail loudly so the watcher acts.
if [ ! -x "$CRUN_WRAPPER" ]; then
    log "crun wrapper missing at $CRUN_WRAPPER — installer must restore it"
    exit 1
fi

# 2. Podman executes? A present binary that cannot run is as bad as missing.
if ! "$STATIC_PODMAN" --version >> "$LOG" 2>&1; then
    log "static podman binary present but --version FAILED — installer must restore it"
    exit 1
fi

exit 0
