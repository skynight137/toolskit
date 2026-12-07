#!/usr/bin/env bash
# toolkit-podman-watch.sh — poll: is the Podman keeper installed, and is podman present?
# Wakes a worker when the keeper is missing (redeploy wiped /etc) or podman
# is missing, so the keeper gets re-installed and Podman restored.
# The keeper lives in the toolskit (tools/podman-keeper.sh) and is
# installed to $XDG_BIN_HOME/podman-keeper (persistent). The installer is
# the toolskit setup entry: bash ~/xib247/toolskit/install.sh --machine muse --podman.
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

KEEPER_TIMER=/etc/systemd/system/podman-keeper.timer
INSTALLER="bash $HOME/xib247/toolskit/install.sh --machine muse --podman"

keeper_missing=0
podman_missing=0

if [ ! -f "$KEEPER_TIMER" ]; then
    keeper_missing=1
fi

# The installer symlinks the static binary into $XDG_BIN_HOME (podman IS on
# PATH now), but the keeper needs the BUNDLE, not just any podman on PATH —
# so check the static binary directly (the source of truth).
STATIC_PODMAN=$HOME/podman-static/podman-linux-amd64/usr/local/bin/podman
if [ ! -x "$STATIC_PODMAN" ]; then
    podman_missing=1
fi

if [ "$keeper_missing" = 1 ] || [ "$podman_missing" = 1 ]; then
    log "observation" "{\"keeper_missing\":$keeper_missing,\"podman_missing\":$podman_missing}"
    wake "podman-keeper-missing-or-podman-down" "{\"keeper_missing\":$keeper_missing,\"podman_missing\":$podman_missing,\"installer\":\"$INSTALLER\"}"
else
    silent "keeper-installed-podman-present" "{}"
fi
