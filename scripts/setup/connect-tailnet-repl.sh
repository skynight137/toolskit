# shellcheck shell=bash
# connect entry (sshd key-only) — lets the operator's box reach this one over the tailnet
# instead of a browser canvas. Runtime story: references/connect-bridge.md, proxy/
# port facts: references/exposing-ports.md.
# ─────────────────────────────────────────────────────────────────────────────
# Two container facts drive every path here:
#   * $HOME is WIPED on restart, $REPL_HOME is not. So ~/.ssh itself is made a
#     symlink into $REPL_HOME/.ssh — the operator's own ssh config, keys and
#     known_hosts then survive a reboot, and so do this sshd's host key and
#     authorized_keys (a new host key on every boot is an ssh warning cascade).
#   * an autostart line in a shell rc re-fires every time a terminal opens. The
#     daemon is therefore published as a `.replit` [workflows] entry, which runs
#     once per boot and is start/stop-able from the UI.
# One mode only: connect. This script always ends with sshd + tailscaled running and the
# node connected; there is no prepare-then-exit branch. `setup.sh --tailscale` (binaries
# only, no connect) does not reach this file at all. `--workflow`/`-w` is the workflow
# variant: same
# thing, but the log streams and the process stays in the foreground.
# The tailnet auth key is NEVER baked in: export TS_AUTHKEY for the first
# start, afterwards the stored node identity carries the login on its own.
# ─────────────────────────────────────────────────────────────────────────────

: "${RS_PORT:=6800}"
RS_DIR="${RS_DIR:-${REPL_HOME:-$HOME/workspace}/.ssh}"
# This lane's own directory. Since S5c the lane lives in scripts/setup/
# (as connect-tailnet-repl.sh — scripts/setup/connect-tailnet.sh is the shared ENGINE it calls),
# so the entry setup.sh is exactly one level up from here; __rs_cmd
# resolves it as "$RS_SKILL_ROOT/../setup.sh".
RS_SKILL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]:-}")" 2>/dev/null && pwd)"

__rs_homedir() { getent passwd "$(id -un)" | cut -d: -f6; }

