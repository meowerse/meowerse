# Lifecycle events (Auth outbox) — operator runbook

Auth tells registered relying parties when sessions end (OIDC back-channel logout) and when an account is deleted
(RISC account-purged). Everything is behind `LIFECYCLE_EVENTS` (wrangler var, default `"0"`). Spec:
`meowverse-design/2026-11-26-wp3-account-lifecycle-spec.md`.

## Deploy order (production runs with SKIP_MIGRATIONS=1)

The new code READS `refresh_tokens.revoked_at` on every refresh, even with the flag off. Apply the one-shot DDL
BEFORE deploying (the full statement list is the PROD ONE-SHOT comment in `workers/auth/src/db.ts`):

1. Run the ALTER on its own. A "duplicate column name" error on a re-run is harmless and must not stop the rest:
   ```sql
   ALTER TABLE refresh_tokens ADD COLUMN revoked_at TEXT;
   ```
2. Then, as separate statements, `CREATE INDEX IF NOT EXISTS idx_oauth_codes_session ...`, and `CREATE TABLE IF NOT EXISTS`
   for `lifecycle_recipients`, `lifecycle_outbox`, `account_tombstones` (+ their indexes), copied from `db.ts`.
3. VERIFY BEFORE DEPLOYING THE WORKER: `PRAGMA table_info(refresh_tokens);` must list `revoked_at` (type TEXT). If it does
   not, stop: every refresh would fail.
4. Deploy the worker (flag still `"0"`). Cron `*/5 * * * *` is a no-op while the flag is off.
5. Only the owner flips `LIFECYCLE_EVENTS` to `"1"` (after the Meowsenger receiver ships).

## Register a recipient (spec 4.3)

Use the guarded INSERT ... SELECT with a fresh random `verify_state` (43+ url-safe characters; `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`).
Without `verify_state` the verification event cannot be built and the recipient never verifies.

```sql
INSERT INTO lifecycle_recipients (client_id, logout_uri, events_uri, status, verify_state, created_at)
SELECT client_id, 'https://<host>/oidc/backchannel-logout', 'https://<host>/oidc/security-events', 'pending', '<random verify_state>', unixepoch()
FROM oauth_clients
WHERE client_id = '<client_id>' AND first_party = 1 AND owner_account_id = 'acct_system'
  AND client_type = 'confidential' AND deleted_at IS NULL;
```
The WHERE enforces first-party, system-owned, confidential and live. Zero rows inserted: stop and investigate.
Hosts must be on `LIFECYCLE_RECIPIENT_HOSTS`. The cron sends one verification event; the endpoint must echo the state.
Status becomes `verified` on success. Only `verified` recipients get events.

## Inspect

```sql
SELECT recipient, kind, state, count(*), min(created_at) FROM lifecycle_outbox GROUP BY 1,2,3;
SELECT event_id, attempts, last_status, last_error, next_attempt_at FROM lifecycle_outbox WHERE state IN ('pending','dead') ORDER BY created_at LIMIT 50;
```

## Requeue / resolve / disable

```sql
-- requeue a dead row (new 7-day window)
UPDATE lifecycle_outbox SET state='pending', attempts=0, next_attempt_at=unixepoch(), deadline_at=unixepoch()+604800, alerted_at=NULL, escalated_at=NULL WHERE event_id='<id>' AND state='dead';
-- stop sending to a recipient
UPDATE lifecycle_recipients SET status='disabled' WHERE client_id='<client_id>';
```

NEVER `DELETE FROM lifecycle_outbox`: a pending or dead row is the only record that a deletion still has to reach a
recipient. Delivered rows are removed by housekeeping after 30 days; dead rows are kept.

## Alerts

`OPS_ALERT_CHAT_ID` (Telegram) receives: undelivered > 24 h (once), dead (escalation repeats daily), receiver health
reports. Without it alerts are log lines (`lifecycle_alert ...`). No subject ids appear in alert text.
