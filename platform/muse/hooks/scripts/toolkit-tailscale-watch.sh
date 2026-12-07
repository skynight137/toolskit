#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

# Watchdog for the muse connect stack: inline health probes, stay silent
# while healthy, wake an agent (which runs the --connect restore) when any
# probe FAILs. Wake at most once per cooldown while continuously down; the
# timestamp is cleared as soon as a healthy poll is seen again.
#
# Probes are INLINED here (same 6 as the old stack-health.sh) — the hook
# must not depend on ~/workspace/tests/stack-health.sh, which lives only
# on muse-hop and is missing on any other muse VM the toolskit is
# installed on. Socket/binary resolve from the toolskit env (TS_SOCKET)
# with the bare-path default, so this file is self-contained.

STATE_DIR="$HOME/hooks/state"
STATE="$STATE_DIR/$(basename "$0" .sh).last-wake"
COOLDOWN=900

probes() {
  # Health probes for the muse connect stack. Prints PASS/FAIL per
  # component; exit 0 only if all pass. Read-only: starts nothing.
  local TS_BIN="${TS_BIN:-$HOME/.local/bin/tailscale}"
  local TS_SOCK="${TS_SOCKET:-$HOME/.local/state/tailscale/tailscaled.sock}"
  local TS="$TS_BIN --socket=$TS_SOCK"
  local fail=0
  chk() { if [ "$2" -eq 0 ]; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

  id runner >/dev/null 2>&1; chk "runner user exists" $?
  # SSH lane is Tailscale SSH (2026-12-03): the node serves SSH on tailnet :22
  # when RunSSH is set; OpenSSH :6800 is NOT the lane on muse VMs.
  $TS debug prefs 2>/dev/null | grep -q '"RunSSH": true'; chk "Tailscale SSH enabled (RunSSH)" $?
  local ip4
  ip4=$($TS ip -4 2>/dev/null) && [ -n "$ip4" ]; chk "tailscale node up ($ip4)" $?
  pgrep -f 'profile-muse.sh.*--loo[p]' >/dev/null; chk "reverse loop running" $?
  local ids has6 has17 i
  ids=$($TS debug netmap 2>/dev/null | python3 -c "import json,sys; print(' '.join(sorted((str(int(k)) for k in json.load(sys.stdin)['DERPMap']['Regions']), key=int)))" 2>/dev/null)
  has6=0; has17=0; for i in $ids; do [ "$i" = 6 ] && has6=1; [ "$i" = 17 ] && has17=1; done; [ "$has6" = 1 ] && [ "$has17" = 1 ]; chk "netmap DERP regions include {6 bom, 17 lax} (got: ${ids:-unknown})" $?
  # SOCKS 1055 data plane: the daemon can be up while dial/egress is wedged
  # (3 wedges on 2026-11-19; stack-health 5/5 stayed PASS through all of them).
  # One retry so a single egress hiccup does not trip the auto-heal.
  # Probe target is example.org, NOT example.com: 2026-12-02 example.com
  # returns 403 via SOCKS *and* via direct egress (bypasses the whole stack),
  # so it is blocked upstream, not a stack failure. example.org = 200 both ways.
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 --socks5-hostname 127.0.0.1:1055 https://example.org 2>/dev/null || echo 000)
  [ "$code" != 200 ] && { sleep 2; code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 --socks5-hostname 127.0.0.1:1055 https://example.org 2>/dev/null || echo 000); }
  [ "$code" = 200 ]; chk "SOCKS 1055 data plane (https://example.org via 1055 = $code)" $?

  return $fail
}

out="$(probes 2>&1 || true)"

if [ -z "$out" ]; then
  log "inconclusive" '{"reason":"health probes produced no output"}'
  silent "inconclusive" '{}'
elif ! printf '%s\n' "$out" | grep -q '^FAIL'; then
  if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
    mkdir -p "$STATE_DIR"
    rm -f "$STATE"
  fi
  silent "stack healthy" '{}'
else
  fails="$(printf '%s\n' "$out" | grep '^FAIL' || true)"
  now="$(date +%s)"
  last=0
  if [ -f "$STATE" ]; then
    last="$(cat "$STATE" 2>/dev/null || echo 0)"
    case "$last" in ''|*[!0-9]*) last=0 ;; esac
  fi
  if [ $((now - last)) -lt $COOLDOWN ]; then
    silent "stack still down; wake already sent within cooldown" '{}'
  else
    if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
      mkdir -p "$STATE_DIR"
      printf '%s' "$now" > "$STATE"
    fi
    payload="$(jq -n --arg failures "$fails" '{failures: $failures}')"
    wake "stack_down" "$payload"
  fi
fi
