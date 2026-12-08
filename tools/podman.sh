# shellcheck shell=bash
# podman installer (static Podman bundle + keeper). Sourced by install.sh.
# Installs mgoltzsche/podman-static (pinned $PODMAN_VERSION) into
# $HOME/podman-static, writes containers.conf, the crun wrapper, and
# installs the keeper to $XDG_BIN_HOME/podman-keeper (persistent — $HOME
# survives redeploys) with its systemd timer.
#
# Binary location rule: binaries go in XDG_BIN_HOME (default ~/.local/bin).
# The keeper is an executable script, so it lives there too — NOT in
# /usr/local/sbin (wiped on every redeploy; that was the old installer's
# mistake and the reason the keeper had to be re-installed after each
# redeploy). After this installer runs, a redeploy only loses the timer
# registration in /etc; the keeper script itself survives in $HOME.
#
# Platform limit (NOT a kit gap — e2e ibox 2026-12-08): the InstaBox
# guest kernel denies mount inside a user namespace (`unshare -Urm
# mount -t proc` -> permission denied), so a container fails to start
# (exit 126) even when policy.json + pasta/passt are all in place.
# Podman on ibox is therefore install-correct but container execution
# is blocked by the guest kernel; on muse-hop (where the kernel allows
# it) containers run. Do not "fix" this in the kit — there is no kit
# setting that grants the guest kernel a mount it refuses.
#
# This installer does NOT touch apt sources or timezone — those belong to
# the restore layer (museagent-restore-config.sh, install.sh step 0).
# It does NOT manage n8n — n8n is outside Podman by operator decision.

# Static Podman asset name (mgoltzsche/podman-static). Only linux/amd64
# is pinned — the muse VMs are x86_64; aarch64 would need a new pin.
podman_asset_name() {
  case "$(uname -m)" in
    x86_64|amd64) echo "podman-linux-amd64.tar.gz" ;;
    *)            die "podman: unsupported arch $(uname -m)" ;;
  esac
}

# Write ~/.config/containers/containers.conf pointing conmon + netavark
# at the static bundle's own binaries (ARRAY values — podman requires
# arrays here, not strings). Idempotent: only writes when missing/wrong.
podman_write_containers_conf() {
  local conf="$HOME/.config/containers/containers.conf"
  local bundle="$HOME/podman-static/podman-linux-amd64"
  mkdir -p "$(dirname "$conf")"
  if [[ -f "$conf" ]] \
    && grep -q "conmon_path = \[\"$bundle/usr/local/lib/podman/conmon\"\]" "$conf" \
    && grep -q "helper_binaries_dir = \[\"$bundle/usr/local/lib/podman\"\]" "$conf"; then
    ok "containers.conf already points at the bundle"
    return 0
  fi
  cat > "$conf" <<EOF
# Static podman bundle: point conmon at the bundle's own binary.
# The apt Podman (which provided /usr/bin/conmon) is wiped on redeploy
# and the os-intent replay is unreliable, so podman must use the
# static bundle's conmon instead of searching system paths.
[engine]
conmon_path = ["$bundle/usr/local/lib/podman/conmon"]
helper_binaries_dir = ["$bundle/usr/local/lib/podman"]
EOF
  ok "containers.conf written: $conf"
}

# Write ~/.config/containers/policy.json. Podman refuses to pull
# without one ("no such file or directory", exit 125 — e2e ibox
# 2026-12-08) and the static bundle's own copy
# ($bundle/etc/containers/policy.json) is never read from the bundle
# itself. Copy the bundle's policy (matching version); fall back to
# the standard default (insecureAcceptAnything) when it is absent.
podman_write_policy_json() {
  local policy="$HOME/.config/containers/policy.json"
  local bundle_policy="$HOME/podman-static/podman-linux-amd64/etc/containers/policy.json"
  mkdir -p "$(dirname "$policy")"
  if [[ -f "$bundle_policy" ]]; then
    if [[ -f "$policy" ]] && cmp -s "$bundle_policy" "$policy"; then
      ok "policy.json already installed: $policy"
      return 0
    fi
    cp -f "$bundle_policy" "$policy"
    ok "policy.json installed from bundle: $policy"
    return 0
  fi
  cat > "$policy" <<'EOF'
{
  "default": [
    {
      "type": "insecureAcceptAnything"
    }
  ]
}
EOF
  ok "policy.json written (default insecureAcceptAnything): $policy"
}

