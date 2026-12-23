#!/usr/bin/env bash
# Deploy the ingest Worker (diagnostic logs from the owner's desktop apps) via wrangler and record
# evidence. Reusable by `just deploy-ingest`, Terraform and CI. Source ../../.env first
# (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID). One-time setup: workers/ingest/README.md.
set -euo pipefail
cd "$(cd "$(dirname "$0")/../.." && pwd)"
bash infra/deploy-guard.sh ingest
bash infra/run-preflights.sh ingest
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
# schema.sql is additive and idempotent (IF NOT EXISTS), so every deploy applies it first.
if ! (cd workers/ingest && "${wrangler_cmd[@]}" d1 execute meowerse-ingest --remote --yes --file=schema.sql); then
  echo "ERROR: ingest D1 schema apply failed" >&2
  exit 1
fi
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
if ! (cd workers/ingest && "${wrangler_cmd[@]}" deploy) 2>&1 | tee "$out"; then
  echo "ERROR: ingest deploy failed" >&2
  exit 1
fi
DEPLOY_OUTPUT_FILE="$out" bash infra/record-deploy.sh ingest
