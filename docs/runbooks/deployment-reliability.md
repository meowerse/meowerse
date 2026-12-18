# Deployment reliability runbook

Single source of truth: `infra/services.json` (versioned schema). It defines
`commonPaths` (root build/toolchain inputs: `bun.lock`, `package.json`,
`tsconfig.base.json`, `bunfig.toml`, `turbo.json`), per-service dependency paths,
`deployScript`, `preflightScripts`, `schemaPreflight`, `requiredEnv`, `provider`,
`dependsOn`, smoke hints and `deployOrder`.

Consumers:

- `infra/service-info.py` / `infra/services.sh` (shell queries; paths, order, scripts, required env)
- `scripts/deploy-plan.ts` (canonical base..head change plan; workflow + `just deploy-plan`)
- `infra/cloudflare/deploy.tf` (`jsondecode(file(...))`, no duplicate service map)
- `infra/deploy-guard.sh` (shared pre-deploy guard called by every deploy script)
- `infra/deploy-status.sh` (status for all services, legacy and current state)
- `justfile` (`just deploy <service>` and `just deploy-<service>` recipes)
- `.github/workflows/deploy.yml` (runs the plan, then the shared deploy scripts)

## Deploy order and schema compatibility

`deployOrder` is `api`, `worker`, `web`, `auth`, `auth-bot`, `meowsenger`.
The workflow loops the plan's steps in that order. **Auth deploys before
auth-bot and before Meowsenger.** Auth-bot's HMAC callbacks and the Meowsenger
BFF both target the Auth Worker API; deploying Auth first ships the compatible
API contract, and auth-bot's `workers/auth-bot/README.md` rollout sequence still
applies to the Telegram webhook callback update.

Never deploy code ahead of its schema:

- **Auth:** `deploy-auth.sh` runs `preflight-auth.sh` (secret names only; real
  journal D1 id) and `bun workers/auth/scripts/schema-preflight.ts --deploy-check`
  (read-only Turso comparison, fails closed on any difference or missing
  `DATABASE_URL` / `DATABASE_AUTH_TOKEN`). Apply additive `workers/auth/schema-*.sql`
  and verify `schema_diff=none` first, as in `lifecycle-activation.md` and
  `management-tokens.md`. Old Auth code ignores additive tables/columns.
- **Meowsenger:** `deploy-meowsenger.sh` runs `preflight-meowsenger.sh`
  (remote D1 `schema` check; exits 1 on schema diff, 2 on network/credential
  failure, both refuse deploy). Apply `workers/meowsenger/schema*.sql` first.
