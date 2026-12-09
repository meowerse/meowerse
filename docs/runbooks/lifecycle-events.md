# Lifecycle events (Auth outbox) — operator runbook

Auth tells registered relying parties when sessions end (OIDC back-channel logout) and when an account is deleted
(RISC account-purged). Everything is behind `LIFECYCLE_EVENTS` (wrangler var, default `"0"`). Spec:
`meowverse-design/2026-11-26-wp3-account-lifecycle-spec.md`.

## Always on (no flag): checkpoint, tombstone, read/report endpoints

Design: `meowverse-design/2026-12-09-lifecycle-completion-design.md` (§2.1, §3, §5). Independent of `LIFECYCLE_EVENTS`:

* **Checkpoint** `account_revocations(account_id, revoked_before)`: written in the SAME batch as every account-wide revocation
  (password change, sign-out-everywhere / "not me", deletion). `revoked_before` = the event `toe`, monotone (`MAX`). A receiver
  treats a session created at or before `(revoked_before + 60 s)` as revoked (the 60 s is a deliberate skew allowance: a session
  minted within 60 s after a revocation is also killed; one minted later stays valid). Pruned after 8 days (a Meowsenger session lives 7).
* **Tombstone** `account_tombstones`: written on EVERY deletion (it used to need the flag). Kept 400 days.
* **`POST /lifecycle/subject-status`** (extended, backward compatible) answers `gone`, `deleted_at`, `revoked_before`,
  `revoked_sessions`; **`POST /lifecycle/session-revocations`** stores a client's locally revoked session ids (idempotent, 204, 8 d).
  Both authenticate a confidential, first-party, system-owned, live client with a `lifecycle_recipients` row in ANY status
  (`pending`, `verified` or `disabled`), so disabling a recipient (the rollback below) never disables restore protection. The
  exact request/response contract is code: `packages/auth-shared/src/lifecycle-status.ts` (+ its test). Rate limits per client per hour:
  30 default, 120 for `"purpose":"restore"` bodies, 600 for session reports.
* **Restore protection exists only once the Meowsenger client has a recipient row** (section "Register a recipient").

## Deploy order (production runs with SKIP_MIGRATIONS=1)

0. **Checkpoint DDL FIRST** (new): `turso db shell <db> < workers/auth/schema-lifecycle-checkpoint.sql` (additive, idempotent, creates
   `account_revocations` and `rp_session_revocations`). Then the file's STOP CHECK 1: the `sqlite_master` query for
   `account_revocations`, `rp_session_revocations`, `account_tombstones` must return 3 rows. **If it does not, STOP and do not deploy**:
   password change, sign-out-everywhere and account deletion write the checkpoint unconditionally and would fail. After the deploy
   run STOP CHECK 2: POST the PROBE body `{"subs":["acct_probe00001"],"sessions":["<64 zeros>"]}` (exact text in the SQL file) to `/lifecycle/subject-status` as the Meowsenger client; it must return 200. (`{"subs":[]}` touches none of the new tables and cannot detect a missing one.) Rollback = previous app
   version; the tables stay.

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