# Write the crun wrapper at $XDG_BIN_HOME/crun. The box's kernel denies
# keyring creation (crun fails "create keyring: Operation not permitted"
# under systemd), so the wrapper injects --no-new-keyring after `create`.
# Idempotent: only writes when missing (the wrapper is versioned here).
podman_write_crun_wrapper() {
  local wrapper="$XDG_BIN_HOME/crun"
  if [[ -x "$wrapper" ]] && grep -q -- "--no-new-keyring" "$wrapper" 2>/dev/null; then
    ok "crun wrapper already present: $wrapper"
    return 0
  fi
  mkdir -p "$XDG_BIN_HOME"
  cat > "$wrapper" <<'WRAPPER_EOF'
#!/bin/sh
# crun wrapper: inject --no-new-keyring after `create`.
# This box's kernel denies keyring creation (crun fails "create keyring:
# Operation not permitted" under systemd), so crun must keep the parent's
# session key instead of creating a new one. Podman's --runtime-flag cannot
# pass it (lands as a global crun option, not a create option), hence this
# wrapper. Podman invokes the runtime as: crun <global flags> create
# <create flags> <id> — so `create` is NOT $1 (global flags come first);
# the wrapper scans the args and inserts --no-new-keyring after `create`.
# Named `crun` so Podman accepts it as the crun runtime (a differently-named
# wrapper is rejected with --cgroups=disabled).
# Prefers the podman-static bundled crun; falls back to /usr/bin/crun
# (apt) if the bundle is absent — so a rollback to apt Podman keeps working.
echo "$(date '+%F %T') crun-wrapper invoked: $*" >> @PODMAN_HOME@/workspace/logs/crun-wrapper.log
# Rebuild "$@", inserting --no-new-keyring after the first `create`.
# (The `for` list is expanded once, so rebuilding "$@" inside is safe.)
first=1
for arg in "$@"; do
    if [ "$first" = "1" ]; then
        set -- "$arg"
        first=0
    else
        set -- "$@" "$arg"
    fi
    if [ "$arg" = "create" ]; then
        set -- "$@" --no-new-keyring
    fi
done
CRUN_REAL=@PODMAN_HOME@/podman-static/podman-linux-amd64/usr/local/bin/crun
[ -x "$CRUN_REAL" ] || CRUN_REAL=/usr/bin/crun
exec "$CRUN_REAL" "$@"
WRAPPER_EOF
  sed -i "s|@PODMAN_HOME@|$HOME|g" "$wrapper"
  chmod +x "$wrapper"
  ok "crun wrapper written: $wrapper"
}

# Install the keeper + its systemd timer. The keeper script lives in the
# toolskit repo (tools/podman-keeper.sh); it is copied to
# $XDG_BIN_HOME/podman-keeper (persistent) and the timer (system scope,
# every 5 min) runs it. /etc is wiped on redeploy, so the timer must be
# re-registered on every install — that is what this step does.
podman_install_keeper() {
  local here src dst
  here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  src="$here/podman-keeper.sh"
  dst="$XDG_BIN_HOME/podman-keeper"
  [[ -f "$src" ]] || die "podman keeper source missing: $src"
  mkdir -p "$XDG_BIN_HOME"
  install -m 755 "$src" "$dst"
  ok "keeper installed: $dst"

  # /etc is root-owned: on muse the installer runs as root (SUDO empty),
  # on ibox exec runs as non-root `user` with passwordless sudo, so every
  # /etc write and systemctl call goes through ${SUDO:-}.
  ${SUDO:-} tee /etc/systemd/system/podman-keeper.service > /dev/null <<EOF
[Unit]
Description=Keep the static Podman install alive
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=PODMAN_HOME=$HOME
ExecStart=$dst
TimeoutStartSec=1800
EOF

  ${SUDO:-} tee /etc/systemd/system/podman-keeper.timer > /dev/null <<'EOF'
[Unit]
Description=Run podman-keeper every 5 minutes

[Timer]
OnBootSec=60s
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
EOF

  ${SUDO:-} systemctl daemon-reload
  ${SUDO:-} systemctl enable --now podman-keeper.timer
  ok "keeper timer: $(${SUDO:-} systemctl is-active podman-keeper.timer) / $(${SUDO:-} systemctl is-enabled podman-keeper.timer)"

  # Run once immediately so the static install is verified right now,
  # not in 5 min.
  ${SUDO:-} systemctl start podman-keeper.service
  ok "keeper ran once (see $HOME/workspace/logs/podman-keeper.log)"
}

# Install the toolkit-podman-watch hook from this repo (platform/muse/hooks/).
# Distributed with --podman, same pattern as --tailscale's watcher: the
# repo holds the versioned hook, hooks/install.sh syncs it to ~/hooks/.
# Idempotent (install.sh only overwrites when the live copy differs).
podman_install_watcher() {
  local hooks_install=""
  if [[ -n "${MUSE_PAYLOAD_DIR:-}" && -f "$MUSE_PAYLOAD_DIR/hooks/install.sh" ]]; then
    hooks_install="$MUSE_PAYLOAD_DIR/hooks/install.sh"
  else
    local here
    here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../muse/hooks" 2>/dev/null && pwd)" || here=""
    [[ -n "$here" && -f "$here/install.sh" ]] && hooks_install="$here/install.sh"
  fi
  if [[ -z "$hooks_install" ]]; then
    echo "  WARN: hooks/install.sh not found — skipping toolkit-podman-watch install (repo checkout incomplete?)"
    return 0
  fi
  bash "$hooks_install" podman || die "toolkit-podman-watch install failed"
  ok "toolkit-podman-watch installed"
}

