#!/usr/bin/env bash
# Per service: last-deployed source SHA vs current source SHA -> up-to-date /
# NEEDS DEPLOY / never deployed, plus a dirty flag for uncommitted source.
# Reads the service list from infra/services.json (via services.sh) and both
# legacy {sha, at} and current (full sourceCommit/deployedHead/providerId) state entries.
# Usage: deploy-status.sh [--full]
set -euo pipefail
full=0
case "${1:-}" in
  --full) full=1 ;;
  "") ;;
  *) echo "usage: deploy-status.sh [--full]" >&2; exit 2 ;;
esac
script_dir="$(cd "$(dirname "$0")" && pwd)"
root="${DEPLOY_ROOT:-$(cd "$script_dir/.." && pwd)}"
export MEOWERSE_ROOT="$root"
# shellcheck source=infra/services.sh
# shellcheck disable=SC1091
. "$script_dir/services.sh"
state="${DEPLOY_STATE_FILE:-$root/infra/deploy-state.json}"

display() {
  local sha="$1"
  if [ "$full" = 1 ] || [ "${#sha}" -le 12 ]; then printf '%s' "$sha"; else printf '%s' "${sha:0:12}"; fi
}

field() {
  python3 - "$state" "$1" "$2" <<'PY'
import json, sys
state, svc, key = sys.argv[1:4]
try:
    data = json.load(open(state))
except Exception:
    data = {}
entry = data.get(svc, {})
value = entry.get(key, "") if isinstance(entry, dict) else ""
print(value if isinstance(value, str) else "")
PY
}

has_field() {
  python3 - "$state" "$1" "$2" <<'PY'
import json, sys
state, svc, key = sys.argv[1:4]
try:
    data = json.load(open(state))
except Exception:
    data = {}
entry = data.get(svc, {})
print("yes" if isinstance(entry, dict) and key in entry else "no")
PY
}

if [ "$full" = 1 ]; then dep_w=42; src_w=42; else dep_w=22; src_w=22; fi
print_row() {
  local svc="$1" dep_display="$2" src_display="$3" dirty="$4" provider="$5" status="$6"
  printf '%-11s %-*s %-*s %-6s %-28s %s\n' "$svc" "$dep_w" "$dep_display" "$src_w" "$src_display" "$dirty" "$provider" "$status"
}

printf '%-11s %-*s %-*s %-6s %-28s %s\n' SERVICE "$dep_w" DEPLOYED "$src_w" SOURCE DIRTY PROVIDER STATUS

for svc in $(services_list); do
  src_full="$(service_source_commit "$root" "$svc")"
  dirty="$(service_dirty "$root" "$svc")"
  legacy=0
  if [ "$(has_field "$svc" sourceCommit)" = yes ]; then
    dep_raw="$(field "$svc" sourceCommit)"
  else
    dep_raw="$(field "$svc" sha)"
    legacy=1
  fi
  if [ -z "$dep_raw" ]; then
    print_row "$svc" "none" "$(display "$src_full")" "$dirty" "-" "never deployed"
    continue
  fi
  # Legacy records only stored a short SHA; expand it when it resolves in this repo.
  dep_full="$dep_raw"
  if [ "${#dep_raw}" -lt 40 ]; then
    expanded="$(git -C "$root" rev-parse --verify "${dep_raw}^{commit}" 2>/dev/null || true)"
    [ -n "$expanded" ] && dep_full="$expanded"
  fi
  dep_display="$(display "$dep_full")"
  if [ "$legacy" = 1 ]; then
    dep_display="${dep_display} (legacy)"
  fi
  provider="$(field "$svc" providerId)"
  provider_status="$(field "$svc" providerIdStatus)"
  if [ -z "$provider" ]; then
    if [ "$provider_status" = unavailable ]; then provider="unavailable"; else provider="legacy/none"; fi
  else
    provider="${provider#https://}"
  fi
  if [ "$dep_full" = "$src_full" ] && [ "$dirty" = no ]; then status="up-to-date"
  else status="NEEDS DEPLOY"; fi
  print_row "$svc" "$dep_display" "$(display "$src_full")" "$dirty" "$provider" "$status"
done
