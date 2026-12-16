# Lifecycle events (Auth outbox) — operator runbook

Auth tells registered relying parties when sessions end (OIDC back-channel logout) and when an account is deleted
(RISC account-purged). Everything is behind `LIFECYCLE_EVENTS`. **Shipped value is `"1"`** (enabled after the
owner-approved phase B2 deploy; the historical default was `"0"`, and the flag is still the rollback switch). Spec:
`meowverse-design/2026-11-26-wp3-account-lifecycle-spec.md`.

**Taking this to production (ordered phases, STOP checks, rollback, owner/agent split): [lifecycle-activation.md](lifecycle-activation.md).**
Operator tools: `workers/auth/scripts/schema-preflight.ts` (read-only prod schema/identity/post-deploy checks), `workers/auth/scripts/apply-sql.ts`
(owner-run additive DDL + `--register-recipient`, dry run unless `--apply`), `workers/meowsenger/scripts/lifecycle-ops.ts` (counts, requeue, schema).

## Always on (no flag): checkpoint, tombstone, read/report endpoints

Design: `meowverse-design/2026-12-09-lifecycle-completion-design.md` (§2.1, §3, §5). Independent of `LIFECYCLE_EVENTS`:

* **Checkpoint** `account_revocations(account_id, revoked_before)`: written in the SAME batch as every account-wide revocation
  (password change, sign-out-everywhere / "not me", deletion). `revoked_before` = the event `toe`, monotone (`MAX`). A receiver
  treats a session created at or before `(revoked_before + 60 s)` as revoked (the 60 s is a deliberate skew allowance: a session
  minted within 60 s after a revocation is also killed; one minted later stays valid). Pruned after 8 days (a Meowsenger session lives 7).
* **Tombstone** `account_tombstones`: written on EVERY deletion (it used to need the flag). Kept 400 days.
* **`POST /lifecycle/subject-status`** (extended, backward compatible) answers `gone`, `deleted_at`, `revoked_before`,
  `revoked_sessions`; **`POST /lifecycle/session-revocations`** stores a client's locally revoked session ids (idempotent, 204, 8 d).
  Both authenticate a confidential, explicitly approved, system-owned, live client with a `lifecycle_recipients` row in ANY status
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

Only the confidential, active, system-owned clients listed in `workers/auth/src/lifecycle-policy.ts` qualify.
Each needs exactly its approved production callback. Review the redirect set, allowed scopes and backend
secret custody before registration. Use the registrar for a dry run, then repeat with `--apply`.
It creates a fresh verification state without printing it and rejects mismatched endpoints on reruns.

```sh
bun workers/auth/scripts/apply-sql.ts --register-recipient mw_3r2h7kHnfV_tOLGTTND4Yw meowsenger.alxnko.dev
bun workers/auth/scripts/apply-sql.ts --register-recipient mw_1659b4776b90452887c1b7ee8992af02 quiz-lc.alxnko.dev
```

Registration grants no OAuth scopes. Both clients require ordinary consent even with a legacy
`first_party=1`. Existing grants still cover their approved scopes. Never elevate that flag to
repair a failed preflight. Check `schema-preflight.ts --client <client_id>` before activation.

Hosts must be on `LIFECYCLE_RECIPIENT_HOSTS`. The cron sends one verification event; the endpoint must echo the state.
Status becomes `verified` on success. Only `verified` recipients get events.

## Inspect

```sql
SELECT recipient, kind, state, count(*), min(created_at) FROM lifecycle_outbox GROUP BY 1,2,3;
SELECT event_id, attempts, last_status, last_error, next_attempt_at FROM lifecycle_outbox WHERE state IN ('pending','dead') ORDER BY created_at LIMIT 50;
```

## Requeue / resolve / disable

There is no HTTP requeue/resolve endpoint: these are operator DB commands (Turso credentials, never printed). Only a
`dead` row changes; `WHERE ... AND state='dead'` keeps a retry from overwriting a delivered/resolved row.

```sql
-- requeue ONE dead row (new 7-day window; clears alerts and any stale lease)
UPDATE lifecycle_outbox SET state='pending', attempts=0, next_attempt_at=unixepoch(), deadline_at=unixepoch()+604800, alerted_at=NULL, escalated_at=NULL, lease_owner=NULL, lease_until=NULL WHERE event_id='<id>' AND state='dead';
-- resolve a dead row only after confirming the receiver applied it (e.g. the sub is in Meowsenger erased_subjects)
UPDATE lifecycle_outbox SET state='resolved' WHERE event_id='<id>' AND state='dead';
-- stop sending to a recipient (events only: the recipient can still call /lifecycle/*, by design)
UPDATE lifecycle_recipients SET status='disabled' WHERE client_id='<client_id>';
```