# The command a user pastes/runs. Relative to the workspace whenever the skill lives
# inside it: workflows run with the workspace as cwd, so moving or renaming the skill
# dir cannot leave a dead absolute path behind. Only an outside copy needs the absolute
# one, and then the caller says so.
__rs_cmd() {
  local base="${REPL_HOME:-$HOME/workspace}" cmd
  cmd="$(cd -- "$(dirname -- "$RS_SKILL_ROOT/../setup.sh")" 2>/dev/null && pwd)/setup.sh"
  [[ "$cmd" == "$base"/* ]] && cmd="${cmd#"$base"/}"
  printf '%s\n' "$cmd"
}
__rs_cmd_external() { [[ "$(__rs_cmd)" == /* ]]; }

# sshd/ssh live in different PATH entries per shell; probe absolute candidates.
__rs_find() {
  local n="$1"; shift
  command -v "$n" 2>/dev/null && return 0
  local g p
  for g in "$@"; do for p in $g; do [ -x "$p" ] && { printf '%s\n' "$p"; return 0; }; done; done
  return 1
}

# Banner probe: engine_banner in scripts/setup/connect-tailnet.sh (shared engine, S3a).

# ~/.ssh -> persistent. Runs before anything writes a key, so an existing
# hand-installed ~/.ssh is moved into the persistent dir instead of discarded.
__rs_persist_ssh() {
  local home; home="$(__rs_homedir)"
  local target="${REPL_HOME:-$home/workspace}/.ssh"
  mkdir -p "$target" && chmod 700 "$target"
  if [ -L "$home/.ssh" ]; then
    [ "$(readlink -f "$home/.ssh")" = "$(readlink -f "$target")" ] || warn "~/.ssh menunjuk $(readlink "$home/.ssh"), bukan $target"
    return 0
  fi
  if [ -d "$home/.ssh" ]; then
    cp -a "$home/.ssh/." "$target/" 2>/dev/null || warn "sebagian isi ~/.ssh gagal dipindah"
    rm -rf "$home/.ssh"
  fi
  ln -s "$target" "$home/.ssh" && ok "~/.ssh -> $target (persisten, tak hilang saat restart)"
}

# .replit workflow: REPORT ONLY, never written. A boot start belongs in .replit,
# but the file belongs to the operator: their workflow names, their tasks, their
# ordering. Appending a block steals a name (a second `name = "connect"` collides
# with one they already use) and rewrites a file we do not own.
__rs_workflow() {
  local rp="${REPL_HOME:-$HOME/workspace}/.replit"
  [ -f "$rp" ] || { warn ".replit tidak ada — workflow autostart dilewati"; return 0; }
  local base="${REPL_HOME:-$HOME/workspace}"

  # Already wired? Then only two things matter: does the command it points at still
  # exist, and does it carry --workflow. Path first — a moved skill dir must not be masked
  # by the --workflow check, or a dead absolute path sits there forever.
  if grep -qE 'setup\.sh.*--connect' "$rp"; then
    local wired
    # Only the line that carries --connect: other workflows point at the same script.
    wired="$(grep -oE 'bash +[^"]*setup\.sh' "$rp" | head -1 | sed -E 's/^bash +//')"
    if [[ -n "$wired" && ! -f "$wired" && ! -f "$base/$wired" ]]; then
      warn "entri workflow menunjuk '$wired' yang tak ada (skill dipindah?) — perbarui barisnya"
    else
      local changed=""
      # Pin the node name on the args line (and keep it in step on a rename): the
      # workflow is what reconnects the box, so the name has to travel with it. Only
      # when the operator pinned one — an unpinned box lets the console win.
      if [ -n "${TS_HOSTNAME:-}" ]; then
        local pinned
        pinned="$(grep -oE '^args = "TS_HOSTNAME=[^ ]+' "$rp" | head -1 | sed 's/.*=//')"
        if [ "$pinned" != "$TS_HOSTNAME" ]; then
          if [ -n "$pinned" ]; then
            sed -i -E "s#^args = \"TS_HOSTNAME=$pinned #args = \"TS_HOSTNAME=$TS_HOSTNAME #" "$rp"
            changed="$changed nama-node"
          else
            sed -i -E "s#^args = \"(bash [^\"]*setup\.sh[^\"]*--connect)#args = \"TS_HOSTNAME=$TS_HOSTNAME \1#" "$rp"
            changed="$changed nama-node"
          fi
          grep -qE "^args = \"TS_HOSTNAME=$TS_HOSTNAME " "$rp" \
            && ok "nama node dipin di args workflow: $TS_HOSTNAME" \
            || warn "gagal mem-pin TS_HOSTNAME di $rp"
        fi
      fi
      # --connect implies the start; only --workflow can still be missing (an entry wired before
      # that modifier existed). Verified afterwards — sed on a file we do not own gets
      # no trust from us.
      if ! grep -qE 'setup\.sh.*--connect --workflow' "$rp"; then
        sed -i -E 's#^(args = ".*setup\.sh.*--connect\b[^"]*)"$#\1 --workflow"#' "$rp"
        changed="--workflow"
      fi
      if [ -n "${changed# }" ]; then
        grep -qE 'setup\.sh.*--connect --workflow' "$rp" \
          && { ok "workflow connect di-upgrade ke $changed (entri lama)"; return 0; } \
          || warn "entri workflow connect ada tapi gagal ditambahi $changed — cek $rp baris 'args'"
        return 0
      fi
      grep -qE 'setup\.sh.*--connect --workflow' "$rp" && { ok "workflow connect sudah terdaftar (--workflow)"; return 0; }
      skip "workflow connect sudah ada di $rp — tidak diubah"
      return 0
    fi
  fi

  # One line to hand over, nothing to paste wholesale: the Replit UI adds the
  # task for them, the name and the ordering stay theirs at no cost.
  # Relative to the workspace when the skill lives inside it: workflows run with
  # the workspace as cwd, so the command survives the user moving or renaming the
  # skill dir. Only an out-of-workspace copy needs the absolute path.
  echo
  ok "boot start: di UI Replit, tambahkan task 'shell.exec' ke workflow mana pun, isinya:"
  echo "    bash $(__rs_cmd) --machine repl --tailscale --connect --workflow"
  ok "  nama workflow & urutannya bebas; --connect yang menyalakan daemon, --workflow menahan task tetap hidup selama daemon jalan (terminal workflow hanya berisi summary; log penuh di file) supaya job tidak di-reap"
  # `cmd && cmd` as the last statement returns 1 under errexit; use an if.
  if __rs_cmd_external; then ok "  path absolut: skill ada di luar workspace, pindahkan ke dalamnya agar tak basi"; fi
}

install_connect() {
  local user; user="$(id -un)"
  [ "$(id -u)" = 0 ] && { warn "jalankan sebagai user biasa, bukan root"; return 1; }

  local sshd; sshd="$(__rs_find sshd '/nix/store/*replit-runtime-path*/bin/sshd' '/nix/store/*openssh*/bin/sshd' /run/current-system/sw/bin/sshd /usr/sbin/sshd || true)"
  [ -n "$sshd" ] || { warn "sshd tidak tersedia di box ini"; return 1; }

  __rs_persist_ssh
  [ -n "$RS_SKILL_ROOT" ] || { warn "tak bisa menentukan root skill"; return 1; }
  engine_connect_tree "$RS_DIR"

  # Default trust is the operator's main Muse VM (muse-hop): any OpenSSH
  # node authorizes its key, so muse-hop reaches the node directly.
  # Override with RS_AUTHORIZED_KEYS (one pubkey per line) in the .env;
  # a key already present is not duplicated.
  engine_seed_key "$RS_DIR" "${RS_AUTHORIZED_KEYS:-ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtOrYNU7XhUsf+6dygX5j9xdDlT7hId3NO7gwi8GhBq muse-hop}"

  # detached loopback hop for the operator's own box lives in ~/.ssh/authorized_keys
  # too, because the platform's port-22 proxy honours only that file.
  # RS_DIR IS ~/.ssh now (flat layout), so the seed above already lands
  # there; the copy below only runs when an operator overrode RS_DIR.
  local home; home="$(__rs_homedir)"
  mkdir -p "$home/.ssh"
  touch "$home/.ssh/authorized_keys" && chmod 600 "$home/.ssh/authorized_keys"
  if [[ "$RS_DIR" != "$home/.ssh" ]]; then
    grep -qF "muse-hop" "$home/.ssh/authorized_keys" || tail -n 1 "$RS_DIR/authorized_keys" >>"$home/.ssh/authorized_keys"
  fi

  engine_sshd_render "$RS_DIR" "$RS_PORT" "$user"
  engine_sshd_validate "$sshd" "$RS_DIR" || return 1

  # File environment untuk PermitUserEnvironment di atas: statis,
  # dirender dari nilai yang sama dengan yang dipakai stack ini.
  # ~/.ssh adalah symlink ke $REPL_HOME/.ssh, jadi file ini persisten.
  local env_base="${REPL_HOME:-$home/workspace}"
  mkdir -p "$home/.ssh"
  cat >"$home/.ssh/environment" <<ENVEOF
REPL_HOME=$env_base
XDG_DATA_HOME=${XDG_DATA_HOME:-$env_base/.local/share}
XDG_CONFIG_HOME=${XDG_CONFIG_HOME:-$env_base/.config}
XDG_CACHE_HOME=${XDG_CACHE_HOME:-$env_base/.cache}
XDG_BIN_HOME=${XDG_BIN_HOME:-$env_base/.local/bin}
PATH=${XDG_BIN_HOME:-$env_base/.local/bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
REPLIT_BASHRC=${REPLIT_BASHRC_FILE:-${XDG_CONFIG_HOME:-$env_base/.config}/replit_bashrc}
ENVEOF
  chmod 600 "$home/.ssh/environment" 2>/dev/null || true
  # REPLIT_BASHRC di atas hanya mirror dari pin [userenv.shared]: file
  # shim + pin itu milik write_replit_bashrc (rc.sh), connect tidak membuat
  # atau menulis ulangnya — sesi ssh cuma diberi pointer yang sama.
  # Landing: sesi interaktif mulai di workspace. cwd urusan shell
  # (sshd tidak bisa mengaturnya); var di atas tidak bergantung rc.
  # ~/.bashrc di platform ini symlink ke /nix/store (milik platform,
  # read-only) — jangan disentuh. Channel-nya ~/.bash_profile, yang
  # dibaca login shell: masuk lewat shim yang sama dengan workflow
  # (ia membersihkan REPLIT_MODE sebelum .bashrc platform jalan),
  # fallback ke .bashrc platform, lalu landing.
  if [ ! -L "$home/.bash_profile" ] && ! grep -q "repl landing" "$home/.bash_profile" 2>/dev/null; then
    cat >>"$home/.bash_profile" <<'RCEOF'

# >>> repl landing >>>
if [ -r "${REPLIT_BASHRC:-}" ]; then . "$REPLIT_BASHRC"; elif [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
case $- in *i*) [[ "$PWD" == "$HOME" ]] && cd "${REPL_HOME:-$HOME/workspace}" ;; esac
# <<< repl landing <<<
RCEOF
  fi

  # tailnet binaries: needed to prepare the identity dirs even without connecting to the tailnet
  local bin="$XDG_BIN_HOME" td="$XDG_BIN_HOME/tailscaled" tsc="$XDG_BIN_HOME/tailscale"
  if [ ! -x "$td" ] || [ ! -x "$tsc" ]; then
    warn "tailscale belum terpasang — dipasang sekarang (butuh --tailscale sekali saja)"
    install_tailscale || { warn "tailscale gagal dipasang"; return 1; }
  fi
  # Paths come from the environment (registered by install_tailscale and --fix),
  # never re-spelled here: one definition, no drift, and no absolute copy in a script.
  local state="$TS_STATE_DIR" sock="$TS_SOCKET"
  mkdir -p "$state"
  record_tool_path_dirs "$bin"
  wire_tool tailscale -- "$bin"

  # ── start ───────────────────────────────────────────────────────────────────
  engine_sshd_start "$sshd" "$RS_DIR" "$RS_PORT" || return 1

  __rs_workflow

  engine_tailscaled_start "$td" "$tsc" "$state" "$sock" "$TS_LOG" "$TS_DATA_DIR" || return 1
  engine_tailnet_connect "$tsc" "$sock"

  # Node stats beacon (design: heavenly-host designs/beacon-cc.md): a
  # detached loop pushing a small self-report to the CC on muse-hop
  # every 300s. Best-effort only — the loop dedups itself by pidfile,
  # and a beacon problem must never fail the connect.
  local beacon_loop="$RS_SKILL_ROOT/../replit/beacon-loop.sh"
  if [ -f "$beacon_loop" ]; then
    ( setsid nohup bash "$beacon_loop" >/dev/null 2>&1 </dev/null & ) || true
    ok "beacon: loop stats node dimulai (atau sudah jalan)"
  fi

  # Beacon watchdog (supervisor for the beacon loop): the loop dies
  # silently on a hard kill (stale pidfile, no error line) and can stall
  # inside a hung post while staying alive — the watchdog restarts it
  # when it is dead or when it stops posting. Same best-effort contract
  # as the beacon: dedup by pidfile, never fails the connect.
  local beacon_watchdog="$RS_SKILL_ROOT/../replit/beacon-watchdog.sh"
  if [ -f "$beacon_watchdog" ]; then
    ( setsid nohup bash "$beacon_watchdog" >/dev/null 2>&1 </dev/null & ) || true
    ok "beacon: watchdog loop dimulai (atau sudah jalan)"
  fi

  # Exec runner (fetch-at-destination exec): a poll loop that watches
  # the payload-store queue manifest for this node, fetches new
  # payloads (sha-verified), executes them, and POSTs the result back.
  # Execution never transits agent tools. Same best-effort contract
  # as the beacon: dedup by pidfile, never fails the connect.
  local exec_runner="$RS_SKILL_ROOT/../replit/exec-runner.sh"
  if [ -f "$exec_runner" ]; then
    ( setsid nohup bash "$exec_runner" >/dev/null 2>&1 </dev/null & ) || true
    ok "exec: runner loop dimulai (atau sudah jalan)"
  fi

  # MCP server (remote execution over the tailnet): a supervisor loop
  # keeping the per-node MCP server alive. The server has no keeper of
  # its own — a workspace sleep or kill leaves it down until someone
  # restarts it by hand — so the watchdog restarts it when its process
  # is dead or its /health stops answering. Same best-effort contract
  # as the beacon: dedup by pidfile, never fails the connect.
  local mcp_watchdog="$RS_SKILL_ROOT/../replit/mcp-watchdog.sh"
  if [ -f "$mcp_watchdog" ]; then
    ( setsid nohup bash "$mcp_watchdog" >/dev/null 2>&1 </dev/null & ) || true
    ok "mcp: watchdog loop dimulai (atau sudah jalan)"
  fi

  # Camofox crash-report shim (design: heavenly-host
  # docs/camofox-collector-investigation.md): a supervisor loop keeping
  # the loopback receiver alive. The camofox server POSTs its
  # crash/hang/stuck-loop reports to the shim, which forwards them to
  # the CC on muse-hop over `tailscale nc`. Same best-effort contract
  # as the beacon: dedup by pidfile, never fails the connect.
  local shim_loop="$RS_SKILL_ROOT/../replit/crash-shim-loop.sh"
  if [ -f "$shim_loop" ]; then
    ( setsid nohup bash "$shim_loop" >/dev/null 2>&1 </dev/null & ) || true
    ok "crash-shim: supervisor loop dimulai (atau sudah jalan)"
  fi


  # Workflow mode: a task whose command exits counts as DONE and the job is
  # reaped, so the daemons die with it — the task must stay in the foreground
  # for as long as the workflow should run. It used to `exec tail -F` the
  # daemon log for that, but streaming a daemon log into the workflow
  # terminal grows the console without bound and hangs the Replit UI
  # (operator rule, 2026-11-05). The daemon already writes its full log to
  # $TS_LOG; the console gets a short summary
  # only, and the task holds itself open by watching the daemon's socket —
  # when the daemon dies the socket vanishes and the workflow ends, which
  # is the truthful lifetime for both.
  if $WF; then
    echo
    ok "mode workflow: tailscaled jalan (socket $sock)"
    ok "  log penuh: $TS_LOG"
    ok "  terminal workflow sengaja sepi (summary saja) agar UI tidak hang; task menahan diri selama daemon hidup"
    while [ -S "$sock" ]; do sleep 30; done
    warn "tailscaled berhenti (socket $sock hilang) — workflow selesai"
  fi
}
