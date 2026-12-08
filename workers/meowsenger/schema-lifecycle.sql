-- Account-lifecycle consumer (WP3 spec 8.1). One-shot, additive, idempotent:
--   wrangler d1 execute meowsenger --remote --file schema-lifecycle.sql
-- Apply BEFORE deploying code with LIFECYCLE_RECEIVER=1 (the flag is off by default and the code never
-- touches these tables while it is off). Mirrored in schema.sql.
CREATE TABLE IF NOT EXISTS lifecycle_inbox (
  jti TEXT PRIMARY KEY, kind TEXT NOT NULL, received_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);  -- ms
CREATE INDEX IF NOT EXISTS idx_lifecycle_inbox_exp ON lifecycle_inbox(expires_at);
CREATE TABLE IF NOT EXISTS erased_subjects (
  sub TEXT PRIMARY KEY, erased_at INTEGER NOT NULL, source TEXT NOT NULL CHECK (source IN ('event','reconcile')));
CREATE TABLE IF NOT EXISTS lifecycle_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('revoke','purge','reapply','orphan')),
  sub TEXT, chat_id TEXT, toe INTEGER,                   -- toe in ms (revoke only)
  phase TEXT NOT NULL DEFAULT 'A', cursor TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER, last_error TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_open_purge ON lifecycle_jobs(sub) WHERE kind = 'purge' AND done_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_open_orphan ON lifecycle_jobs(sub) WHERE kind = 'orphan' AND done_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_open ON lifecycle_jobs(done_at, updated_at);
CREATE TABLE IF NOT EXISTS lifecycle_state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
