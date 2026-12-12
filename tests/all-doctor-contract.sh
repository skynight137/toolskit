#!/usr/bin/env bash
# Contract test for batch 1: --all completeness + doctor pin/timeout wiring.
# Static on purpose: installing every tool is the CI lane job; this test
# guards the lists that drifted (muse --all missed uv/podman/agent-link,
# repl --all missed moli/tor, doctor never compared pins).
set -u
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fail=0
need() { # file pattern label
  if ! grep -qE -- "$2" "$repo_root/$1"; then
    echo "FAIL: $3 ($1: $2)"
    fail=1
  fi
}

# Muse --all sets every muse lane, including the DO_* dispatched ones.
for flag in INSTALL_UV INSTALL_NODE INSTALL_OPENCODE INSTALL_OLLAMA \
            INSTALL_CLAUDE INSTALL_HERMES INSTALL_RCLONE INSTALL_QBT \
            INSTALL_ARIA2 INSTALL_FFMPEG INSTALL_7Z INSTALL_CLOUDFLARED \
            INSTALL_TAILSCALE INSTALL_SSHX INSTALL_PODMAN INSTALL_JAVA \
            INSTALL_ANDROID INSTALL_MOLI INSTALL_CAMOFOX INSTALL_TOUR_VENV; do
  need platform/muse/common.sh "$flag=true" "muse --all sets $flag"
done
need platform/muse/common.sh 'DO_TOR=1' "muse --all sets DO_TOR"
need platform/muse/common.sh 'DO_AGENT_LINK=1' "muse --all sets DO_AGENT_LINK"

# Repl --all sets every repl lane.
for flag in INSTALL_ANDROID INSTALL_JAVA INSTALL_NODE INSTALL_UV \
            INSTALL_OPENCODE INSTALL_OLLAMA INSTALL_CLAUDE INSTALL_HERMES \
            INSTALL_RCLONE INSTALL_QBT INSTALL_ARIA2 INSTALL_FFMPEG \
            INSTALL_7Z INSTALL_CLOUDFLARED INSTALL_TAILSCALE INSTALL_SSHX \
            INSTALL_CONNECT INSTALL_CAMOFOX INSTALL_MOLI INSTALL_TOR \
            INSTALL_HERMES_CHROMIUM INSTALL_TOUR_VENV; do
  need platform/_common/rc.sh "$flag=true" "repl --all sets $flag"
done

# Doctor compares pins, time-boxes probes, and covers podman/agent-link.
need platform/_common/doctor.sh 'version skew' "doctor reports version skew"
need platform/_common/doctor.sh 'timeout "\$timeout_s"' "doctor time-boxes probes"
need platform/_common/doctor.sh 'check_tool "podman"' "doctor checks podman"
need platform/_common/doctor.sh 'check_tool "agent-link"' "doctor checks agent-link"
need platform/muse/profile-muse.sh '--fix\) FIX=true' "muse parser accepts --fix"

# Ibox --verify is a pin-check over every ibox lane, not a 4-line status.
for tool in node uv 7z rclone ffmpeg cloudflared sshx aria2c claude \
            opencode qbittorrent-nox java ollama moli tor podman; do
  need platform/ibox/profile-ibox.sh "vcheck \"$tool\"" "ibox verify checks $tool"
done
need platform/ibox/profile-ibox.sh 'verify FAILED' "ibox verify fails on skew"

# Supply chain: no curl|sh anywhere; checksum verification per lane.
if grep -rnE 'curl[^|]*\| *(sh|bash)' platform tools install.sh \
     | grep -vE ':[0-9]+: *#'; then
  echo "FAIL: curl|sh installer present"; fail=1
fi
need tools/node.sh 'SHASUMS256' "node verifies SHASUMS256"
need tools/java.sh 'checksum' "java verifies Adoptium checksum"
need tools/android.sh 'verify_pinned_asset "\$TMP_ZIP"' "cmdline-tools pin-verified"
need tools/sshx.sh 'verify_pinned_asset "\$tmp" "\$\(sshx_asset_size\)"' "sshx pin-verified"
need platform/ibox/profile-ibox.sh 'TS_PKGS_BASE/\$_tar' "ibox tailscale pinned tarball"
need tools/ollama.sh 'DPkg::Lock::Timeout' "ollama zstd apt hard-fails with lock wait"
need platform/_common/cleanup.sh 'clean_agent_link' "clean covers agent-link"
need platform/_common/cleanup.sh 'tour-venv\|tor\|agent-link' "clean target list includes tor + agent-link"

if (( fail )); then
  echo "FAIL: all/doctor contract"
  exit 1
fi
echo "PASS: all/doctor contract"
