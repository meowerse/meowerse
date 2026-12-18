#!/usr/bin/env bash
# Deploy meowsenger: build the Astro UI, then deploy the ONE Worker that serves
# those static assets + the OIDC BFF on meowsenger.alxnko.eu.org. Source
# ../../.env first. Secret OIDC_CLIENT_SECRET is set once via `wrangler secret put`.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
bash infra/deploy-guard.sh meowsenger
bash infra/cloudflare/preflight-meowsenger.sh
ASTRO_TELEMETRY_DISABLED=1 bun run --filter @meowerse/meowsenger-web build
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
if ! (cd workers/meowsenger && "${wrangler_cmd[@]}" deploy) 2>&1 | tee "$out"; then
  echo "ERROR: meowsenger deploy failed" >&2
  exit 1
fi
DEPLOY_OUTPUT_FILE="$out" bash infra/record-deploy.sh meowsenger
