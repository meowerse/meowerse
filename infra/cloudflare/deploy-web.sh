#!/usr/bin/env bash
# Build + deploy the Astro web app to Cloudflare Pages (direct upload) and
# record evidence. Reusable by `just deploy-web`, Terraform and CI.
# Source ../../.env first (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
bash infra/deploy-guard.sh web
bash infra/run-preflights.sh web
ASTRO_TELEMETRY_DISABLED=1 bun run --filter @meowerse/web build
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
# --branch main is REQUIRED: the Pages project's PRODUCTION branch is "main", but this
# repo's default branch is "master". Without --branch, wrangler infers the branch from
# git ("master") and creates a PREVIEW deploy — production (meow.alxnko.dev) never
# updates. Pinning --branch main makes every deploy land on production.
if ! "${wrangler_cmd[@]}" pages deploy apps/web/dist --project-name meowerse-web --branch main --commit-hash "$(git rev-parse HEAD)" 2>&1 | tee "$out"; then
  echo "ERROR: web deploy failed" >&2
  exit 1
fi
DEPLOY_OUTPUT_FILE="$out" bash infra/record-deploy.sh web
