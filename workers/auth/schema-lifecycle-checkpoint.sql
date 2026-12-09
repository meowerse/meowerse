-- Auth (Turso): lifecycle completion DDL (design 2026-12-09-lifecycle-completion-design.md §2.1, §2.3).
-- Production runs SKIP_MIGRATIONS=1, so this is applied BY HAND, ONCE, BEFORE deploying the Auth worker that writes it.
-- Additive and idempotent (CREATE ... IF NOT EXISTS only); safe to re-run. Nothing here drops or alters anything.
--
--   turso db shell <db> < workers/auth/schema-lifecycle-checkpoint.sql
--
-- STOP CHECK 0 (before): the three WP3 tables must already exist, otherwise apply the WP3 one-shot in src/db.ts first.
--   SELECT name FROM sqlite_master WHERE name IN ('lifecycle_recipients','lifecycle_outbox','account_tombstones');   -- expect 3 rows
--   Fewer than 3: STOP.

CREATE TABLE IF NOT EXISTS account_revocations (
  account_id     TEXT PRIMARY KEY,
  revoked_before INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acct_rev_at ON account_revocations(revoked_before);

CREATE TABLE IF NOT EXISTS rp_session_revocations (
  client_id  TEXT NOT NULL,
  session_id TEXT NOT NULL,
  revoked_at INTEGER NOT NULL,
  PRIMARY KEY (client_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_rp_sess_rev_at ON rp_session_revocations(revoked_at);

-- STOP CHECK 1 (after, BEFORE deploying the worker):
--   SELECT name FROM sqlite_master WHERE name IN ('account_revocations','rp_session_revocations','account_tombstones');   -- expect 3 rows
--   Fewer than 3: STOP. Do not deploy: password change and sign-out-everywhere would fail (their batches write the checkpoint
--   unconditionally) and so would account deletion.
-- STOP CHECK 2 (after the deploy, flags unchanged): POST /lifecycle/subject-status as the Meowsenger client (Basic auth; needs a
--   lifecycle_recipients row, any status) with the PROBE body
--     {"subs":["acct_probe00001"],"sessions":["0000000000000000000000000000000000000000000000000000000000000000"]}
--   200 = all three tables answer. 503 = a table is missing: roll the app back, re-run this file. ({"subs":[]} is NOT a valid check:
--   it touches none of the new tables and answers 200 even when they are missing.)
-- Rollback of the app deploy = previous version. The tables stay (old code ignores them).
