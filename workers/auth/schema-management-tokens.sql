-- Auth (Turso/libSQL): management personal access token lifecycle migration.
-- Production runs SKIP_MIGRATIONS=1, so this is applied BY HAND, ONCE, BEFORE deploying the Auth worker that reads the
-- new columns. Additive and backwards compatible: existing token rows stay valid as legacy non-expiring tokens.
-- Because this file includes an idempotent data backfill (UPDATE), run it with `turso db shell`, not apply-sql.ts.
--
--   turso db shell <db> < workers/auth/schema-management-tokens.sql
--
-- STOP CHECK (before):
--   SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'management_tokens';  -- expect 1 row
--   Fewer: STOP (apply the base schema first).
--
-- Existing integrations are preserved: scopes defaults to least-privilege clients:write and expires_at stays NULL
-- (legacy non-expiring). The dashboard lists those rows explicitly flagged as legacy; no legacy token is silently
-- expired or deleted. Every row receives a public id for owner-scoped individual revocation.

ALTER TABLE management_tokens ADD COLUMN id TEXT;
ALTER TABLE management_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT '["clients:write"]';
ALTER TABLE management_tokens ADD COLUMN expires_at INTEGER;
ALTER TABLE management_tokens ADD COLUMN last_used_at INTEGER;

UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_mgmt_tokens_id ON management_tokens(id);
CREATE INDEX IF NOT EXISTS idx_mgmt_tokens_owner ON management_tokens(owner_account_id, revoked_at);

-- STOP CHECK 1 (after, BEFORE deploying the worker):
--   SELECT column FROM pragma_table_info('management_tokens')
--    WHERE column IN ('id','scopes','expires_at','last_used_at');  -- expect 4 rows
--   SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_mgmt_tokens_id','idx_mgmt_tokens_owner'); -- expect 2 rows
--   SELECT COUNT(*) AS missing_ids FROM management_tokens WHERE id IS NULL; -- expect 0
--   Fewer columns/indexes or missing_ids > 0: STOP; do not deploy (the worker selects/updates these columns).
-- STOP CHECK 2 (after the deploy):
--   bun workers/auth/scripts/schema-preflight.ts   -- expect schema_diff=none
--   Open /account as a developer: legacy tokens must appear with "legacy · never expires"; a new token must show expiry.
--
-- Rollback of the app deploy = previous version. The new columns/indexes stay and old code ignores them (existing
-- tokens keep working). Do not drop columns while any new-format token might still be in use.
