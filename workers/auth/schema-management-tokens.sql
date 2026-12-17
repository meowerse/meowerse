-- Auth (Turso/libSQL): management personal access token lifecycle migration.
-- Production runs SKIP_MIGRATIONS=1, so this is applied BY HAND, ONCE, BEFORE deploying the Auth worker that reads the
-- new columns. Additive and backwards compatible: existing token rows stay valid as legacy non-expiring tokens.
-- This raw file is NOT fully rerunnable: its ALTER TABLE statements are unconditional and stop at duplicate-column
-- errors, including after a partial apply. Prefer the idempotent, interruption-safe helper (works without the turso
-- CLI, inspects pragma_table_info before each ADD COLUMN, and is dry-run/read-only unless --apply is passed):
--
--   bun workers/auth/scripts/apply-management-tokens.ts            # dry run / read-only check
--   bun workers/auth/scripts/apply-management-tokens.ts --apply    # apply missing pieces and verify postconditions
--
-- If the turso CLI is available, this file can instead be applied once in a single shot (do NOT re-run it after a
-- partial apply; use the helper script to finish missing columns/indexes/backfill/trigger):
--
--   turso db shell <db> < workers/auth/schema-management-tokens.sql
--
-- The data backfill (UPDATE ... WHERE id IS NULL), indexes and trigger are idempotent and safe to re-run.
-- apply-sql.ts accepts only additive DDL and refuses this file (UPDATE/trigger) before running anything.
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
--   SELECT name FROM pragma_table_info('management_tokens')
--    WHERE name IN ('id','scopes','expires_at','last_used_at');  -- expect 4 rows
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
-- Rollback: do not silently weaken expiration or scopes by redeploying an old worker that ignores expires_at/scopes.
-- Preferred: deploy a compatible Worker/hotfix that still enforces both. If reverting to the old worker, first check
-- whether any unrevoked finite-lifetime or scope-enforced token exists:
--   SELECT COUNT(*) AS affected FROM management_tokens
--    WHERE revoked_at IS NULL
--      AND (expires_at IS NOT NULL OR scopes IS NULL OR scopes <> '["clients:write"]');
-- If affected > 0, revoke ALL currently unrevoked tokens before reverting (the old worker has no list/revoke and would
-- accept expired/finite-lifetime tokens and bypass scope checks):
--   UPDATE management_tokens SET revoked_at = datetime('now') WHERE revoked_at IS NULL;
--   SELECT COUNT(*) AS unrevoked FROM management_tokens WHERE revoked_at IS NULL;  -- expect 0 (STOP if > 0)
-- If affected = 0, only non-expiring default-scope legacy tokens remain and old code keeps equivalent enforcement.
-- Before re-upgrading, (re)apply the id backfill/trigger (or run apply-management-tokens.ts --apply). The new
-- columns/indexes/trigger stay and old code ignores them; never drop columns while any new-format token may exist.
-- Full procedure: docs/runbooks/management-tokens.md.
