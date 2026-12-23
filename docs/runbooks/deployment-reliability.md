# Deployment reliability runbook

Single source of truth: `infra/services.json` (versioned schema). It defines
`commonPaths` (root build/toolchain inputs: `bun.lock`, `package.json`,
`tsconfig.base.json`, `bunfig.toml`, `turbo.json`), per-service dependency paths,
`deployScript`, `preflightScripts`, `schemaPreflight`, `requiredEnv`, `provider`,
`dependsOn`, smoke hints and `deployOrder`.

Consumers:

- `infra/service-info.py` / `infra/services.sh` (shell queries; paths, order, scripts, preflights, required env; `validate` checks map, script paths, dependency cycles, max dependency depth and deployOrder topology)
- `scripts/deploy-plan.ts` (canonical base..head change plan; workflow + `just deploy-plan`)
- `infra/cloudflare/deploy.tf` (`jsondecode(file(...))`, no duplicate service map; ordered dependency layers)
- `infra/deploy-guard.sh` (shared pre-deploy guard called by every deploy script)
- `infra/run-preflights.sh` (shared preflight runner consuming `preflightScripts` + `schemaPreflight`)
- `infra/deploy-steps.sh` (CI plan-step consumer: all-service env validation + per-service secret scoping)
- `infra/deploy-status.sh` (read-only status for all services, legacy and current state)
- `justfile` (`just deploy <service>` and `just deploy-<service>` recipes; arguments quoted against shell injection)
- `.github/workflows/deploy.yml` (runs the plan, validates all planned env before install/deploy, then runs shared deploy scripts via `deploy-steps.sh`)
- `infra/services.json` `dependsOn` is validated acyclic and topological against `deployOrder`; Terraform deploys in ordered dependency layers and `deploy-record.ts` locks state writes.

## Deploy order and schema compatibility

`deployOrder` is `api`, `worker`, `web`, `auth`, `auth-bot`, `meowsenger`.
The workflow loops the plan's steps in that order. **Auth deploys before
auth-bot and before Meowsenger.** `dependsOn` in `services.json` is enforced
by `service-info.py validate` (acyclic graph, at most 4 dependency layers,
`deployOrder` places every dependency first) and by Terraform's ordered
`terraform_data.deploy_0..3` layers (layer 1 waits for layer 0). Auth-bot's
HMAC callbacks and the Meowsenger BFF both target the Auth Worker API;
deploying Auth first ships the compatible API contract, and auth-bot's
`workers/auth-bot/README.md` rollout sequence still applies to the Telegram
webhook callback update.

### Shared preflight runner

Every deploy script calls `infra/deploy-guard.sh <service>` and then
`infra/run-preflights.sh <service>` before building/deploying. The runner reads
`services.json` via `service-info.py`, runs every `preflightScripts` entry
(`bash`, from repo root), then runs `schemaPreflight` when non-null. Unknown
service, missing script, or any nonzero exit refuses the deploy. Package
`bun run deploy` scripts (`workers/api`, `workers/auth`, `workers/auth-bot`,
`workers/edge`, `workers/meowsenger`, and `workers/ingest` once enabled) all route through these shared scripts;
only a direct manual `wrangler deploy` bypasses the guard/preflights.

Never deploy code ahead of its schema:

- **Auth:** `preflightScripts` runs `preflight-auth.sh` (secret names only;
  real journal D1 id) and `schemaPreflight` runs
  `bun workers/auth/scripts/schema-preflight.ts --deploy-check` (read-only
  Turso comparison, fails closed on any difference or missing `DATABASE_URL` /
  `DATABASE_AUTH_TOKEN`). Apply additive `workers/auth/schema-*.sql` and verify
  `schema_diff=none` first, as in `lifecycle-activation.md` and
  `management-tokens.md`. Old Auth code ignores additive tables/columns.
- **Meowsenger:** `preflight-meowsenger.sh` runs the remote D1 `schema` check
  (exits 1 on schema diff, 2 on network/credential failure, both refuse
  deploy). `schemaPreflight` is `null` because that script already owns the
  schema check (avoid duplicate checks). Apply `workers/meowsenger/schema*.sql`
  first.
