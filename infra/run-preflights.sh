#!/usr/bin/env bash
# Shared pre-deploy preflight runner. Consumes infra/services.json via
# service-info.py: runs every preflightScripts entry (bash) then schemaPreflight
# (if non-null) from the repository root. Fails closed on unknown service,
# missing script, or any nonzero exit.
# Usage: run-preflights.sh <service>
set -euo pipefail
svc="${1:?usage: run-preflights.sh <service>}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${DEPLOY_ROOT:-$(cd "$script_dir/.." && pwd)}"
export MEOWERSE_ROOT="$root"
info="$script_dir/service-info.py"
cd "$root"

# Fail closed on any malformed map before reading command/script metadata.
if ! python3 "$info" validate >/dev/null; then
  echo "ERROR: services.json validation failed; refusing to deploy $svc." >&2
  exit 1
fi

if ! preflight_list="$(python3 "$info" preflight-scripts "$svc")"; then
  echo "ERROR: unknown service '$svc' (cannot load preflights)" >&2
  exit 1
fi
schema_cmd="$(python3 "$info" schema-preflight "$svc")"

if [ -n "$preflight_list" ]; then
  read -r -a preflight_arr <<<"$preflight_list"
  for preflight in "${preflight_arr[@]}"; do
    if [ ! -f "$preflight" ]; then
      echo "ERROR: preflight script '$preflight' for $svc does not exist; refusing to deploy." >&2
      exit 1
    fi
    if ! bash "$preflight"; then
      echo "ERROR: preflight script '$preflight' failed for $svc; refusing to deploy." >&2
      exit 1
    fi
  done
fi

if [ -n "$schema_cmd" ]; then
  read -r -a schema_arr <<<"$schema_cmd"
  if ! "${schema_arr[@]}"; then
    echo "ERROR: schema preflight failed for $svc; refusing to deploy." >&2
    exit 1
  fi
fi

echo "preflight ok: $svc"
