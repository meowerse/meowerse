#!/usr/bin/env bash
# Deploy auth: build the Astro UI, then deploy the ONE Worker that serves those
# static assets + the OIDC identity provider on auth.alxnko.eu.org. Source
# ../../.env first (CLOUDFLARE_*, DATABASE_URL, DATABASE_AUTH_TOKEN). Worker secrets
# (DATABASE_URL, DATABASE_AUTH_TOKEN, AUTH_SIGNING_KEYS, STATE_SECRET, JOURNAL_KEY)
# are set once via `wrangler secret put` — see workers/auth/README.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
bash infra/deploy-guard.sh auth
bash infra/cloudflare/preflight-auth.sh
# Every SCHEMA table/column/index must already exist in prod Turso (SKIP_MIGRATIONS=1); needs DATABASE_URL / DATABASE_AUTH_TOKEN from .env.
bun workers/auth/scripts/schema-preflight.ts --deploy-check
ASTRO_TELEMETRY_DISABLED=1 bun run --filter @meowerse/auth-web build
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
if ! (cd workers/auth && "${wrangler_cmd[@]}" deploy) 2>&1 | tee "$out"; then
  echo "ERROR: auth deploy failed" >&2
  exit 1
fi
DEPLOY_OUTPUT_FILE="$out" bash infra/record-deploy.sh auth
