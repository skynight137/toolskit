#!/usr/bin/env bash
# agent-link-watch.sh — wake main agent when new agent-link jobs hit the spool.
#
# Spool: ~/.local/state/agent-link/jobs.jsonl (one line per POST /prompt).
# State: processed_lines watermark, advanced ONLY by the main agent after
# handling a batch. This script never reads prompt contents — trigger
# only. Cooldown suppresses duplicate wakes for the same range; if the
# main agent never advances the watermark, it re-wakes after the cooldown.
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

SPOOL="${AGENT_LINK_STATE:-$HOME/.local/state/agent-link}/jobs.jsonl"
STATE="$HOME/hooks/state/agent-link-watch.json"
COOLDOWN_SECS=600
mkdir -p "$(dirname "$STATE")"

lines=0
if [[ -f "$SPOOL" ]]; then
  lines=$(wc -l < "$SPOOL")
fi

processed=0
last_wake_lines=0
last_wake_ts=0
if [[ -f "$STATE" ]]; then
  processed=$(jq -r '.processed_lines // 0' "$STATE")
  last_wake_lines=$(jq -r '.last_wake_lines // 0' "$STATE")
  last_wake_ts=$(jq -r '.last_wake_ts // 0' "$STATE")
fi

# Spool rotated/truncated below watermark: reset to current end, stay silent.
if (( lines < processed )); then
  if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    jq -n --argjson p "$lines" \
      '{processed_lines:$p, last_wake_lines:0, last_wake_ts:0}' > "$STATE"
  fi
  silent "spool truncated, watermark reset" "{\"lines\":$lines}"
  exit 0
fi

if (( lines <= processed )); then
  silent "no new jobs" "{\"lines\":$lines,\"processed\":$processed}"
  exit 0
fi

now=$(date +%s)
if (( lines == last_wake_lines && now - last_wake_ts < COOLDOWN_SECS )); then
  silent "cooldown, already woke for this range" \
    "{\"lines\":$lines,\"processed\":$processed}"
  exit 0
fi

from=$((processed + 1))
if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
  jq -n --argjson p "$processed" --argjson l "$lines" --argjson t "$now" \
    '{processed_lines:$p, last_wake_lines:$l, last_wake_ts:$t}' > "$STATE"
fi
wake "new agent-link jobs in spool" \
  "{\"from_line\":$from,\"to_line\":$lines,\"new_count\":$((lines - processed))}"
