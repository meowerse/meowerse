#!/usr/bin/env bash
# Deploy the auth-bot Telegram webhook Worker via wrangler and record evidence.
# Reusable by `just deploy-auth-bot`, Terraform and CI. Source ../../.env first
# (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID). Worker secrets (TELEGRAM_BOT_TOKEN,
# TELEGRAM_WEBHOOK_SECRET, INTERNAL_HMAC_KEY, PATH_SECRET) are set once via
# `wrangler secret put` — see workers/auth-bot/README.
# Deploy order: auth before auth-bot (services.json deployOrder); the bot always
# calls the current auth Worker API.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
bash infra/deploy-guard.sh auth-bot
bash infra/cloudflare/preflight-auth-bot.sh
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
if ! (cd workers/auth-bot && "${wrangler_cmd[@]}" deploy) 2>&1 | tee "$out"; then
  echo "ERROR: auth-bot deploy failed" >&2
  exit 1
fi
DEPLOY_OUTPUT_FILE="$out" bash infra/record-deploy.sh auth-bot
