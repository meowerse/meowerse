#!/usr/bin/env bash
# Justfile helper: load the local .env when present, then run the canonical
# deploy script for <service> from infra/services.json.
set -euo pipefail
script_dir="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$script_dir/.." && pwd)"
svc="${1:?usage: run-deploy.sh <service>}"
if [ -f "$root/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$root/.env"
  set +a
fi
script="$(MEOWERSE_ROOT="$root" python3 "$script_dir/service-info.py" deploy-script "$svc")"
cd "$root"
exec bash "$root/$script"
