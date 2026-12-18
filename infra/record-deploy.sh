#!/usr/bin/env bash
# Record a deploy in infra/deploy-state.json (local) or DEPLOY_STATE_FILE (CI artifact).
# Usage: record-deploy.sh <service> [legacy-run-label]
# Provider output is parsed from DEPLOY_OUTPUT_FILE unless DEPLOY_PROVIDER_ID is set.
# See infra/deploy-record.ts for the state schema (legacy {sha,at} entries remain readable).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
exec bun "$root/infra/deploy-record.ts" "$@"
