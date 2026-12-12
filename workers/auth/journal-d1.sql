-- D1 database `meowerse-auth-journal` (bound ONLY to the Auth worker as JOURNAL_DB). Owner creates + applies it; NOT applied by the build:
--   bunx wrangler d1 create meowerse-auth-journal
--   bunx wrangler d1 execute meowerse-auth-journal --remote --file workers/auth/journal-d1.sql
-- Additive and idempotent. Records are CIPHERTEXT (AES-256-GCM; AAD = id|seq|at|kind|kid) plus enum metadata; no credential material.

CREATE TABLE IF NOT EXISTS journal (
  id   TEXT PRIMARY KEY,           -- the Turso journal_pending.id: INSERT OR IGNORE makes every copy idempotent
  seq  INTEGER NOT NULL,           -- Turso commit-order sequence (NOT unique: a restored Auth DB must not make a copy collide silently)
  at   INTEGER NOT NULL,           -- epoch SECONDS of the change
  kind TEXT NOT NULL,
  kid  TEXT NOT NULL,              -- key version
  iv   TEXT NOT NULL,              -- base64url, 12 random bytes
  ct   TEXT NOT NULL               -- base64url AES-256-GCM(JSON body) incl. tag
);
CREATE INDEX IF NOT EXISTS idx_journal_seq ON journal(seq);
CREATE INDEX IF NOT EXISTS idx_journal_at ON journal(at);

-- Checkpoint (monotone MAX upserts only):
--   complete_seq     every seq in (floor_seq, complete_seq] is present in `journal` (checked before it advanced)
--   complete_through epoch s: every change committed before this time has seq <= complete_seq
--   floor_seq        OWNER-SET after an incident signed off a lost window (runbook): the checkpoint proof restarts above it
CREATE TABLE IF NOT EXISTS journal_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