install_podman() {
  step "podman (static Podman $PODMAN_VERSION + keeper)"
  need_cmd curl tar
  mkdir -p "$XDG_BIN_HOME" "$XDG_DATA_HOME"

  local bundle="$HOME/podman-static/podman-linux-amd64"
  local podman_bin="$bundle/usr/local/bin/podman"
  local asset url tmp local_tarball

  # 1. Static Podman binary. Skip the download when the pinned version
  # is already installed and executes.
  if [[ -x "$podman_bin" ]] && "$podman_bin" --version 2>/dev/null | grep -q "$PODMAN_VERSION"; then
    ok "static podman $PODMAN_VERSION already installed: $podman_bin"
  else
    asset="$(podman_asset_name)"
    url="$PODMAN_RELEASE_BASE/v$PODMAN_VERSION/$asset"
    tmp="$XDG_DATA_HOME/_podman.tar.gz"
    # Prefer the eval tarball already on the box (same bundle, verified)
    # when its SHA256 matches the pin — avoids a re-download.
    local_tarball="$HOME/workspace/podman-static-eval/$asset"
    if [[ -f "$local_tarball" ]] \
      && [[ "$(sha256sum "$local_tarball" 2>/dev/null | cut -d' ' -f1)" == "$PODMAN_TARBALL_SHA256" ]]; then
      echo "  Using local eval tarball $local_tarball (SHA256 matches pin)"
      cp -f "$local_tarball" "$tmp"
    else
      echo "  Downloading $asset"
      curl -fsSL "$url" -o "$tmp" || die "podman download failed: $url"
      verify_pinned_asset "$tmp" "$PODMAN_TARBALL_SIZE" "$PODMAN_TARBALL_SHA256" "podman ($asset)"
    fi
    mkdir -p "$HOME/podman-static"
    tar --no-same-owner -xzf "$tmp" -C "$HOME/podman-static" || die "podman archive extract failed"
    rm -f "$tmp"
    [[ -x "$podman_bin" ]] || die "podman archive did not produce $podman_bin"
    ok "static podman installed: $($podman_bin --version 2>/dev/null)"
  fi

  # 1a. PATH the binary: the static bundle lives under $HOME/podman-static,
  #     which is NOT on PATH — without a symlink `podman` is "command not
  #     found" even though the install exited 0 (fresh-VM test, 2026-12-08).
  #     Idempotent (ln -sfn); clean_podman removes it. The keeper and the
  #     watcher hook still address the bundle by its full path, so this
  #     changes only the interactive/CLI surface, not the keeper's.
  ln -sfn "$podman_bin" "$XDG_BIN_HOME/podman"
  ok "podman on PATH: $XDG_BIN_HOME/podman -> $podman_bin"

  # 1a2. PATH pasta + passt the same way: both ship in the bundle's
  # usr/local/bin/ (NOT in helper_binaries_dir, which is
  # usr/local/lib/podman/) and Podman invokes `pasta` for its default
  # rootless network — without a PATH entry the run dies exit 127
  # "command not found" (e2e ibox 2026-12-08). The .avx2 siblings stay
  # in the bundle; pasta/passt run standalone without them.
  for _h in pasta passt; do
    if [[ -x "$bundle/usr/local/bin/$_h" ]]; then
      ln -sfn "$bundle/usr/local/bin/$_h" "$XDG_BIN_HOME/$_h"
    else
      warn "bundle has no $_h — rootless networking may fail"
    fi
  done
  ok "pasta + passt on PATH: $XDG_BIN_HOME/pasta, $XDG_BIN_HOME/passt"

  # 1b. Rootless podman needs newuidmap/newgidmap (the uidmap package)
  # for user namespaces with multiple IDs — without it `podman info`
  # dies 'newuidmap: executable file not found in $PATH'. Debian-only
  # (apt); on muse-hop it is already a system package, on repl there
  # is no apt.
  if ! command -v newuidmap >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
    echo "  installing uidmap (newuidmap/newgidmap for rootless podman)..."
    ${SUDO:-} apt-get install -y -qq uidmap \
      || warn "uidmap install failed — rootless podman will need newuidmap"
  fi

  # 2. containers.conf (conmon + netavark from the bundle).
  podman_write_containers_conf

  # 2a. policy.json (image trust policy — pull dies exit 125 without it).
  podman_write_policy_json

  # 3. crun wrapper (injects --no-new-keyring).
  podman_write_crun_wrapper

  # 4. Keeper + timer (persistent path, re-registered each install).
  podman_install_keeper

  # 5. Watcher hook (distributed with --podman, same as --tailscale).
  podman_install_watcher
}
