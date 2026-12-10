#!/usr/bin/env bash
# Preflight for the meowsenger Worker deploy: the REMOTE D1 must already match workers/meowsenger/schema.sql (the new guards read
# erased_subjects on every login and fail closed without it). Read-only; every D1 call carries --remote (lifecycle-ops.ts).
# Source ../../.env first (CLOUDFLARE_*). LIFECYCLE_OPS overrides the command (tests).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
${LIFECYCLE_OPS:-bun workers/meowsenger/scripts/lifecycle-ops.ts} schema || { echo "ERROR: meowsenger D1 schema differs from schema.sql; apply the DDL first (docs/runbooks/lifecycle-activation.md A5). Refusing to deploy." >&2; exit 1; }
echo "preflight ok: meowsenger D1 schema matches"
