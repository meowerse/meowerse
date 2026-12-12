#!/usr/bin/env bash
# Preflight for the auth Worker deploy: STATE_SECRET and JOURNAL_KEY MUST already exist as Worker secrets (the Worker fails
# closed without STATE_SECRET, so deploying first would take the IdP down; without JOURNAL_KEY the security journal cannot be
# written and security records only pile up pending), and wrangler.jsonc must carry the REAL journal database_id, not the
# placeholder. Lists secret NAMES only (never values) and prints nothing but a verdict. WRANGLER_CMD overrides the command and
# WRANGLER_CONFIG the config file (tests).
set -euo pipefail
cd "$(cd "$(dirname "$0")/../.." && pwd)/workers/auth"
wrangler_cmd="${WRANGLER_CMD:-bunx wrangler}"
config="${WRANGLER_CONFIG:-wrangler.jsonc}"
if ! out="$($wrangler_cmd secret list 2>/dev/null)"; then
  echo "ERROR: could not list Worker secrets (wrangler secret list failed); refusing to deploy." >&2
  exit 1
fi
for name in STATE_SECRET JOURNAL_KEY; do
  if ! printf '%s' "$out" | grep -Eq '"name"[[:space:]]*:[[:space:]]*"'"$name"'"'; then
    echo "ERROR: Worker secret $name is not set. Set it first: (cd workers/auth && bunx wrangler secret put $name)" >&2
    exit 1
  fi
done
if grep -q '00000000-0000-0000-0000-000000000000' "$config"; then
  echo "ERROR: the journal D1 database_id in $config is still the placeholder. The owner creates meowerse-auth-journal (docs/runbooks/lifecycle-activation.md Phase J) and a PR puts the real id here." >&2
  exit 1
fi
echo "preflight ok: STATE_SECRET and JOURNAL_KEY are set, journal database id is real"