NEVER `DELETE FROM lifecycle_outbox`: a pending or dead row is the only record that a deletion still has to reach a
recipient. Delivered rows are removed by housekeeping after 30 days; resolved rows after 37 days; dead rows are kept
until an operator acts. The requeue SQL is covered by `workers/auth/test/lifecycle.outbox.test.ts`.

## Auth database restore (Turso PITR) — break-glass merge

A point-in-time restore must not bring back what happened after the restore point R: deleted accounts, revoked sessions and
tokens, changed passwords, unlinked Telegram, revoked consents, rotated client secrets.

1. **Verify assumption A1 first** (turso CLI): a PITR restore creates a NEW database from a point in time and leaves the source
   readable. If it does not, see "Losing the source database" below.
2. Restore into a FORK. Do NOT point the worker at it yet. The source stays untouched and read-only.
3. **Freeze the source** (maintenance mode, or Turso read-only) before the FINAL dry run and keep it frozen until cut-over. Anything the
   source records between the final dry run and the cut-over is otherwise missed. Also keep Meowsenger `LIFECYCLE_RECONCILE` at
   `"0"` or `"dry"` for the whole Auth restore: accounts created after R exist only in the source and vanish from the fork, and
   Meowsenger would read them as "gone" and mass-purge them.
4. Dry run (writes nothing; prints counts per row type, never an account id; exit code is non-zero if any deletion is blocked):
   ```
   SOURCE_AUTH_TOKEN=... FORK_AUTH_TOKEN=... bun workers/auth/scripts/restore-merge.ts \
     --source <source url> --fork <fork url> --since <R, epoch seconds> --counts-out counts.json \
     --journal journal.json        # or --no-journal ONLY when no security journal was ever deployed (the script refuses to guess)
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
   ... restore-merge.ts --source <source url> --fork <fork url> --since <R> --apply --counts counts.json --journal journal.json
   ```
   With a journal the script prints `floor_seq_required=<n>`: setting `journal_meta.floor_seq` to it is a mandatory step (`security-journal.md`).
   Source wins for security state only; the fork stays the data-recovery copy. A replayed deletion runs the exact deletion
   batch (audit `account.delete_replayed`) and re-enqueues the `purge` event, which receivers handle idempotently. A partial apply needs
   a new dry run. Re-running against the merged fork BEFORE cut-over changes nothing (the plan is empty apart from the informational
   `accounts_absent_in_fork`).
6. Cut over by changing the worker's DB secrets to the fork. **Never run the merge again after cut-over**: the fork then holds newer
   logins than the frozen source and the script refuses; do not work around that (a re-run would sign everyone out). Then restore the
   Meowsenger side per its section below.

**Losing the source database is a SECURITY INCIDENT, not an accepted residual** (owner decision Q1, design 2026-12-10 section 1.6 + Addendum 7).
With the encrypted security journal (`docs/runbooks/security-journal.md`) the restore is `workers/auth/scripts/journal-restore.ts --journal-only`:
it REFUSES (exit 1, nothing written) unless the journal proves completeness (checkpoint within 15 min of the loss and contiguous seqs), and it
always applies the global invalidation and deletes every OAuth client SECRET (registrations, ownership and redirect URIs are kept). Full
procedure, key handling and the incident flag: `security-journal.md` "Restore". When the source IS readable, pass `--journal <export.json>` to
`restore-merge.ts`: any journaled change the source does not reflect (wrong or corrupt source) aborts with `journal_unmatched` before anything is written.

Before the journal is deployed and proven (Phase J), or when it reports a gap and the owner declares an incident, do it by hand:

1. Restore the fork. Do NOT reopen access yet.
2. Global invalidation by hand-run SQL on the fork: every `sessions.revoked_at = now`; delete all `refresh_tokens`; revoke all
   `access_tokens`; delete `oauth_codes`, `login_requests`, `login_tickets`, `login_ticket_ctx`, `account_delete_confirmations`;
   revoke all `management_tokens`; delete all `oauth_client_secrets` (**owner decision, Addendum 7**: restoring without the original
   Auth DB revokes and rotates uncertain OAuth client secrets while keeping registrations, ownership and redirect config; system
   clients are re-provisioned by the owner, third-party owners rotate via the dashboard).
