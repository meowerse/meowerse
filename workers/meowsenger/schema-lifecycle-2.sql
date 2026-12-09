-- Lifecycle completion (design meowverse-design/2026-12-09-lifecycle-completion-design.md section 2.2).
-- MANUAL apply, additive and idempotent. NOT applied by any deploy. Order (design 2.3):
--   1. wrangler d1 execute meowsenger --remote --file schema-lifecycle.sql      (if not yet applied)
--   2. wrangler d1 execute meowsenger --remote --file schema-lifecycle-2.sql    (this file)
--   3. wrangler d1 execute meowsenger --remote --file schema-lifecycle-2-alter.sql   (the ALTER, ON ITS OWN)
--   4. VERIFY: PRAGMA table_info(lifecycle_jobs) lists parked_at, and sqlite_master lists erased_subjects,
--      rp_logout_outbox, lifecycle_job_items. If not, STOP: the new code fails closed without them.
-- Never deploy the Meowsenger code ahead of step 4. Mirrored in schema.sql.
-- Local-logout outbox to Auth (same batch as the session DELETE). ms.
CREATE TABLE IF NOT EXISTS rp_logout_outbox (
  session_id TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL, sent_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_rp_logout_due ON rp_logout_outbox(sent_at, revoked_at);
-- Per-chat work items: durable pending wipes + per-conversation failure isolation. ms.
CREATE TABLE IF NOT EXISTS lifecycle_job_items (
  job_id TEXT NOT NULL, chat_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('revalidate','erase','wipe','orphan','reapply')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, category TEXT, dead_at INTEGER,
  PRIMARY KEY (job_id, chat_id, op));
CREATE INDEX IF NOT EXISTS idx_job_items_due ON lifecycle_job_items(dead_at, next_attempt_at);
