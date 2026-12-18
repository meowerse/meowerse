#!/usr/bin/env bash
# Deploy the api (Cloudflare Worker) via wrangler and record evidence.
# Reusable by `just deploy-api`, Terraform and CI. Source ../../.env first
# (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID). Worker secrets
# (DATABASE_URL, DATABASE_AUTH_TOKEN, API_TOKEN) are set once via
# `wrangler secret put` — see workers/api/README.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
bash infra/deploy-guard.sh api
bash infra/run-preflights.sh api
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
if ! (cd workers/api && "${wrangler_cmd[@]}" deploy) 2>&1 | tee "$out"; then
  echo "ERROR: api deploy failed" >&2
  exit 1
fi
DEPLOY_OUTPUT_FILE="$out" bash infra/record-deploy.sh api