3. Re-delete the accounts known to be deleted since R, from support records and from Meowsenger `erased_subjects`.
4. Disable the password of every account with a known password change since R.
5. Keep public access closed. Set and deploy the Meowsenger restore gate variable, then cut Auth over to the fork.
   The owner must reissue distinct secrets for every live confidential system client, including Meowsenger and MeowQuiz
   (`wrangler secret put OIDC_CLIENT_SECRET` on each corresponding Worker).
6. Arm the Meowsenger restore gate with NO D1 restore and NO `drained_at` (invalidate all sessions). Set `restored_to` to R in ms.
   Wait for `phase` to reach `done` before testing sign-in. The gate returns HTTP 503 on login and callback requests during reconciliation.
7. Verify sign-in, code exchange and refresh for each client through maintenance access. Reopen public access only after all checks pass.

## Alerts

`OPS_ALERT_CHAT_ID` (Telegram) receives: undelivered > 24 h (once), dead (escalation repeats daily), receiver health
reports, and (new) once a day when a receiver reports parked jobs / dead items (counts and categories only, `lifecycle_alert receiver_parked`).
Without it alerts are log lines (`lifecycle_alert ...`). This repository ships `OPS_ALERT_CHAT_ID` as `""` in
`workers/auth/wrangler.jsonc`; production must set a non-empty value (and `TELEGRAM_BOT_TOKEN` must exist) for
Telegram delivery. No subject ids appear in alert text. A failed Telegram send returns false so the alert is retried
on the next run (the daily receiver-health buckets release their rate-limit slot).

