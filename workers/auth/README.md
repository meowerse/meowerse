# @meowerse/auth-worker — "Auth with Meowerse" OIDC identity provider

A standards OAuth 2.0 / OpenID Connect authorization server on Cloudflare
Workers + Turso. Mirrors `workers/api` (thin DI router, `ensureSchema`
memoization, `constantTimeEqual`, exact-origin credentialed CORS). Free-tier.

Issuer + UI: `https://auth.alxnko.dev` — ONE Worker serves the Astro UI (static
assets) AND all OIDC/API routes ([apps/auth-web](../../apps/auth-web) is folded in via
the `ASSETS` binding). Design spec:
[docs/superpowers/specs/2026-06-25-meowerse-auth-design.md](../../docs/superpowers/specs/2026-06-25-meowerse-auth-design.md).

## Endpoints (slice 1)

| Method | Path | Purpose |
|---|---|---|
| GET | `/.well-known/openid-configuration` | discovery (edge-cached) |
| GET | `/jwks` | ES256 public keys (edge-cached) |
| GET/POST | `/authorize` | state-preserving authorization request |
| GET | `/authorize/pending` | pending request, for the consent UI |
| POST | `/signup` · `/login` · `/consent` | account + consent flow (JSON) |
| POST | `/token` | `authorization_code` + PKCE exchange |
| GET/POST | `/userinfo` | scoped claims (access_token only) |
| GET | `/logout` | server-side session revoke |
| POST | `/token/revoke` · `/token/introspect` | RFC 7009 / 7662 (503 + Retry-After when the store is unavailable) |
| POST | `/api/account/sessions/revoke-all` | sign out everywhere else (session + csrf; rate limited 5/h) |
| GET | `/api/dev/tokens` | list active management tokens (no secret/hash; name, expiry, scope, last-used; session auth; rate limited) |
| POST | `/api/dev/tokens` | create a management token (session + csrf; name, expiry 30/90/180/365 days, scope `clients:write`; secret returned once; hash stored; rate limited 20/h) |
| POST | `/api/dev/tokens/revoke` | revoke one owned management token (session + csrf; rate limited 60/h) |
| POST | `/api/dev/tokens/revoke-all` | revoke every management token for the owner (session + csrf; rate limited 10/h) |
| PUT/POST | `/mgmt/v1/clients` | idempotent client upsert by name (Bearer management token needing `clients:write`; per-IP + per-owner rate limit; updates throttled `last_used_at`) |
| POST | `/lifecycle/subject-status` | gone subs, tombstone time, revocation checkpoint and reported RP-session revocations for lifecycle recipients in any status (Basic auth) |
| POST | `/lifecycle/session-revocations` | a lifecycle client reports its locally revoked session ids (Basic auth, 204) |

Management tokens are also managed in the account settings UI (`/account#management-tokens`): create with a name and expiry, copy the secret once, list active tokens (expiring and legacy), revoke one or all, and see last-used metadata. Tokens are owner-scoped, hash-only at rest (SHA-256 `token_hash`), expire automatically, and carry the least-privilege `clients:write` scope. Existing pre-migration tokens stay valid with `expires_at NULL` and are shown as **legacy · never expires** until the owner revokes and replaces them.

## Secrets (set once, never committed)

```bash
cd workers/auth
bun scripts/gen-signing-key.mjs | bunx wrangler secret put AUTH_SIGNING_KEYS
bunx wrangler secret put STATE_SECRET        # any long random string
bunx wrangler secret put JOURNAL_KEY         # <kid>:<base64url 32-byte key>, generate offline
bunx wrangler secret put DATABASE_URL        # same Turso DB as workers/api
bunx wrangler secret put DATABASE_AUTH_TOKEN
```

`STATE_SECRET` and `JOURNAL_KEY` are REQUIRED (`STATE_SECRET` fails closed without it unless `AUTH_DEV=1`, local dev only;
without `JOURNAL_KEY` the security journal cannot write). `infra/cloudflare/preflight-auth.sh` checks
(`wrangler secret list`, names only) that both exist before deploying, and that `workers/auth/wrangler.jsonc` carries
the real `meowerse-auth-journal` D1 `database_id`, not the placeholder.

Local dev: copy `.dev.vars.example` → `.dev.vars` (gitignored) and fill in; keep `AUTH_DEV="1"` there (it is what
trusts `http://localhost:4321` and loopback origins; production `CORS_ORIGINS` no longer lists localhost).

`BRAND_OWNER_ACCOUNT_IDS` (var, comma-separated account ids; empty by default): accounts allowed to register
client display names that match protected meowerse brand names (in addition to `acct_system`).

## Management-token migration (owner-run, before deploy)

Production runs with `SKIP_MIGRATIONS=1`, so apply the additive migration once before deploying a worker that uses
its new columns. It adds `id`, `scopes`, `expires_at` and `last_used_at`, assigns public ids to existing rows, adds
the `trg_mgmt_tokens_id` AFTER INSERT trigger (so old-worker inserts without an id during rollout/rollback get one),
and leaves existing tokens non-expiring (`expires_at NULL`) with `clients:write` scope so current integrations keep
working and are explicitly surfaced as legacy in the UI. The raw SQL file is additive but **not fully rerunnable**:
its `ALTER TABLE ... ADD COLUMN` statements are unconditional and stop at duplicate-column errors, including after a
partial apply. `apply-sql.ts` accepts only additive DDL and refuses the file (it includes an `UPDATE` backfill and
trigger).

Safe fallback when the Turso CLI is unavailable (idempotent, interruption-safe, dry-run/read-only by default; uses
the same `DATABASE_URL` / `DATABASE_AUTH_TOKEN` env names as `schema-preflight.ts` and never logs them):

```bash
bun workers/auth/scripts/apply-management-tokens.ts            # dry run / read-only check
bun workers/auth/scripts/apply-management-tokens.ts --apply    # add missing columns/backfill/indexes/trigger + verify
bun workers/auth/scripts/schema-preflight.ts   # expect schema_diff=none, mgmt_token_missing_ids=0, mgmt_token_id_trigger=present
```

`--apply` inspects `pragma_table_info('management_tokens')` before each `ADD COLUMN`, skips existing columns (so a
partial apply can be finished), backfills NULL ids, creates both indexes and the trigger `IF NOT EXISTS`, verifies
4 columns / 2 indexes / trigger / `missing_ids=0`, exits nonzero with a clear message on failure, and never drops
anything. With the Turso CLI available, the raw file may instead be applied once in a single shot:

```bash
turso db shell <db> < workers/auth/schema-management-tokens.sql
bun workers/auth/scripts/schema-preflight.ts
```

Do not re-run the raw file after a partial apply; finish with `apply-management-tokens.ts --apply` (the SQL
remediation snippet in the runbook only backfills ids and recreates the trigger after all columns/indexes exist).
See [docs/runbooks/management-tokens.md](../../docs/runbooks/management-tokens.md) for
checks, rollback (prefer a compatible worker/hotfix preserving expiry/scopes; before reverting to an old worker, if
any finite-lifetime/scope-restricted unrevoked tokens exist, revoke ALL currently unrevoked tokens and verify 0, as
old code ignores `expires_at`/`scopes`) and API examples. Do not drop the new columns while any new-format token may
still be in use.

## Develop

```bash
bun run test     # vitest, 90% coverage gate
bun run dev      # wrangler dev
bun run deploy   # shared deploy-auth.sh: guard, preflight runner, build, deploy + record (`just deploy-auth`)
```