Flag semantics: `LIFECYCLE_EVENTS="0"` stops enqueue, delivery, verification and outbox alerts ONLY. It never stops the checkpoint,
the tombstone or `/lifecycle/*`. There is no other Auth flag in this change; no default changed.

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
-- stop sending to a recipient (events only: the recipient can still call /lifecycle/*, by design)
UPDATE lifecycle_recipients SET status='disabled' WHERE client_id='<client_id>';
```

NEVER `DELETE FROM lifecycle_outbox`: a pending or dead row is the only record that a deletion still has to reach a
recipient. Delivered rows are removed by housekeeping after 30 days; dead rows are kept.

## Auth database restore (Turso PITR) — break-glass merge

A point-in-time restore must not bring back what happened after the restore point R: deleted accounts, revoked sessions and
tokens, changed passwords, unlinked Telegram, revoked consents, rotated client secrets.

1. **Verify assumption A1 first** (turso CLI): a PITR restore creates a NEW database from a point in time and leaves the source
   readable. If it does not, see "Residual" below.
2. Restore into a FORK. Do NOT point the worker at it yet. The source stays untouched and read-only.
3. **Freeze the source** (maintenance mode, or Turso read-only) before the FINAL dry run and keep it frozen until cut-over. Anything the
   source records between the final dry run and the cut-over is otherwise missed. Also keep Meowsenger `LIFECYCLE_RECONCILE` at
   `"0"` or `"dry"` for the whole Auth restore: accounts created after R exist only in the source and vanish from the fork, and
   Meowsenger would read them as "gone" and mass-purge them.
4. Dry run (writes nothing; prints counts per row type, never an account id; exit code is non-zero if any deletion is blocked):
   ```
   SOURCE_AUTH_TOKEN=... FORK_AUTH_TOKEN=... bun workers/auth/scripts/restore-merge.ts \
     --source <source url> --fork <fork url> --since <R, epoch seconds> --counts-out counts.json
   ```
   Read the counts.
   * `replay_blocked` > 0: a deleted account still owns an ACTIVE OAuth client in the source. Resolve that (soft-delete the client in
     the source) and re-run the dry run. A blocked deletion is never skipped silently.
   * `accounts_absent_in_fork` = accounts that exist only in the source (signed up after R). They are NOT recreated: those people
     must sign up again (or restore their rows by hand). Tell the owner the number before cut-over.
   * `account_tombstones` / `account_checkpoints_copied`: accounts created after R and deleted since; the fork learns they are deleted.
   * The script refuses (`fork_newer_than_source`, nothing written) when the fork holds a login or audit row newer than the source's
     newest: swapped `--source`/`--fork`, or a fork that already took traffic. It refuses `since_is_before_fork_data` when the fork holds
     a login later than `--since + 60 s` (wrong restore point).
5. Apply (refuses without the dry-run `counts.json` for the SAME source, fork and R, and when a fresh plan no longer matches it):
   ```
   ... restore-merge.ts --source <source url> --fork <fork url> --since <R> --apply --counts counts.json
   ```
   Source wins for security state only; the fork stays the data-recovery copy. A replayed deletion runs the exact deletion
   batch (audit `account.delete_replayed`) and re-enqueues the `purge` event, which receivers handle idempotently. A partial apply needs
   a new dry run. Re-running against the merged fork BEFORE cut-over changes nothing (the plan is empty apart from the informational
   `accounts_absent_in_fork`).
6. Cut over by changing the worker's DB secrets to the fork. **Never run the merge again after cut-over**: the fork then holds newer
   logins than the frozen source and the script refuses; do not work around that (a re-run would sign everyone out). Then restore the
   Meowsenger side per its section below.

**Residual (PROPOSED DEFAULT, pending owner confirmation; not an owner decision):** if the source database is unreadable or destroyed,
nothing outside Turso records deletions or revocations made after R. They can come back in Auth. The only fallback is Meowsenger's
`erased_subjects` (deletions only, 90 days, delivered events only), which still refuses erased subjects. The alternative is an
out-of-band ledger bound to Auth. Until the owner confirms, treat a lost source as an incident: re-delete known deleted accounts
from support records and force a global sign-out.

## Alerts

`OPS_ALERT_CHAT_ID` (Telegram) receives: undelivered > 24 h (once), dead (escalation repeats daily), receiver health
reports, and (new) once a day when a receiver reports parked jobs / dead items (counts and categories only, `lifecycle_alert receiver_parked`).
Without it alerts are log lines (`lifecycle_alert ...`). No subject ids appear in alert text.

# Meowsenger receiver (consumer) — operator runbook

Code: `workers/meowsenger/src/lifecycle.ts`. Everything is OFF by default; none of it touches the lifecycle tables while
`LIFECYCLE_RECEIVER` is `"0"`.

| Flag (`workers/meowsenger/wrangler.jsonc`) | Values | Effect |
|---|---|---|
| `LIFECYCLE_RECEIVER` | `"0"` (default) / `"1"` | `"1"`: serve `/oidc/backchannel-logout` + `/oidc/security-events` (else 404), refuse login for erased subs, run the 5-minute job cron |
| `LIFECYCLE_RECONCILE` | `"0"` / `"dry"` / `"1"` | hourly check of 100 users against Auth `/lifecycle/subject-status`. `dry` logs counts only. `"1"` purges accounts Auth reports gone (**including every account deleted before this feature: a one-time, irreversible mass purge; review the `dry` counts first**) |
| `LIFECYCLE_ORPHAN_CLEANUP` | `"0"` / `"dry"` / `"1"` | DESTRUCTIVE, separate slice: after a purge finishes, visit every room and tombstone the sub's messages in rooms it left earlier. `dry` counts rows only |

## Deploy order (never deploy code ahead of the DDL)

1. `wrangler d1 execute meowsenger --remote --file schema-lifecycle.sql` (additive, idempotent; mirrored in `schema.sql`).
2. Deploy with all flags `"0"`: no behaviour change (the cron is a no-op).
3. Owner turns `LIFECYCLE_RECEIVER` to `"1"`, registers the recipient in Auth (section above), then `LIFECYCLE_RECONCILE="dry"`.
4. Owner flips `LIFECYCLE_RECONCILE="1"` after reading the `reconcile_dry checked=<n> gone=<m>` counts, and
   `LIFECYCLE_ORPHAN_CLEANUP` last (`dry` first).

**Rollback trap:** `LIFECYCLE_RECEIVER` also gates the erased-subject login refusal and the job cron. Setting it back to `"0"`
stops the receivers (they answer 404), pauses open jobs (they resume when it is turned on again; every step is idempotent) and
lifts the refusal for deleted accounts. To stop events, roll back by disabling the recipient in Auth
(`UPDATE lifecycle_recipients SET status='disabled' ...`, section above) and leave this flag on.

## Inspect (no subjects in logs; use SQL)

```sql
SELECT kind, phase, COUNT(*), MIN(created_at) FROM lifecycle_jobs WHERE done_at IS NULL GROUP BY 1,2;
SELECT COUNT(*) FROM erased_subjects;
```
Log lines: `bcl_reject <code>`, `set_reject <code>`, `lifecycle_logout sessions=<n> push=<n>`, `lifecycle_purge_done ms=<t>`,
`lifecycle_job_stuck kind phase age_h`, `reconcile[_dry] checked= gone= resurrected=`, `reconcile_failed <status>`, `orphan_dry|orphan_run chats= rows=`.

## Restore repair (non-destructive SQL)

* Meowsenger D1 restored (**OPEN: owner decision required before activation**; needs a producer-side per-account "sessions revoked at" answer, or an explicit owner waiver): nothing replays logouts that were already delivered, so a restored `sessions` row is valid again until it expires (7 days). Deleted accounts are repaired: hourly reconcile re-purges resurrected rows and rebuilds `erased_subjects` from Auth (needs `LIFECYCLE_RECONCILE="1"`). A logout (not purge) that was delivered before the restore is NOT replayed; sessions come back until they expire (7 days).
* A Conversation DO restored from PITR: re-apply every erasure to that chat:
  ```sql
  INSERT INTO lifecycle_jobs (id, kind, chat_id, phase, created_at, updated_at)
  VALUES ('job_'||lower(hex(randomblob(16))), 'reapply', '<chat id>', 'A', unixepoch()*1000, unixepoch()*1000);
  ```
* Enqueue the orphan sweep for already-erased subs once `LIFECYCLE_ORPHAN_CLEANUP` is `dry`/`"1"`: If you flip `dry` to `1` while an orphan job is open, rooms already visited stay only counted: re-run this enqueue after the open job closes (the open-orphan unique index blocks it until then).
  ```sql
  INSERT OR IGNORE INTO lifecycle_jobs (id, kind, sub, phase, cursor, created_at, updated_at)
  SELECT 'job_'||lower(hex(randomblob(16))), 'orphan', sub, 'C', '', unixepoch()*1000, unixepoch()*1000 FROM erased_subjects;
  ```

## Behaviour to know

* A job that fails on one room retries from that room every 5 minutes and holds back the rooms after it (cursor order); `lifecycle_job_stuck` is logged after 20 attempts. It is never abandoned.
* After a purge, messages in surviving rooms keep their bodies; the sender becomes `del_<12 chars>`, a different id per room, shown as "Deleted account". Reactions and send-dedupe rows are deleted. A room nobody remains in is deleted with its message log (direct chats too).
* Future attachment features must delete a purged sender's objects in surviving rooms (spec 8.3).
* Plain "log out" at Auth does not propagate (no `sid` binding); only account-wide revocations (password change, sign out everywhere, "not me", deletion) do.
