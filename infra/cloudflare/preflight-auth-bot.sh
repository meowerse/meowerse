#!/usr/bin/env bash
# Preflight for the auth-bot Worker deploy: its four Worker secrets MUST already
# exist (the webhook fails closed / cannot verify HMAC otherwise). Lists secret
# NAMES only (never values) and prints nothing but a verdict. WRANGLER_CMD
# overrides the command and WRANGLER_CONFIG the config file (tests).
set -euo pipefail
cd "$(cd "$(dirname "$0")/../.." && pwd)/workers/auth-bot"
config="${WRANGLER_CONFIG:-wrangler.jsonc}"
if [ ! -f "$config" ]; then
  echo "ERROR: missing auth-bot wrangler config $config; refusing to deploy." >&2
  exit 1
fi
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
if ! out="$("${wrangler_cmd[@]}" secret list 2>/dev/null)"; then
  echo "ERROR: could not list auth-bot Worker secrets (wrangler secret list failed); refusing to deploy." >&2
  exit 1
fi
for name in TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET INTERNAL_HMAC_KEY PATH_SECRET; do
  if ! printf '%s' "$out" | grep -Eq '"name"[[:space:]]*:[[:space:]]*"'"$name"'"'; then
    echo "ERROR: auth-bot Worker secret $name is not set. Set it first: (cd workers/auth-bot && bunx wrangler secret put $name)" >&2
    exit 1
  fi
done
echo "preflight ok: auth-bot Worker secrets are set"
