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
`{ok,revoked}`). All responses carry no-store/security headers and hit per-account rate limits (list 120/min, create
20/h, revoke 60/h, revoke-all 10/h).

Management API: `Authorization: Bearer mgmt_...`, needing scope `clients:write`, with the existing idempotent
`PUT/POST /mgmt/v1/clients` body. Per-IP (`mgmt:<hmac>`, 120/min) and per-owner (`mgmt-api:<owner>`, 120/min) buckets
return `429` with `Retry-After`. Unauthenticated/expired/revoked tokens get `401` + `WWW-Authenticate: Bearer`;
missing scope gets `403` + `insufficient_scope`.

## Production migration (owner, before worker deploy)

Production Auth runs on Turso with `SKIP_MIGRATIONS=1`. The schema change is additive and backwards compatible:
`workers/auth/schema-management-tokens.sql` adds `id`, `scopes` (default `["clients:write"]`), `expires_at`,
`last_used_at`, backfills ids for existing rows and creates `idx_mgmt_tokens_id` / `idx_mgmt_tokens_owner`.
The file includes an idempotent `UPDATE` backfill, so `apply-sql.ts` (DDL-only) deliberately refuses it; run it with
`turso db shell` and once only (a re-run stops at duplicate-column errors; that is expected).

1. Verify the base table exists:
   `turso db shell <db> "SELECT name FROM sqlite_master WHERE type='table' AND name='management_tokens';"` (expect 1 row).
2. Apply: `turso db shell <db> < workers/auth/schema-management-tokens.sql`.
3. STOP CHECK: expect all four columns, both indexes and zero null ids:
   ```sql
   SELECT column FROM pragma_table_info('management_tokens')
    WHERE column IN ('id','scopes','expires_at','last_used_at'); -- 4 rows
   SELECT name FROM sqlite_master WHERE type='index'
    AND name IN ('idx_mgmt_tokens_id','idx_mgmt_tokens_owner'); -- 2 rows
   SELECT COUNT(*) AS missing_ids FROM management_tokens WHERE id IS NULL; -- 0
   ```
4. Read-only schema preflight: `bun workers/auth/scripts/schema-preflight.ts` must report `schema_diff=none`.
   Optionally inspect existing rows (never print secrets — only hashes exist): verify old integrations still have
   `expires_at IS NULL` and will show as legacy in the UI.
5. Deploy the Auth worker through the normal gate/deploy path (`bash infra/cloudflare/deploy-auth.sh` after preflight),
   then verify `/account#management-tokens` lists tokens, shows legacy warnings for old ones, and can create/revoke one.
   No production migration or deploy is performed by this branch.

**Rollback:** redeploy the previous Auth worker; the added columns/indexes are ignored by old code and existing tokens
keep working. Do not drop the columns while new-format tokens may exist.

## Tests / evidence

- `workers/auth/test/management-tokens.test.ts`: validation, hash-only storage, expiry/scopes, throttled last-used,
  list without secret/hash, individual/all revocation, legacy compatibility, account deletion cleanup, migration file
  and schema diff.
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