- **Auth-bot:** `preflight-auth-bot.sh` requires all four Worker secrets:
  `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `INTERNAL_HMAC_KEY`,
  `PATH_SECRET`.
- **Ingest:** `preflight-ingest.sh` requires a real D1 id and the secrets
  `UPLOAD_TOKEN_PRESENTER` and `READ_TOKEN`. The service joins `services.json`
  only after the D1 database exists (`workers/ingest/README.md`).
- Terraform `deploy-apps=true` (`just deploy-all`) runs ordered dependency
  layers through `terraform_data` local-exec; independent services in the same
  layer can execute in parallel, while `deploy-record.ts` locks the shared
  state file so records cannot be lost. Use `just deploy-all` only from a clean
  fresh `master` and confirm Auth/schema readiness first, or deploy individual
  services in the order above with `just deploy-<name>` (recipe args are quoted
  with `quote()`).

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
- Changed files are `git diff --no-renames --name-only -z base..head`, matched
  on directory boundaries against `commonPaths` + service paths. Disabling
  rename detection emits both the old and new path, so moving a file from one
  service to another marks both services changed; deletions mark the old
  service. Any common-input change marks every service changed. A
  `packages/ts-shared` change marks api and meowsenger; `packages/ui` /
  `packages/brand` mark web, auth and meowsenger.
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
  when `CLOUDFLARE_API_TOKEN` is missing: before `bun install` and before any
  deploy, `infra/deploy-steps.sh check-env` validates required env for **all**
  planned changed services and fails explicitly for every missing name (not
  just the first service when its turn comes). `deploy-steps.sh run` then
  scopes secrets: `DATABASE_URL` and `DATABASE_AUTH_TOKEN` are passed only to
  scripts whose service `requiredEnv` lists them (Auth in the current map) and
  are unset (`env -u`) for every other deploy script. Auth needs those Turso
  secrets for its schema preflight.

## Provider records and CI evidence

Every deploy script tees the provider CLI output and calls
`infra/record-deploy.sh <service>` (backed by `infra/deploy-record.ts`). The
CLI takes an exclusive kernel `flock` on a temp-dir lock file keyed by the resolved
state path (`DEPLOY_LOCK_TIMEOUT_MS`, default 15s; requires util-linux `flock`,
fails closed if unavailable), so parallel Terraform/CI processes cannot lose each
other's read-modify-write updates. The record contains:

- `sha` and `sourceCommit`: full 40-char SHA of the last commit touching the
  service's effective paths (common + service paths)
- `deployedHead`: full 40-char checked-out HEAD at deploy time
- `provider`: `cloudflare-worker` or `cloudflare-pages`
- `providerId` / `providerIdKind` / `providerIdStatus`: parsed Worker version ID
  (`Current Version ID:` / JSON `version_id`; latest/current wins with multiple
  versions) or Pages deployment ID/URL (`pages-deploy` JSON documented
  `deployment_id`/`url` fields, or text `Take a peek over at` /
  `Deployment URL:` / `Deployment ID:`). Pages alias lines (`Deployment alias
  URL:`) and unrelated URL fields are ignored, so an alias cannot be recorded
  instead of the deployment. If output has no recognizable ID, the record
  stores `providerId: null`, `providerIdStatus: "unavailable"` and a note; it
  never fabricates an ID.
- `artifactFingerprint`: `sha256:...` over the git tree of effective paths plus
  the dirty diff/untracked content when present
- `actor`, `run`, `at` (ISO timestamp)

State compatibility:

- Local deploys update `infra/deploy-state.json` (or `DEPLOY_STATE_FILE`).
  State read-modify-write runs under an exclusive kernel `flock` on a temp-dir
  lock file keyed by the resolved state path (`DEPLOY_LOCK_TIMEOUT_MS`, default
  15s; fails closed if `flock` is unavailable or the wait times out), writes via
  temp file + atomic rename, and releases on errors. Stale lock files from a
  crashed process do not block because the kernel owns the lock. Parallel
  Terraform local-exec deploys for different services therefore cannot lose each
  other's records. Commit the updated state via a PR; CI never pushes to master.
- Legacy entries `{ "sha": "<short>", "at": "local" }` stay readable and are
  preserved verbatim when other services are recorded. `deploy-status.sh` is
  read-only (never creates a missing state file), expands legacy short SHAs
  when resolvable, labels them `(legacy)`, compares full commits for current
  records, and shows provider IDs; `--full` prints full SHAs. A present
  `sourceCommit: "none"` is treated as a real recorded value (not a missing
  legacy key), so it does not fall back to `sha`.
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
   and `DATABASE_URL`, `DATABASE_AUTH_TOKEN` (validated up front for all
   planned services; Turso secrets are scoped to Auth's deploy script and the
   Auth schema preflight fails explicitly if they are missing).
3. Confirm Cloudflare Worker secrets by name (`preflight-auth.sh`,
   `preflight-auth-bot.sh`, `preflight-meowsenger.sh`, `preflight-ingest.sh`) and real journal D1 id.
4. Run one real owner-approved deployment from a clean worktree via the shared
   script/workflow, verify provider ID capture in the uploaded artifact
   (`deploy-state.json`), and verify a rollback target from the previous
   version/deployment before relying on the record for an incident.
