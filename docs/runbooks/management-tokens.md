# Management personal access tokens (PATs)

Management tokens are owner-scoped bearer credentials for the config-as-code Management API
(`PUT/POST /mgmt/v1/clients`). They are separate from OAuth user tokens and cannot call account, `/token`,
`/userinfo` or other OAuth routes. Tokens are managed in account settings at
`https://auth.alxnko.dev/account#management-tokens` (also linked from the developer dashboard's config-as-code card).

## Model and limits

- **Storage:** only the SHA-256 hash (`management_tokens.token_hash`) is stored. The raw `mgmt_` secret is returned once
  at creation and never logged or listed. Individually revoking a token uses a separate opaque public `id` (`mt_...`),
  never the hash.
- **Name:** required for new UI-created tokens; 1–60 Unicode letters/numbers/spaces/dots/hyphens/underscores. Names that
  look like credentials/opaque secrets are refused (`invalid_name`). Existing `label` API callers remain accepted; an
  omitted name defaults to `management token`.
- **Expiry:** new tokens must expire. Allowed choices are `30` (default), `90`, `180` or `365` days via
  `expires_in_days`. Expired tokens are rejected with `401` and are omitted from the active list. The daily housekeeping
  sweep deletes expired/revoked token rows one day past expiry/revocation.
- **Scopes:** the only Management API scope is least-privilege `clients:write` (provision/update the owner's own OAuth
  clients). Tokens lacking it authenticate but receive `403 insufficient_scope`. The UI shows the fixed scope.
- **Last used:** `last_used_at` (epoch seconds) is written at most once per 300 seconds per token. A metadata write
  failure does not break a valid Management API call.
- **Revocation:** individual (`POST /api/dev/tokens/revoke` with `token_id`) and all
  (`POST /api/dev/tokens/revoke-all`) are owner-scoped, session+CSRF authenticated, rate limited and audited
  (`mgmt_token.revoke`, `mgmt_token.revoke_all`). Revoked/expired/unknown tokens answer `401 unauthorized`.
- **Account deletion:** the existing deletion batch removes all rows in `management_tokens` for the owner (no change
  needed; covered by the account-deletion and PAT tests).
- **Legacy tokens:** pre-migration rows keep working. They get an `id` backfill, `clients:write` scope and
  `expires_at NULL` (non-expiring), and the UI explicitly marks them `legacy · never expires` with guidance to revoke
  and replace them. They are not silently expired or broken.

## API summary

Session-authenticated dashboard routes (same-origin, `credentials: include`, JSON; POST needs `csrf`):
`GET /api/dev/tokens` (no secret/hash; returns active `tokens`, available `scopes`, `expiryOptions`, session `csrf`),
`POST /api/dev/tokens` (`{csrf,name,expires_in_days,scopes?}` → `{token,tokenInfo}`; legacy `{csrf,label}` accepted),
`POST /api/dev/tokens/revoke` (`{csrf,token_id}` → `{ok}`), `POST /api/dev/tokens/revoke-all` (`{csrf}` →
`{ok,revoked}`). All responses carry no-store/security headers. Per-account rate limits apply after the session and
CSRF checks accept (list 120/min, create 20/h, revoke 60/h, revoke-all 10/h); `401 no_session` and `403 bad_csrf`
also carry the headers but do not consume those per-account buckets.

Management API: `Authorization: Bearer mgmt_...`, needing scope `clients:write`, with the existing idempotent
`PUT/POST /mgmt/v1/clients` body. Per-IP (`mgmt:<hmac>`, 120/min) and per-owner (`mgmt-api:<owner>`, 120/min) buckets
return `429` with `Retry-After`. Unauthenticated/expired/revoked tokens get `401` + `WWW-Authenticate: Bearer`;
missing scope gets `403` + `insufficient_scope`.

## Production migration (owner, before worker deploy)

Production Auth runs on Turso with `SKIP_MIGRATIONS=1`. The schema change is additive and backwards compatible:
`workers/auth/schema-management-tokens.sql` adds `id`, `scopes` (default `["clients:write"]`), `expires_at`,
`last_used_at`, backfills ids for existing rows, creates `idx_mgmt_tokens_id` / `idx_mgmt_tokens_owner` and adds the
`trg_mgmt_tokens_id` AFTER INSERT trigger. The trigger assigns `mt_...` ids to rows inserted without one by the old
worker during the migration-to-deploy window or after a rollback (the unique index allows multiple NULL ids, which
would otherwise list as `id: ""` and collide in the UI). Never run production from this branch; the owner applies it.

Two application paths are supported:

- **Safe fallback without the Turso CLI (preferred; idempotent and interruption-safe):**
  `workers/auth/scripts/apply-management-tokens.ts` connects through the same environment names as
  `schema-preflight.ts` (`DATABASE_URL`, optional `DATABASE_AUTH_TOKEN`; never printed). Without `--apply` it is a
  read-only dry run that prints the missing pieces. With `--apply` it inspects `pragma_table_info('management_tokens')`
  before each `ADD COLUMN` (skipping columns that already exist, so a partial apply can be finished), backfills NULL
  ids, creates both indexes and the trigger with `IF NOT EXISTS`, verifies the postconditions (4 columns, 2 indexes,
  trigger, `missing_ids=0`), exits nonzero with a clear message on failure, and never drops anything:
  ```bash
  bun workers/auth/scripts/apply-management-tokens.ts            # dry run / read-only check
  bun workers/auth/scripts/apply-management-tokens.ts --apply    # apply missing pieces and verify
  ```
- **Single-shot raw SQL when the Turso CLI is available:**
  `turso db shell <db> < workers/auth/schema-management-tokens.sql`. The raw file is additive and backwards compatible,
  but it is **not fully rerunnable**: its `ALTER TABLE ... ADD COLUMN` statements are unconditional, so a re-run
  (including after a partial apply) stops at duplicate-column errors. Do not re-run the raw file after a partial apply;
  use `apply-management-tokens.ts --apply` to add the remaining columns/indexes/backfill/trigger.
  `apply-sql.ts` (additive DDL only) deliberately refuses the whole file before running anything because it includes
  the `UPDATE` backfill and trigger.

1. Verify the base table exists:
   `turso db shell <db> "SELECT name FROM sqlite_master WHERE type='table' AND name='management_tokens';"` (expect 1 row).
   Without the Turso CLI, the helper script performs this STOP check itself and exits nonzero if the table is missing.
2. Apply using one of the paths above (the script without `--apply` first to review the plan).
3. STOP CHECK: expect all four columns, both indexes, the trigger and zero null ids (the script verifies these same
   postconditions and prints `columns=4/4 indexes=2/2 trigger=present missing_ids=0` before exiting 0):
   ```sql
   SELECT name FROM pragma_table_info('management_tokens')
    WHERE name IN ('id','scopes','expires_at','last_used_at'); -- 4 rows
   SELECT name FROM sqlite_master WHERE type='index'
    AND name IN ('idx_mgmt_tokens_id','idx_mgmt_tokens_owner'); -- 2 rows
   SELECT name FROM sqlite_master WHERE type='trigger'
    AND name='trg_mgmt_tokens_id'; -- 1 row
   SELECT COUNT(*) AS missing_ids FROM management_tokens WHERE id IS NULL; -- 0
   ```
4. Read-only schema preflight: `bun workers/auth/scripts/schema-preflight.ts` must report `schema_diff=none`,
   `mgmt_token_missing_ids=0` and `mgmt_token_id_trigger=present`.
   Optionally inspect existing rows (never print secrets — only hashes exist): verify old integrations still have
   `expires_at IS NULL` and will show as legacy in the UI.
5. Deploy the Auth worker through the normal gate/deploy path (`bash infra/cloudflare/deploy-auth.sh` after preflight).
6. Post-deploy check: run `bun workers/auth/scripts/schema-preflight.ts` again and confirm `schema_diff=none`,
   `mgmt_token_missing_ids=0`, `mgmt_token_id_trigger=present`, plus
   `SELECT COUNT(*) AS missing_ids FROM management_tokens WHERE id IS NULL; -- 0` via `turso db shell` (or any local
   libSQL client; without Turso CLI, `bun workers/auth/scripts/apply-management-tokens.ts` dry run reports
   `already applied ... missing_ids=0`).
   Then verify `/account#management-tokens` lists tokens, shows legacy warnings for old ones, and can create/revoke one.
   No production migration or deploy is performed by this branch.

**Rollback:** Old code ignores `expires_at` and `scopes`; the old UI has no token list, revoke or lifecycle controls
but still exposes `POST /api/dev/tokens` and the one-click "generate management token" UI, so it can mint new
non-expiring default-scope legacy tokens. Simply redeploying it would make expired/finite-lifetime tokens valid again
and let unscoped rows bypass the `clients:write` check, while lifecycle controls (names, required expiry, scope
display, list, individual revoke, revoke-all, last-used) disappear from the dashboard. Do not silently weaken
expiration or scopes. Do not drop the columns/indexes/trigger while new-format tokens may exist.

Preferred rollback: deploy a compatible Worker/hotfix that still enforces `expires_at` and `scopes` with the additive
schema in place. Only if you must redeploy a pre-migration Auth worker, follow this procedure:

1. While the new worker is still deployed, check whether any unrevoked token depends on finite lifetime or scope
   enforcement (the old worker would ignore both):
   ```sql
   SELECT COUNT(*) AS affected
     FROM management_tokens
    WHERE revoked_at IS NULL
      AND (expires_at IS NOT NULL OR scopes IS NULL OR scopes <> '["clients:write"]');
   ```
2. If `affected > 0`, revoke **ALL** currently unrevoked tokens before redeploying the old worker (use the UI/API or
   SQL; the old worker cannot list/revoke them and would accept expired/finite-lifetime tokens and bypass scopes):
   ```sql
   UPDATE management_tokens SET revoked_at = datetime('now') WHERE revoked_at IS NULL;
   SELECT COUNT(*) AS unrevoked FROM management_tokens WHERE revoked_at IS NULL; -- expect 0 (STOP if > 0)
   ```
   Do not proceed while `unrevoked > 0`; tokens must be recreated after re-upgrading (choose the compatible hotfix if
   all integrations must stay live). If `affected = 0`, only non-expiring default-scope legacy rows remain and old
   code keeps equivalent enforcement.
3. Redeploy the previous Auth worker. The added columns/indexes/trigger stay; old code ignores them. During rollback
   the old worker may insert rows without `id`/`expires_at`; the trigger fills `id`, and `scopes` defaults to
   `["clients:write"]`. These rows show as legacy after re-upgrade.
4. Before re-upgrading, remediate any NULL ids and ensure the columns/indexes/trigger are present. Run
   `bun workers/auth/scripts/apply-management-tokens.ts --apply` (safe to re-run; it skips existing columns and
   recreates missing indexes/trigger/backfill). If using `turso db shell` instead:
   ```sql
   UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE id IS NULL;
   CREATE TRIGGER IF NOT EXISTS trg_mgmt_tokens_id
   AFTER INSERT ON management_tokens
   WHEN NEW.id IS NULL
   BEGIN
     UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE token_hash = NEW.token_hash;
   END;
   ```
   Then verify `SELECT COUNT(*) AS missing_ids FROM management_tokens WHERE id IS NULL; -- 0`, run
   `bun workers/auth/scripts/schema-preflight.ts` (`schema_diff=none`, `mgmt_token_missing_ids=0`,
   `mgmt_token_id_trigger=present`), and only then deploy the new worker. If the migration was never applied at all,
   apply the full migration first (`apply-management-tokens.ts --apply`, or the full
   `schema-management-tokens.sql` file once via `turso db shell`) instead of this remediation snippet.
5. Legacy rows with `expires_at IS NULL` remain non-expiring and are explicitly flagged in the new UI; revoke and
   replace them when convenient.

## Tests / evidence

- `workers/auth/test/management-tokens.test.ts`: validation, hash-only storage, expiry/scopes, throttled last-used,
  list without secret/hash, individual/all revocation, legacy compatibility, account deletion cleanup, migration file
  and schema diff.
- `workers/auth/test/management-tokens-migration.test.ts`: local libSQL rehearsal of
  `workers/auth/scripts/apply-management-tokens.ts`: dry run leaves schema untouched, legacy row migration keeps
  tokens valid, old-worker inserts get trigger ids, partial application succeeds, re-run is idempotent, missing base
  table stops, postcondition failure exits nonzero, and `schema-preflight.ts` expects
  `schema_diff=none`, `mgmt_token_missing_ids=0`, `mgmt_token_id_trigger=present` afterwards.
- `workers/auth/scripts/apply-management-tokens.ts`: owner-run safe fallback when the Turso CLI is unavailable
  (dry-run by default; idempotent/interruption-safe `--apply`; verifies columns/indexes/trigger/ids; never drops).
- `workers/auth/test/management-tokens.http.test.ts`: session/CSRF auth, rate limits, security headers, management API
  auth/scope/expiry, last-used throttle, revocation, legacy rows, audit events/secrets.
- `workers/auth/test/delete-account-atomic.test.ts`, `delete-account-race.test.ts`, `accounts.test.ts`: deletion cleanup.
- `workers/auth/test/housekeeping.test.ts`: expiry/revocation cleanup while keeping legacy tokens.
- `apps/auth-web/src/components/ManagementTokens.test.tsx`, `AccountSettings.test.tsx`, `authApi.test.ts`: account UI
  list/create/show-once/copy/hide/revoke/revoke-all confirmation, errors/loading/sign-out, expiry/legacy/a11y labels and
  API payloads.

## Residual limits

- Revocation of management tokens has no propagation delay (checked against the DB on every Management API call).
- Token scope catalog currently has a single scope (`clients:write`) because that is the whole Management API surface;
  future scopes should be added to `MANAGEMENT_SCOPES` and enforced per route.
- The expiry allowlist is fixed to 30/90/180/365 days; adding longer or custom expiry needs a validation/UI update.
