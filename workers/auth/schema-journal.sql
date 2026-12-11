-- Auth (Turso): security-journal OUTBOX DDL (design 2026-12-10 §1.2 + Addendum 7).
-- Production runs SKIP_MIGRATIONS=1, so this is applied BY HAND (owner), ONCE, BEFORE deploying the Auth worker that writes it:
--   bun workers/auth/scripts/apply-sql.ts workers/auth/schema-journal.sql
-- Additive and idempotent (CREATE ... IF NOT EXISTS only). Nothing here drops or alters anything. NOT applied by the build.
--
-- `seq` is AUTOINCREMENT on purpose: it is assigned inside the same write transaction as the security change, so it is monotonic in
-- commit order, an aborted batch leaves no gap, and a value is never reused even after the row is deleted (sqlite_sequence keeps the
-- high-water mark). The journal checkpoint (D1 journal_meta.complete_seq) is proven against it.

CREATE TABLE IF NOT EXISTS journal_pending (
  seq      INTEGER PRIMARY KEY AUTOINCREMENT,
  id       TEXT NOT NULL UNIQUE,            -- 'jr_' + 32 hex; reused as the D1 PK => the copy is idempotent
  at       INTEGER NOT NULL,                -- epoch SECONDS, the change's own `now`
  kind     TEXT NOT NULL,
  body     TEXT NOT NULL,                   -- plaintext JSON, identifiers only (Turso already holds the same facts)
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_journal_pending_at ON journal_pending(at);

-- STOP CHECK (after, BEFORE deploying the worker):
--   SELECT name FROM sqlite_master WHERE name IN ('journal_pending','idx_journal_pending_at');   -- expect 2 rows
--   Fewer than 2: STOP. Do not deploy: password change, sign-out-everywhere, deletion, unlink, consent revoke and client delete would fail.
-- Rollback of the app deploy = previous version. The table stays (old code ignores it); pending rows are harmless.