Security-journal alerts (run whatever `LIFECYCLE_EVENTS` says; at most one per kind per day; counts only): `journal_lag pending=<n>` (oldest pending row
> 30 min), `journal_stalled state=<failed|unconfigured>` (D1 or key unusable), `journal_gap missing=<n>` (D1 lacks a seq the checkpoint would
cover), `journal_seq_regressed` (Auth's seq counter is below the checkpoint: a restore without the bump). See `security-journal.md`.

# Meowsenger receiver (consumer) — operator runbook

Code: `workers/meowsenger/src/lifecycle.ts` (jobs, gate, reporting), `src/erased.ts` (guards). Design:
`meowverse-design/2026-12-09-lifecycle-completion-design.md` (sections 4 and 6). **Enforcement is not a flag.** The erased-login
refusal, the guards on every membership / push / join-request insert, the report of local logouts to Auth and the restore gate
run whatever `LIFECYCLE_RECEIVER` says. Only ingestion, the job runner and the hourly health ping need the flag.

| Flag (`workers/meowsenger/wrangler.jsonc`) | Values | Effect |
|---|---|---|
| `LIFECYCLE_RECEIVER` | `"0"` / `"1"` (shipped `"1"`) | `"1"`: serve `/oidc/backchannel-logout` + `/oidc/security-events` (else 404), run the job runner, close sockets after a local logout, send the hourly health ping. **Never lifts enforcement.** |
| `LIFECYCLE_RECONCILE` | `"0"` / `"dry"` / `"1"` | hourly gone scan of 100 users against Auth `/lifecycle/subject-status` (needs only this flag). `dry` logs counts only. `"1"` purges accounts Auth reports gone (**including every account deleted before this feature: a one-time, irreversible mass purge; review the `dry` counts first**). The restore gate never content-purges those. |
| `LIFECYCLE_ORPHAN_CLEANUP` | `"0"` / `"dry"` / `"1"` | DESTRUCTIVE, separate slice: after a purge finishes, visit every room and tombstone the sub's messages in rooms it left earlier. `dry` counts rows only |
| `LIFECYCLE_RESTORE_GATE` | `""` (default) / `rg_<yyyymmddhhmm>` | restore gate (below). Use a FRESH id per restore. |

## Deploy order (never deploy code ahead of the DDL)

The new guards read `erased_subjects` on every login and insert and FAIL CLOSED without it. From a database that never had the
lifecycle schema, all of it is manual:

1. `wrangler d1 execute meowsenger --remote --file schema-lifecycle.sql` (if not yet applied; additive, idempotent).
2. `wrangler d1 execute meowsenger --remote --file schema-lifecycle-2.sql` (`rp_logout_outbox`, `lifecycle_job_items`).
3. On its own: `wrangler d1 execute meowsenger --remote --file schema-lifecycle-2-alter.sql` (`ALTER TABLE lifecycle_jobs ADD COLUMN parked_at`). "duplicate column name" on a re-run is harmless.
4. VERIFY: `PRAGMA table_info(lifecycle_jobs);` lists `parked_at`, and `SELECT name FROM sqlite_master WHERE name IN ('erased_subjects','rp_logout_outbox','lifecycle_job_items');` returns 3 rows. Otherwise STOP.
5. Deploy with every flag at its current value and the gate var empty. Sign-in works; `POST /auth/logout` writes one `rp_logout_outbox` row, which the 5-minute cron sends to Auth.
6. Auth must already run the matching Auth PR (checkpoint tables, `/lifecycle/session-revocations`, extended `/lifecycle/subject-status`).
   **Register the Meowsenger recipient row at Auth NOW, as `pending`, independent of `LIFECYCLE_RECEIVER`** (SQL in "Register a recipient"
   above). Auth's check for `session-revocations` and `subject-status` needs a recipient row in ANY status. Without it the logout
   report answers 401 (the cron logs `rp_logout_report_failed 401` and keeps the rows for 8 days) and the restore gate gets
   `auth_rejected` and stays closed. A `pending` row is safe early: Auth delivers events only to `verified` recipients, and verification
   runs only while Auth `LIFECYCLE_EVENTS="1"`.
7. Owner turns `LIFECYCLE_RECEIVER` to `"1"` (the endpoints must answer before Auth can verify the recipient), then `LIFECYCLE_RECONCILE="dry"`.
8. Owner flips `LIFECYCLE_RECONCILE="1"` after reading the `reconcile_dry checked=<n> gone=<m>` counts, and `LIFECYCLE_ORPHAN_CLEANUP` last (`dry` first).

**Rollback.** An app rollback restores the previous version; the schema stays (old code ignores unknown tables and columns).
Setting `LIFECYCLE_RECEIVER` back to `"0"` stops ingestion (404), pauses open jobs (they resume when it is turned on again; every
step is idempotent) and stops the health ping, but erased accounts stay refused. To stop events at the source, disable the
recipient in Auth (`UPDATE lifecycle_recipients SET status='disabled' ...`): the restore gate and the logout report keep working
for a disabled recipient. **Exception:** an app rollback to code from BEFORE this change puts enforcement behind
`LIFECYCLE_RECEIVER` again; keep it `"1"` if it was on.

## Restore gate (D1 Time Travel restore)

A Time Travel restore is IN PLACE: sessions and push rows come back, and so do deletions and logouts that were delivered after the
restore point R. The gate closes Meowsenger until it has reconciled them against Auth (account-wide checkpoint, tombstones,
reported local logouts).

1. Set `LIFECYCLE_RESTORE_GATE` to a fresh id (`rg_202612091200`) and deploy BEFORE restoring. Every authenticated route, login
   and callback now answers `503 {"error":"restore_reconciling"}` with `Retry-After: 60`. `/health`, `/oidc/*`, `/.well-known/*`
   and static assets stay up; the server-to-server receivers keep working.
2. Restore: `wrangler d1 time-travel restore meowsenger --timestamp <R>`. Note R in epoch **milliseconds**.
3. THEN arm the gate (an arming row written before the restore is erased by it; the gate stays closed and logs
   `restore_gate_unarmed` hourly). Without `drained_at` the gate signs out EVERY restored session (see "logout-report drain proof"
   below); add `"drained_at":<D>` only with a valid proof:
   ```sql
   INSERT INTO lifecycle_state (k, v) VALUES ('restore_gate:rg_202612091200',
     '{"phase":"S","cursor":"","restored_to":<R in ms>[,"drained_at":<D in ms>],"checked":0,"sessions_deleted":0,"push_deleted":0,"repurged_subs":0,"denied_subs":0,"failures":0}');
   ```
4. The 5-minute cron walks sessions (S), push subscriptions (P), the `users` table (U: an account deleted after R can come back with a user row and memberships but no session or push row) and resurrected erasures (E), at most 6 Auth calls of 100 per run.
   With a valid `drained_at` a session is deleted when its account is gone at Auth, was created at or before `revoked_before + 60 s`, or was reported
   logged out. A sub deleted AFTER R (tombstone `deleted_at * 1000 > R`) is fully re-purged even with `LIFECYCLE_RECONCILE="0"`
   (`repurged_subs`). A gone sub with no tombstone, or one at or before R, is only denied (`denied_subs`): content purge of
   historical deletions waits for `LIFECYCLE_RECONCILE="1"`. The re-purge jobs need `LIFECYCLE_RECEIVER="1"`; the denial itself does not.
5. Progress: `SELECT v FROM lifecycle_state WHERE k = 'restore_gate:<id>';` (`phase` S, P, E, `done`). Log line
   `restore_gate_done checked= sessions_deleted= push_deleted= repurged= denied= mode=<precise|all>`. When `phase` is `done` the gate opens; clear the
   var at your leisure with a later deploy.
6. Auth unreachable, rate-limited or answering garbage: the gate stays closed and logs `restore_gate_blocked <auth_unavailable|auth_rejected|shape>`
   (fail closed). A recipient row in ANY status (including `disabled`) is enough for Auth to answer. Break-glass, owner only: clear the
   var (the deploy is the audit trail); sessions of accounts deleted after R are then valid again until reconciled by hand.
7. A restored Conversation DO still needs the `reapply` job per chat (below).

## Restore gate: logout-report drain proof (C3, 2026-12-10)

A local logout is reported to Auth right after it happens (inline, off the response path; the `rp_logout_outbox` row is the durable
retry, the cron resends). A D1 restore can still roll back an unsent row, which would bring that session back. So the gate's session
phase (S) now **signs out every restored session by default** (it still asks Auth about each page, so gone subs are classified and
re-purged as before). The precise per-session rules apply only when the arming row carries a valid proof:

1. The gate deploy (step 1 above) is live. CONFIRM it first: `POST /auth/logout` (with an allowed Origin) must answer
   **503 `restore_reconciling`** on the new deploy. Only then is the outbox guaranteed to only shrink; read `unsent` before this and
   a logout can still land afterwards.
2. `SELECT COUNT(*), SUM(sent_at IS NULL) AS unsent FROM rp_logout_outbox;` shows `unsent = 0`. Unsent rows older than 8 days still count
   until the next cron prune deletes them (they are no longer sent); wait for the prune or treat them as unsent.
3. Note that read time in epoch ms as `<D>`. Then restore (step 2).
4. Arm with `"drained_at":<D>` added to the arming JSON (step 3).

`drained_at` is honoured only if it is a number with `R <= drained_at <= now + 60 s`; absent, non-numeric, before R or in the future
(clock skew) counts as no proof. The proof is **void if Auth's own database is restored after `<D>` was read**
(reports Auth held may be gone): then omit `drained_at`. It also relies on the outbox TTL (8 d) outliving a session (7 d). If D1 or Auth was unreadable at step 2, omit it: every Meowsenger session ends and users sign in again
through their Auth SSO session. The done line ends with `mode=precise` or `mode=all`.

## Requeue a parked job

A chat that keeps failing is retried with backoff (5 min doubling to a 6 h cap, 14 attempts, about 2 days), then its item is dead and
the job is PARKED (out of the claim set, reported by the hourly health ping, one Auth alert a day, log
`lifecycle_job_parked kind phase category`). Erasure stays incomplete until you act: a job with dead items is never reported done.

Counts of pending / parked / completed (read-only, no subject ids):

```
bun workers/meowsenger/scripts/lifecycle-ops.ts counts
```

Prints `pending_jobs` (open, not parked, by kind/phase), `parked_jobs`, `dead_items` (by op/category), `live_items`, `completed`
(last 24 h / 30 d), `erased_subjects`, `outbox` (total/unsent). `absent` means the table does not exist yet. Find a parked job id with the
SQL below (the id is not secret), then requeue it:

```
bun workers/meowsenger/scripts/lifecycle-ops.ts requeue job_<22 base64url|32 hex>
```

It requires Cloudflare credentials for wrangler (every D1 call uses `--remote`), refuses a malformed id, an unknown job, a
done job, and a job that is neither parked nor has dead items; it runs the two UPDATEs below in ONE remote command and
prints `before:` / `after:` (`parked`, `done`, `dead_items`). It clears the parked state, attempts, any stale lease
owner/lease and `last_error` on the job, and resets every item of that job. SQL fallback (only if the script cannot be used; add `--remote`):

```sql
SELECT j.id, j.kind, j.phase, j.last_error, i.chat_id, i.op, i.attempts, i.category FROM lifecycle_jobs j
  LEFT JOIN lifecycle_job_items i ON i.job_id = j.id WHERE j.parked_at IS NOT NULL AND j.done_at IS NULL;
UPDATE lifecycle_job_items SET dead_at = NULL, attempts = 0, next_attempt_at = unixepoch() * 1000 WHERE job_id = '<id>';
UPDATE lifecycle_jobs SET parked_at = NULL, attempts = 0, lease_owner = NULL, lease_until = NULL, last_error = NULL WHERE id = '<id>';
```

## Inspect (no subjects in logs; use SQL)

```sql
SELECT kind, phase, COUNT(*), MIN(created_at) FROM lifecycle_jobs WHERE done_at IS NULL GROUP BY 1,2;
SELECT op, category, COUNT(*), SUM(dead_at IS NOT NULL) AS dead FROM lifecycle_job_items GROUP BY 1,2;
SELECT COUNT(*) FROM erased_subjects;
SELECT COUNT(*), SUM(sent_at IS NULL) AS unsent FROM rp_logout_outbox;
```
Log lines: `bcl_reject <code>`, `set_reject <code>`, `lifecycle_logout sessions=<n> push=<n>`, `lifecycle_purge_done ms=<t>`,
`lifecycle_job_parked kind phase category`, `lifecycle_item_dead op category`, `reconcile[_dry] checked= gone=`,
`reconcile_failed <status>`, `orphan_dry|orphan_run chats= rows=`, `rp_logout_report_failed <status>`, `health_failed <status>`,
`restore_gate_unarmed|restore_gate_blocked <category>|restore_gate_bad_state|restore_gate_done ...`.

## Restore repair (non-destructive SQL)

* Meowsenger D1 restored: use the restore gate above. It replaces the old "OPEN: owner decision" item: Auth now keeps the
  account-wide checkpoint and the reported local logouts. The former residual (a local logout whose report to Auth had not got through
  before the restore resurrecting that session) is closed: without a valid `drained_at` proof the gate signs out EVERY restored session
  (see "logout-report drain proof"; read the proof with `workers/meowsenger/scripts/lifecycle-ops.ts drain-status`, see
  `docs/runbooks/lifecycle-activation.md`).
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

* The cron (every 5 min) is split: prune, the logout report and the restore gate always run; the job runner and the hourly health ping need `LIFECYCLE_RECEIVER="1"`; the gone scan needs `LIFECYCLE_RECONCILE`.
* Jobs work per chat. One failing room no longer blocks the rooms after it; it becomes an item with backoff and, after about 2 days, parks the job (see above). It is never silently dropped.
* An empty room is decided in ONE D1 batch (abort if anyone else is a member now, delete its rows, queue a durable wipe), then the Durable Object is wiped from the queued item. A DM reopen or invite join racing the decision either wins (the batch aborts and the room is kept) or finds the room gone.
* After a purge, messages in surviving rooms keep their bodies; the sender becomes `del_<12 chars>`, a different id per room, shown as "Deleted account". Reactions and send-dedupe rows are deleted. A room nobody remains in is deleted with its message log (direct chats too).
* Future attachment features must delete a purged sender's objects in surviving rooms (spec 8.3).
* Plain "log out" at Auth does not propagate (no `sid` binding); only account-wide revocations (password change, sign out everywhere, "not me", deletion) do. Meowsenger's OWN local logouts are reported to Auth (`/lifecycle/session-revocations`) so a restore can replay them.

### Updating and restoring registrations

Use only the production callback from the policy in each system client. Move loopback
to a separate development client. Replace the retired MeowQuiz staging callback and
remove the legacy Meowsenger and loopback callbacks in a single guarded transaction.
Do not remove grants or rotate secrets during this change.

Before restore, check each service with the registrar dry run and preflight. Resolve
`restore_recipient_ineligible`, `restore_recipient_missing` or `restore_recipient_mismatch`
on the isolated fork before cutover. Confirm each callback, receiver pair and delivery
status against the live inventory. Never promote an unverified receiver to make a restore
pass. With only the journal, compare the fork against the independent service inventory,
including any registration created after the backup. Repeat the dry run after repairs.