- **Auth-bot:** `deploy-auth-bot.sh` runs `preflight-auth-bot.sh` (all four
  Worker secrets must exist: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`,
  `INTERNAL_HMAC_KEY`, `PATH_SECRET`).
- Terraform `deploy-apps=true` (`just deploy-all`) runs services through
  `terraform_data` local-exec, which can execute in parallel; use `just deploy-all`
  only from a clean fresh `master` and confirm Auth/schema readiness first, or
  deploy individual services in the order above with `just deploy-<name>`.

## Change plan, stale guard and base handling

`bun scripts/deploy-plan.ts --base <sha> [--head <sha>]`:

- `--base` is **required**. There is no `HEAD~1` or `HEAD` fallback:
  `workflow_dispatch` has no reliable `github.event.before`, and a one-commit
  fallback silently misses accumulated undeployed commits.
- `--base` and `--head` must resolve to commits; `base` must be an ancestor of
  `head` (`git merge-base --is-ancestor`). All-zero or invalid bases fail with a
  clear error.
- When `--head` is given it must equal the checked-out `HEAD`; a mismatch fails
  as a stale/outdated candidate.
- Changed files are `git diff --name-only base..head`, matched on directory
  boundaries against `commonPaths` + service paths. Any common-input change marks
  every service changed. A `packages/ts-shared` change marks api and meowsenger;
  `packages/ui` / `packages/brand` mark web, auth and meowsenger.
- Outputs: machine-readable plan JSON (`--plan-out`), TSV steps in `deployOrder`
  (`--steps-out`, `service<TAB>deployScript`), and GitHub outputs
  (`--github-output`; service keys normalize `-` to `_`, e.g. `auth_bot=1`).

`infra/deploy-guard.sh <service>` runs first in every deploy script:

- `EXPECTED_SHA` (CI sets `${{ github.sha }}`) must equal checked-out `HEAD`;
  mismatch = stale candidate, fail.
- `BASE_SHA` (also passed by CI) must be a valid commit and an ancestor of HEAD.
- Effective paths (common + service) must be clean; `ALLOW_DIRTY=1` is the only
  explicit opt-out (local emergency only; prints a warning).
- Every `requiredEnv` entry from `services.json` must be set and non-empty;
  names only are printed, never values. CI no longer silently skips a deploy
  when `CLOUDFLARE_API_TOKEN` is missing: the guard fails explicitly. Auth needs
  `DATABASE_URL` + `DATABASE_AUTH_TOKEN` secrets in CI for its schema preflight.

## Provider records and CI evidence

Every deploy script tees the provider CLI output and calls
`infra/record-deploy.sh <service>` (backed by `infra/deploy-record.ts`). The
record contains:

- `sha` and `sourceCommit`: full 40-char SHA of the last commit touching the
  service's effective paths (common + service paths)
- `deployedHead`: full 40-char checked-out HEAD at deploy time
- `provider`: `cloudflare-worker` or `cloudflare-pages`
- `providerId` / `providerIdKind` / `providerIdStatus`: parsed Worker version ID
  (`Current Version ID:` / JSON `version_id`) or Pages deployment URL/ID
  (`pages.dev` URL / `Deployment ID:` / JSON). If output has no recognizable ID,
  the record stores `providerId: null`, `providerIdStatus: "unavailable"` and a
  note; it never fabricates an ID.
- `artifactFingerprint`: `sha256:...` over the git tree of effective paths plus
  the dirty diff/untracked content when present
- `actor`, `run`, `at` (ISO timestamp)

State compatibility:

- Local deploys update `infra/deploy-state.json` (or `DEPLOY_STATE_FILE`).
  Commit the updated state via a PR; CI never pushes to master.
- Legacy entries `{ "sha": "<short>", "at": "local" }` stay readable and are
  preserved verbatim when other services are recorded. `deploy-status.sh`
  expands legacy short SHAs when resolvable, labels them `(legacy)`, compares
  full commits for current records, and shows provider IDs; `--full` prints full
  SHAs.
- CI sets `DEPLOY_STATE_FILE` to `$RUNNER_TEMP/meowerse-deploy-state.json` and
  uploads `deploy-plan.json`, `deploy-steps.tsv` and the deploy-state JSON as
  the `deploy-record-<run_id>-<run_attempt>` artifact (`if: always()`), so
  evidence survives failed/partial runs without writing the checkout.

## Rollback and partial-deployment recovery

- **Rollback code only, keep additive schema.** Wrangler rollback restores a
  previous deployment/version; Pages rollback or redeploying the previous commit
  restores the web app. Use the previous full commit/version ID from the deploy
  record, `wrangler deployments list --json` / `schema-preflight.ts --versions`,
  or git history. Old code ignores additive tables/columns; do not drop schema
  during an incident. Auth/Meowsenger schema rollback caveats (e.g. management
  tokens) remain in their runbooks.
- **Auth before auth-bot / Meowsenger** remains true for rollback too: roll back
  the dependent worker first if the Auth API contract changed, or forward-fix
  Auth compatibly.
- **Partial failure:** the workflow stops at the first failed service
  (`set -euo pipefail`), but earlier services are already live and recorded in
  the artifact. Inspect `deploy-plan.json` and `meowerse-deploy-state.json` to
  see which provider IDs were captured. Fix the cause (credentials, schema
  preflight, build), ensure schema compatibility, then either re-run the
  workflow with the same explicit base/head (idempotent redeploy of already
  succeeded services is safe) or deploy only the remaining services from a clean
  checkout with the shared scripts in `deployOrder`. Never bypass a failed
  schema preflight; never record a provider ID that was not captured.
- **Rollback is intentionally ungated** (`wrangler rollback`/deployments bypass
  preflight) so an incident can always be mitigated; the additive schema stays.

## Owner-only verification not performed in this branch

This change adds tooling, tests and docs only. **No live deployment, live
rollback/rehearsal, or production schema/Cloudflare/Turso validation was run**,
because owner credentials and production mutation approval are unavailable.
Owner-only follow-ups after review/merge:

1. Validate the local gate and CI workflow; run a dry rehearsal of
   `bun scripts/deploy-plan.ts --base <previous-deployed-sha>` on the target
   branch and compare output to expected changed services/order.
2. Confirm CI secrets exist: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
   `DATABASE_URL`, `DATABASE_AUTH_TOKEN` (Auth schema preflight now fails
   explicitly if the Turso secrets are missing).
3. Confirm Cloudflare Worker secrets by name (`preflight-auth.sh`,
   `preflight-auth-bot.sh`, `preflight-meowsenger.sh`) and real journal D1 id.
4. Run one real owner-approved deployment from a clean worktree via the shared
   script/workflow, verify provider ID capture in the uploaded artifact
   (`deploy-state.json`), and verify a rollback target from the previous
   version/deployment before relying on the record for an incident.
