# shellcheck shell=bash
# agent-link — bespoke agent-to-agent prompt server (POST /prompt + SSE).
#
# Why not ACP: ACP's standard transport is stdio (client spawns the agent
# as a subprocess); network transports are draft, unauthenticated, and
# assume a continuously running agent process with its own LLM loop,
# which a Muse VM does not have. Both ends are the operator's own
# agents and the payload is a question and an answer, so this is a
# ~100-line-class bespoke HTTP mailbox instead. Full rationale:
# tools/agent-link/README.md.
#
# Layout installed by install_agent_link (muse profile):
#   $XDG_BIN_HOME/agent-link            server + client (single stdlib file)
#   ~/.config/secrets/agent-link.env    AGENT_LINK_TOKEN (600, generated once)
#   ~/.config/agent-link/peers.json     peer url+token map (600, operator-edited)
#   ~/.config/systemd/user/agent-link.service   loopback :8330, keeper-restored
#   ~/hooks/{scripts,definitions}/agent-link-watch.*   wake hook
#   ~/.local/state/agent-link/          jobs spool + per-job files
#
# Binding is loopback: tailscaled on a Muse VM is userspace, so inbound
# tailnet connections forward to 127.0.0.1 — peers use the tailnet IP,
# nothing else can reach the port. Bearer token per VM; a peer's token
# goes into peers.json on the calling side (operator copies it).
#
# Idempotent: re-running refreshes binary/unit/hook and restarts the
# service; token and peers.json are never overwritten.

install_agent_link() {
  local src_dir bin_dir secrets_dir config_dir unit_dir
  src_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/agent-link"
  bin_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
  secrets_dir="$HOME/.config/secrets"
  config_dir="$HOME/.config/agent-link"
  unit_dir="$HOME/.config/systemd/user"
  need_cmd python3
  need_cmd jq

  step "agent-link: installing binary + unit + wake hook"
  mkdir -p "$bin_dir" "$secrets_dir" "$config_dir" "$unit_dir" \
    "$HOME/hooks/scripts" "$HOME/hooks/definitions" "$HOME/hooks/state" \
    "${XDG_STATE_HOME:-$HOME/.local/state}/agent-link"
  install -m 0755 "$src_dir/agent-link.py" "$bin_dir/agent-link"
  install -m 0755 "$src_dir/agent-link-watch.sh" "$HOME/hooks/scripts/agent-link-watch.sh"
  # Hook definition: the runner requires created_at_ms/updated_at_ms and
  # rejects the file without them (verified 2026-12-12 — the hook then
  # never polls). Stamp both, preserving an existing created_at_ms.
  python3 - "$src_dir/agent-link-watch.json" "$HOME/hooks/definitions/agent-link-watch.json" <<'PYEOF'
import json, sys, time
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
definition = json.loads(src.read_text())
now_ms = int(time.time() * 1000)
created = now_ms
if dst.exists():
    try:
        created = json.loads(dst.read_text()).get("created_at_ms", now_ms)
    except (OSError, json.JSONDecodeError):
        pass
definition["created_at_ms"] = created
definition["updated_at_ms"] = now_ms
dst.write_text(json.dumps(definition, indent=2) + "\n")
PYEOF

  if [[ ! -f "$secrets_dir/agent-link.env" ]]; then
    ( umask 077
      printf 'AGENT_LINK_TOKEN=%s\n' "$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')" \
        > "$secrets_dir/agent-link.env" )
    ok "agent-link: generated bearer token in $secrets_dir/agent-link.env (600)"
  else
    skip "agent-link: token file exists, kept"
  fi
  chmod 600 "$secrets_dir/agent-link.env"

  if [[ ! -f "$config_dir/peers.json" ]]; then
    ( umask 077; printf '{}\n' > "$config_dir/peers.json" )
    ok "agent-link: empty $config_dir/peers.json — add peers as {\"name\": {\"url\": \"http://<tailnet-ip>:8330\", \"token\": \"<peer token>\"}}"
  fi
  chmod 600 "$config_dir/peers.json"
  printf '%s\n' "${AGENT_LINK_NAME:-$(hostname)}" > "$config_dir/name"

  cat > "$unit_dir/agent-link.service" <<UNIT
[Unit]
Description=agent-link — bespoke agent-to-agent prompt server (POST /prompt + SSE)
After=network.target

[Service]
Type=simple
Environment=HOME=$HOME
Environment=AGENT_LINK_NAME=${AGENT_LINK_NAME:-$(hostname)}
Environment=XDG_STATE_HOME=${XDG_STATE_HOME:-$HOME/.local/state}
EnvironmentFile=$secrets_dir/agent-link.env
ExecStart=/usr/bin/env python3 $bin_dir/agent-link serve
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT

  # Enable for the keeper (default.target.wants) and start now. The user
  # manager may lag right after a redeploy; enable is the durable part.
  mkdir -p "$unit_dir/default.target.wants"
  ln -sf ../agent-link.service "$unit_dir/default.target.wants/agent-link.service"
  if XDG_RUNTIME_DIR="/run/user/$(id -u)" systemctl --user daemon-reload 2>/dev/null; then
    XDG_RUNTIME_DIR="/run/user/$(id -u)" systemctl --user restart agent-link.service \
      || warn "agent-link: unit enabled but restart failed; keeper will start it"
  else
    warn "agent-link: user manager not reachable; unit enabled for keeper restore"
  fi

  # Health probe (loopback, no auth on /health).
  local i
  for i in 1 2 3 4 5; do
    if python3 -c 'import urllib.request,sys; sys.exit(0 if urllib.request.urlopen("http://127.0.0.1:8330/health", timeout=2).status == 200 else 1)' 2>/dev/null; then
      ok "agent-link: healthy on 127.0.0.1:8330 — peers ask via http://<tailnet-ip>:8330"
      return 0
    fi
    sleep 1
  done
  warn "agent-link: installed but /health not answering yet; check: systemctl --user status agent-link"
}
