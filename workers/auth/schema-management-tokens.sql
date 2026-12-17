-- Auth (Turso/libSQL): management personal access token lifecycle migration.
-- Production runs SKIP_MIGRATIONS=1, so this is applied BY HAND, ONCE, BEFORE deploying the Auth worker that reads the
-- new columns. Additive and backwards compatible: existing token rows stay valid as legacy non-expiring tokens.
-- The columns are added once (a re-run stops at duplicate-column errors, which is expected). The data backfill
-- (UPDATE ... WHERE id IS NULL) and the AFTER INSERT trigger are idempotent and safe to re-run.
-- Because this file includes an idempotent data backfill (UPDATE) and a trigger, run it with `turso db shell`, not
-- apply-sql.ts (which accepts only additive DDL and refuses the whole file before running anything).
--
--   turso db shell <db> < workers/auth/schema-management-tokens.sql
--
-- STOP CHECK (before):
--   SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'management_tokens';  -- expect 1 row
--   Fewer: STOP (apply the base schema first).
--
-- Existing integrations are preserved: scopes defaults to least-privilege clients:write and expires_at stays NULL
-- (legacy non-expiring). The dashboard lists those rows explicitly flagged as legacy; no legacy token is silently
-- expired or deleted. Every row receives a public id for owner-scoped individual revocation. The trigger assigns an
-- id to rows inserted without one by the old worker between this migration and the new deploy (or after a rollback);
-- the unique index on id allows multiple NULLs, so without it old-worker rows would collide as id "" in the UI.

ALTER TABLE management_tokens ADD COLUMN id TEXT;
ALTER TABLE management_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT '["clients:write"]';
ALTER TABLE management_tokens ADD COLUMN expires_at INTEGER;
ALTER TABLE management_tokens ADD COLUMN last_used_at INTEGER;

UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_mgmt_tokens_id ON management_tokens(id);
CREATE INDEX IF NOT EXISTS idx_mgmt_tokens_owner ON management_tokens(owner_account_id, revoked_at);

CREATE TRIGGER IF NOT EXISTS trg_mgmt_tokens_id
AFTER INSERT ON management_tokens
WHEN NEW.id IS NULL
BEGIN
  UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE token_hash = NEW.token_hash;
END;

-- STOP CHECK 1 (after, BEFORE deploying the worker):
--   SELECT column FROM pragma_table_info('management_tokens')
--    WHERE column IN ('id','scopes','expires_at','last_used_at');  -- expect 4 rows
--   SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_mgmt_tokens_id','idx_mgmt_tokens_owner'); -- expect 2 rows
--   SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_mgmt_tokens_id'; -- expect 1 row
--   SELECT COUNT(*) AS missing_ids FROM management_tokens WHERE id IS NULL; -- expect 0
--   Fewer columns/indexes/trigger or missing_ids > 0: STOP; do not deploy (the worker selects/updates these columns).
-- STOP CHECK 2 (after the deploy):
--   bun workers/auth/scripts/schema-preflight.ts
--     -- expect schema_diff=none, mgmt_token_missing_ids=0, mgmt_token_id_trigger=present
--   SELECT COUNT(*) AS missing_ids FROM management_tokens WHERE id IS NULL; -- expect 0
--   Open /account as a developer: legacy tokens must appear with "legacy · never expires"; a new token must show expiry.
--
-- Rollback requires more than redeploying old code: old code ignores expires_at/scopes and the old UI has no token
-- list/revoke. Revoke expired/unscoped rows BEFORE redeploying the old worker, and (re)apply the id backfill/trigger
-- before re-upgrading. The full procedure is in docs/runbooks/management-tokens.md. The new columns/indexes/trigger
-- stay and old code ignores them; do not drop columns while any new-format token might still be in use.
