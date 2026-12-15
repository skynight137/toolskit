# shellcheck shell=bash
# tailscale-relogin.sh — shared Tailscale relogin timer installer (muse + ibox).
# Sourced, never executed. The tailscaled unit restarts a crashed daemon
# but cannot re-login a Logged-out node; this timer does that (every
# 2 min, like the ibox original installed 2026-12-07). User decision
# 2026-12-08: the timer lives in the toolskit (not a manual install),
# so it is usable for both muse and ibox targets, ready to use.
#
# install_tailscale_relogin <bin-dir> <config-dir> <service-user>
#   <tailscale-bin> <socket> <hostname> <operator> <accept-routes> <ssh>
#   <scope>
#   scope: "system" (default, ibox) = /etc units via SUDO;
#   "user" (muse, muse-kon style) = user units under
#   $config_dir/systemd/user, restored by user@0 + the keeper.
#   bin-dir: where tailscale-relogin.sh is written (target $HOME/.local/bin)
#   config-dir: where tailscale-relogin/env lives (target $HOME/.config)
#   service-user: the user the oneshot service runs as ("root" = no User= line)
#   tailscale-bin: tailscale binary path (muse: $BINDIR/tailscale; ibox: tailscale)
#   socket: --socket value ("" = default socket, ibox system daemon)
#   hostname: --hostname value ("" = omit, keeps the stored hostname)
#   operator: --operator value ("" = omit; ibox passes $SERVICE_USER)
#   accept-routes: "false" = --accept-routes=false ("" = omit; ibox omits it)
#   ssh: "true" = `tailscale set --ssh` after a successful up
# Requires TS_AUTHKEY in the environment; returns 1 (without printing
# the key) when it is empty. The timer is enabled + started; the
# service is disabled by design (timer-triggered only).
install_tailscale_relogin() {
  local bin_dir="$1" config_dir="$2" svc_user="$3" ts_bin="$4" sock="$5"
  local hostname="$6" operator="$7" accept_routes="$8" ssh="$9"
  local scope="${10:-system}"
  [[ -n "${TS_AUTHKEY:-}" ]] || { warn "tailscale-relogin: TS_AUTHKEY empty — timer not installed (Logged-out will need a manual --connect)"; return 1; }

  local script_path="$bin_dir/tailscale-relogin.sh"
  local env_dir="$config_dir/tailscale-relogin"
  local env_file="$env_dir/env"
  mkdir -p "$bin_dir" "$env_dir"
  chmod 700 "$env_dir"

  cat >"$script_path" <<'SCRIPT_EOF'
#!/usr/bin/env bash
# tailscale-relogin — re-login the node when it is Logged out.
# Timer-triggered (every 2 min); the service is disabled by design.
# Env comes from the service's EnvironmentFile (600): TS_AUTHKEY is
# required; TS_BIN, TS_SOCKET, TS_HOSTNAME, TS_OPERATOR,
# TS_ACCEPT_ROUTES and TS_SSH are optional (only set ones are used).
# If the daemon is down, exit 0 quietly — the tailscaled unit
# restarts it, and the next tick re-checks once it is up.
set -u
TS_BIN="${TS_BIN:-tailscale}"
args=()
[[ -n "${TS_SOCKET:-}" ]] && args+=(--socket="$TS_SOCKET")
status="$("$TS_BIN" "${args[@]}" status 2>&1 | head -1 || true)"
# Act on Logged out AND on a persisted Not connected / NeedsLogin
# backend (observed 2026-12-14: daemon up, "Not connected" >90s,
# old check no-opped). Transient Starting/NoState still no-op.
json="$("$TS_BIN" "${args[@]}" status --json 2>/dev/null || true)"
backend="$(printf '%s' "$json" | sed -n 's/.*"BackendState": *"\([^"]*\)".*/\1/p' | head -1)"
# 2026-12-14 13:41 redeploy: BackendState=Running, Self Online=false,
# 0 peers, machineAuthorized=false + AuthURL issued — script no-opped.
# A non-empty AuthURL is definitive: node needs (re)authentication.
authurl="$(printf '%s' "$json" | sed -n 's/.*"AuthURL": *"\([^"]*\)".*/\1/p' | head -1)"
case "$status|$backend" in
  "Logged out."*|*"|NeedsLogin"|"Not connected."*|*"|Stopped") ;;
  *) [[ -n "$authurl" ]] || exit 0 ;;
esac
[[ -n "${TS_AUTHKEY:-}" ]] || { echo "tailscale-relogin: $status ($backend) but no TS_AUTHKEY in the env file" >&2; exit 1; }
up_args=(up --authkey="$TS_AUTHKEY")
[[ -n "${TS_HOSTNAME:-}" ]] && up_args+=(--hostname="$TS_HOSTNAME")
[[ -n "${TS_OPERATOR:-}" ]] && up_args+=(--operator="$TS_OPERATOR")
[[ "${TS_ACCEPT_ROUTES:-}" == "false" ]] && up_args+=(--accept-routes=false)
# --ssh must go into `up` itself: a bare up with RunSSH=true is
# rejected / drops SSH (observed 2026-12-13).
[[ "${TS_SSH:-false}" == "true" ]] && up_args+=(--ssh)
set -o pipefail
"$TS_BIN" "${args[@]}" "${up_args[@]}" 2>&1 | sed -E 's/(tskey-)[A-Za-z0-9_-]+/\1***/g'
rc=$?
# Propagate failures: the old script always exited 0, hiding them.
[[ $rc -eq 0 ]] || { echo "tailscale-relogin: tailscale up failed (rc=$rc)" >&2; exit "$rc"; }
if [[ "${TS_SSH:-false}" == "true" ]]; then
  "$TS_BIN" "${args[@]}" set --ssh 2>&1 | tail -2
  rc=$?
  [[ $rc -eq 0 ]] || { echo "tailscale-relogin: tailscale set --ssh failed (rc=$rc)" >&2; exit "$rc"; }
fi
exit 0
SCRIPT_EOF
  chmod 755 "$script_path"

  {
    printf 'TS_AUTHKEY=%s\n' "$TS_AUTHKEY"
    printf 'TS_BIN=%s\n' "$ts_bin"
    [[ -n "$sock" ]] && printf 'TS_SOCKET=%s\n' "$sock"
    [[ -n "$hostname" ]] && printf 'TS_HOSTNAME=%s\n' "$hostname"
    [[ -n "$operator" ]] && printf 'TS_OPERATOR=%s\n' "$operator"
    [[ "$accept_routes" == "false" ]] && printf 'TS_ACCEPT_ROUTES=false\n'
    [[ "$ssh" == "true" ]] && printf 'TS_SSH=true\n'
  } >"$env_file"
  chmod 600 "$env_file"

  local user_line=""
  [[ "$svc_user" != "root" && -n "$svc_user" ]] && user_line="User=$svc_user"
  # Scope "user" (muse, 2026-12-08, muse-kon style): user units under
  # $config_dir/systemd/user/ — persistent, survive redeploy, restored
  # by user@0 + the keeper. No User= line (a user unit runs as the
  # manager's user = root), no SUDO. Scope "system" (default, ibox)
  # keeps the /etc units via SUDO.
  if [[ "$scope" == "user" ]]; then
    local unit_dir="$config_dir/systemd/user"
    mkdir -p "$unit_dir" "$unit_dir/default.target.wants" "$unit_dir/timers.target.wants"
    cat > "$unit_dir/tailscale-relogin.service" <<EOF
[Unit]
Description=Tailscale relogin (re-login when Logged out)
After=tailscaled.service
Wants=tailscaled.service

[Service]
Type=oneshot
EnvironmentFile=$env_file
ExecStart=$script_path

[Install]
WantedBy=default.target
EOF
    cat > "$unit_dir/tailscale-relogin.timer" <<EOF
[Unit]
Description=Check Tailscale login every 2 minutes

[Timer]
# OnBootSec arms the timer after a boot/redeploy. OnUnitActiveSec alone
# has NO anchor until the service has run once, so a freshly installed
# timer with only OnUnitActiveSec never fires (NEXT "-", zero runs —
# caught by governance-sync 2026-12-08 after the 15:18 redeploy).
OnBootSec=2min
OnUnitActiveSec=2min
Persistent=true
Unit=tailscale-relogin.service

[Install]
WantedBy=timers.target
EOF
    ln -sfn "$unit_dir/tailscale-relogin.service" "$unit_dir/default.target.wants/tailscale-relogin.service"
    ln -sfn "$unit_dir/tailscale-relogin.timer" "$unit_dir/timers.target.wants/tailscale-relogin.timer"
    export XDG_RUNTIME_DIR=/run/user/0
    systemctl start user@0.service 2>/dev/null || true
    for _ in 1 2 3 4 5; do [ -S /run/user/0/bus ] && break; sleep 1; done
    if [ -S /run/user/0/bus ]; then
      systemctl --user daemon-reload 2>/dev/null || true
      systemctl --user enable --now tailscale-relogin.timer >/dev/null 2>&1 \
        || { warn "tailscale-relogin.timer could not be enabled"; return 1; }
      # Run the check once now: it proves the script works AND sets the
      # OnUnitActiveSec anchor (a timer that never ran has no anchor).
      systemctl --user start tailscale-relogin.service >/dev/null 2>&1 \
        || warn "tailscale-relogin first check failed — timer is armed but the check needs a look"
    else
      warn "user@0 bus not up — relogin timer is enabled, the keeper will start it"
    fi
    ok "tailscale-relogin timer enabled (2 min checks; service timer-triggered only)"
    return 0
  fi
  # The unit files live in /etc and systemctl needs privilege — on muse
  # the installer runs as root so ${SUDO:-} is empty, on ibox it runs
  # as `user` and SUDO is `sudo -n` (profile-ibox.sh:297). Writing them
  # bare fails Permission denied on ibox (rerun 2026-12-08) — route
  # both the writes (via tee) and the systemctl calls through SUDO.
  # The script + env file above stay unprivileged (they live in $HOME).
  cat <<EOF | ${SUDO:-} tee /etc/systemd/system/tailscale-relogin.service >/dev/null
[Unit]
Description=Tailscale relogin (re-login when Logged out)
After=tailscaled.service
Wants=tailscaled.service

[Service]
Type=oneshot
$user_line
EnvironmentFile=$env_file
ExecStart=$script_path

[Install]
WantedBy=multi-user.target
EOF
  cat <<EOF | ${SUDO:-} tee /etc/systemd/system/tailscale-relogin.timer >/dev/null
[Unit]
Description=Check Tailscale login every 2 minutes

[Timer]
# OnBootSec arms the timer after a boot/redeploy. OnUnitActiveSec alone
# has NO anchor until the service has run once, so a freshly installed
# timer with only OnUnitActiveSec never fires (NEXT "-", zero runs —
# caught by governance-sync 2026-12-08 after the 15:18 redeploy).
OnBootSec=2min
OnUnitActiveSec=2min
Persistent=true
Unit=tailscale-relogin.service

[Install]
WantedBy=timers.target
EOF
  ${SUDO:-} systemctl daemon-reload
  ${SUDO:-} systemctl enable --now tailscale-relogin.timer >/dev/null 2>&1 \
    || { warn "tailscale-relogin.timer could not be enabled"; return 1; }
  # Run the check once now: it proves the script works AND sets the
  # OnUnitActiveSec anchor (a timer that never ran has no anchor).
  ${SUDO:-} systemctl start tailscale-relogin.service >/dev/null 2>&1 \
    || warn "tailscale-relogin first check failed — timer is armed but the check needs a look"
  ok "tailscale-relogin timer enabled (2 min checks; service timer-triggered only)"
}
