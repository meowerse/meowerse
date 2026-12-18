#!/usr/bin/env bash
# CI deploy-plan step consumer (TSV from scripts/deploy-plan.ts: service<TAB>script).
#   deploy-steps.sh check-env <steps.tsv>
#     Validate requiredEnv for EVERY planned service up front (explicit failure
#     before install/deploy; prints env names only, never values).
#   deploy-steps.sh run <steps.tsv>
#     Validate env, then run each shared deploy script in plan order. Turso
#     DATABASE_URL / DATABASE_AUTH_TOKEN are passed to a child ONLY when that
#     service's requiredEnv lists them, and unset for every other script.
set -euo pipefail
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${DEPLOY_ROOT:-$(cd "$script_dir/.." && pwd)}"
export MEOWERSE_ROOT="$root"
info="$script_dir/service-info.py"
mode="${1:?usage: deploy-steps.sh <check-env|run> <steps.tsv>}"
steps_file="${2:?usage: deploy-steps.sh <check-env|run> <steps.tsv>}"
cd "$root"

if [ ! -f "$steps_file" ]; then
  echo "ERROR: deploy steps file '$steps_file' does not exist" >&2
  exit 1
fi

check_env() {
  local errors=0 service _script required name
  while IFS=$'\t' read -r service _script || [ -n "$service" ]; do
    [ -n "$service" ] || continue
    if ! required="$(python3 "$info" required-env "$service" 2>/dev/null)"; then
      echo "ERROR: unknown service '$service' in deploy steps" >&2
      errors=1
      continue
    fi
    for name in $required; do
      if [ -z "${!name:-}" ]; then
        echo "ERROR: missing required env $name for planned service $service" >&2
        errors=1
      fi
    done
  done < "$steps_file"
  if [ "$errors" != 0 ]; then
    return 1
  fi
  local count
  count="$(grep -c . "$steps_file" 2>/dev/null || true)"
  echo "deploy env ok: $count planned service(s)"
}

run_steps() {
  local service script required name
  local saved_db_url="${DATABASE_URL:-}"
  local saved_db_token="${DATABASE_AUTH_TOKEN:-}"
  local count=0
  while IFS=$'\t' read -r service script || [ -n "$service" ]; do
    [ -n "$service" ] || continue
    if [ -z "${script:-}" ]; then
      echo "ERROR: deploy steps line for $service has no script" >&2
      return 1
    fi
    count=$((count + 1))
    required="$(python3 "$info" required-env "$service")"
    local pass_db_url=0 pass_db_token=0
    for name in $required; do
      case "$name" in
        DATABASE_URL) pass_db_url=1 ;;
        DATABASE_AUTH_TOKEN) pass_db_token=1 ;;
      esac
    done
    local -a child_env=(env -u DATABASE_URL -u DATABASE_AUTH_TOKEN)
    if [ "$pass_db_url" = 1 ]; then child_env+=("DATABASE_URL=$saved_db_url"); fi
    if [ "$pass_db_token" = 1 ]; then child_env+=("DATABASE_AUTH_TOKEN=$saved_db_token"); fi
    echo "::group::Deploy $service via $script"
    if ! "${child_env[@]}" bash "$script"; then
      echo "ERROR: deploy failed for $service ($script)" >&2
      echo "::endgroup::" >&2
      return 1
    fi
    echo "::endgroup::"
  done < "$steps_file"
  if [ "$count" = 0 ]; then
    echo "no changed services to deploy"
  fi
}

case "$mode" in
  check-env) check_env ;;
  run)
    if ! check_env >/dev/null; then
      exit 1
    fi
    run_steps
    ;;
  *)
    echo "usage: deploy-steps.sh <check-env|run> <steps.tsv>" >&2
    exit 2
    ;;
esac
