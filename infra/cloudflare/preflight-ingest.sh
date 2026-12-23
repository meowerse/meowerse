#!/usr/bin/env bash
# Preflight for the ingest Worker deploy: the real D1 id must be committed and both Worker secrets
# must already exist. Lists secret NAMES only. WRANGLER_CMD overrides the command and
# WRANGLER_CONFIG the config file (tests).
set -euo pipefail
cd "$(cd "$(dirname "$0")/../.." && pwd)/workers/ingest"
config="${WRANGLER_CONFIG:-wrangler.jsonc}"
if [ ! -f "$config" ]; then
  echo "ERROR: missing ingest wrangler config $config; refusing to deploy." >&2
  exit 1
fi
if grep -q '00000000-0000-0000-0000-000000000000' "$config"; then
  echo "ERROR: ingest database_id is still the placeholder. Run 'bunx wrangler d1 create meowerse-ingest' and commit the id. Refusing to deploy." >&2
  exit 1
fi
read -r -a wrangler_cmd <<<"${WRANGLER_CMD:-bunx wrangler}"
if ! out="$("${wrangler_cmd[@]}" secret list 2>/dev/null)"; then
  echo "ERROR: could not list ingest Worker secrets (wrangler secret list failed); refusing to deploy." >&2
  exit 1
fi
for name in UPLOAD_TOKEN_PRESENTER READ_TOKEN; do
  if ! printf '%s' "$out" | grep -Eq '"name"[[:space:]]*:[[:space:]]*"'"$name"'"'; then
    echo "ERROR: ingest Worker secret $name is not set. Set it first: (cd workers/ingest && bunx wrangler secret put $name)" >&2
    exit 1
  fi
done
echo "preflight ok: ingest D1 id and Worker secrets are set"
