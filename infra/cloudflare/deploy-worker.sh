#!/usr/bin/env bash
# Deploy the edge worker via wrangler and record evidence.
# Reusable by `just deploy-worker`, Terraform and CI.
# Source ../../.env first (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
bash infra/deploy-guard.sh worker
bash infra/run-preflights.sh worker
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
if ! (cd workers/edge && "${wrangler_cmd[@]}" deploy --message "$(git rev-parse --short HEAD)") 2>&1 | tee "$out"; then
  echo "ERROR: worker deploy failed" >&2
  exit 1
fi
DEPLOY_OUTPUT_FILE="$out" bash infra/record-deploy.sh worker
