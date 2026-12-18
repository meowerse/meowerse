#!/usr/bin/env bash
# Shared pre-deploy guard invoked by every deploy script (api, worker, web,
# auth, auth-bot, meowsenger). Enforces:
#   - service exists in infra/services.json
#   - EXPECTED_SHA (CI = workflow commit) equals HEAD (no stale candidate)
#   - BASE_SHA, when provided, is a commit and an ancestor of HEAD
#   - effective source paths (common + service) are clean; ALLOW_DIRTY=1 opts out explicitly
#   - every required env var from services.json is set and non-empty (names only, never values)
#
# DEPLOY_ROOT overrides the repository root for tests; deploy scripts pass the
# real root implicitly from their own location.
set -euo pipefail
svc="${1:?usage: deploy-guard.sh <service>}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${DEPLOY_ROOT:-$(cd "$script_dir/.." && pwd)}"
export MEOWERSE_ROOT="$root"
info="$script_dir/service-info.py"

if ! paths="$(python3 "$info" paths "$svc" 2>/dev/null)"; then
  known="$(python3 "$info" order 2>/dev/null || true)"
  echo "ERROR: unknown service '$svc' (known: ${known:-none})" >&2
  exit 1
fi

read -r -a path_arr <<<"$paths"
head_full="$(git -C "$root" rev-parse HEAD 2>/dev/null || true)"
if [ -z "$head_full" ]; then
  echo "ERROR: $root is not a git checkout with a HEAD commit" >&2
  exit 1
fi

if [ -n "${EXPECTED_SHA:-}" ]; then
  if ! expected_full="$(git -C "$root" rev-parse --verify "${EXPECTED_SHA}^{commit}" 2>/dev/null)"; then
    echo "ERROR: EXPECTED_SHA '$EXPECTED_SHA' is not a valid commit" >&2
    exit 1
  fi
  if [ "$head_full" != "$expected_full" ]; then
    echo "ERROR: stale candidate for $svc: HEAD is $head_full but expected $expected_full" >&2
    exit 1
  fi
fi

if [ -n "${BASE_SHA:-}" ]; then
  if ! base_full="$(git -C "$root" rev-parse --verify "${BASE_SHA}^{commit}" 2>/dev/null)"; then
    echo "ERROR: BASE_SHA '$BASE_SHA' is not a valid commit" >&2
    exit 1
  fi
  if ! git -C "$root" merge-base --is-ancestor "$base_full" "$head_full"; then
    echo "ERROR: BASE_SHA $base_full is not an ancestor of HEAD $head_full" >&2
    exit 1
  fi
fi

if [ -n "$(git -C "$root" status --porcelain -- "${path_arr[@]}")" ]; then
  if [ "${ALLOW_DIRTY:-0}" = "1" ]; then
    echo "WARN: ALLOW_DIRTY=1: deploying dirty $svc candidate from $head_full" >&2
  else
    echo "ERROR: uncommitted $svc changes. commit or ALLOW_DIRTY=1" >&2
    exit 1
  fi
fi

while IFS= read -r name; do
  [ -n "$name" ] || continue
  if [ -z "${!name:-}" ]; then
    echo "ERROR: required env $name is not set for $svc" >&2
    exit 1
  fi
done < <(python3 "$info" required-env "$svc")

echo "deploy guard ok: $svc head=$head_full"
