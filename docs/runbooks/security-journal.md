# Security journal (encrypted, independent): operator runbook

Design: the 2026-12-10 lifecycle journal and activation design (design repo), section 1, plus owner Addendum 7 (2026-12-10): a journal that is
merely "recent" is NOT authoritative. Code: `workers/auth/src/journal*.ts`, restore `workers/auth/scripts/journal-restore.ts` (+ `--journal` in
`restore-merge.ts`). **[OWNER]** = only the owner (or an agent after an explicit "go" for that step). Never put the key in `.env` or the repo.

## What it is

* A separate D1 database `meowerse-auth-journal`, bound ONLY to the Auth Worker as `JOURNAL_DB`. Different failure domain from Turso.
* Every security change writes a `journal_pending` row in the SAME Turso batch (transactional outbox): account deleted, account-wide
  revocation, password changed, Telegram unlinked, consent revoked, client deleted, Meowsenger-reported logouts. Ids and timestamps only.
* `seq` (AUTOINCREMENT) is assigned inside that transaction: monotonic in commit order, rolled back with an aborted change, never reused.
* Copy to D1 is best effort and never awaited by a user operation (a copy right after the request, then the 5-minute cron backstop):
  AES-256-GCM, record metadata (`id|seq|at|kind|kid`) is the AAD, `INSERT OR IGNORE` on the id (idempotent), then the Turso row is deleted.
* The **checkpoint** (`journal_meta.complete_seq` + `complete_through`) advances ONLY when nothing at or below the current max seq is pending
  AND D1 holds every seq in (previous checkpoint, new checkpoint]. A hole, a seq regression or a failed write leaves it where it was.
* **Password change, logout and deletion never wait for the journal.** A journal outage makes rows pile up (alerts below); it never blocks or fails them.

## Provisioning (Phase J in `lifecycle-activation.md`) - all [OWNER]

1. `bunx wrangler d1 create meowerse-auth-journal`, then `bunx wrangler d1 execute meowerse-auth-journal --remote --file workers/auth/journal-d1.sql`.
   Put the printed `database_id` into `workers/auth/wrangler.jsonc` (`d1_databases[0].database_id`) in a PR. The
   shipped config already carries the real id (`147d9f84-ffec-4f43-ac57-e0fdadb8e322`; done in J1). `preflight-auth.sh`
   refuses to deploy while the placeholder `00000000-...` is there. Check the current Cloudflare docs for the Free-plan D1
   database-count limit and the Time Travel window before creating it (not verified by the build; see PR body).
2. Generate the key OFFLINE: `printf 'k1:%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"`. Store it in the owner's password manager FIRST, then
   `(cd workers/auth && bunx wrangler secret put JOURNAL_KEY)` and paste it. Never `.env`, never the repo, never a chat.
3. Turso outbox DDL: `bun workers/auth/scripts/apply-sql.ts workers/auth/schema-journal.sql` (additive; the live code ignores the table). Then
   `bun workers/auth/scripts/schema-preflight.ts` shows `schema_diff=none`. Once C4 is on the deployed commit, Phase 0.3 / A1 must apply this file too
   (`journal_pending`, `idx_journal_pending_at` are in `SCHEMA`; `deploy-auth.sh` refuses on any difference).
4. Deploy Auth from a clean fresh master (`deploy-auth.sh`).
5. Verify (agent, read-only): `bun workers/auth/scripts/schema-preflight.ts --journal` reports `journal_binding=ok`, `secret auth.JOURNAL_KEY present`,
   `journal_d1_schema_diff=none`, `journal_checkpoint ... age_s` <= 900 and `journal_pending=0`. Then [OWNER] T1 runs sign-out-everywhere and
   `bunx wrangler d1 execute meowerse-auth-journal --remote --command "SELECT kind, COUNT(*) FROM journal GROUP BY kind"` shows `acct_revoked >= 1`.

**Agent rule:** agents send ONLY `SELECT` to `meowerse-auth-journal` (the `.env` `CLOUDFLARE_API_TOKEN` could also write/delete there; the compensations
are this rule, D1 Time Travel, and AEAD: tampering short of deletion fails decryption at restore; a deletion inside the window now shows as a seq gap).

## Key handling and rotation

* One active key signs new records (`JOURNAL_KEY` = `<kid>:<base64url 32 bytes>`). Every record carries its `kid`.
* Rotate: generate `k2`, store it in the password manager, `wrangler secret put JOURNAL_KEY` with `k2:...`. New records use `k2`; old ones stay readable.
* **Keep every retired key in the vault for at least 31 days** (retention 30 days + 1). Restore takes `JOURNAL_KEYS=k1:...,k2:...` from the environment, pasted
  by the owner at restore time; never printed, never written. An unknown kid or a bad tag aborts the restore (no partial replay).
* Losing every copy of a key makes its records unreadable: the restore then fails closed (incident procedure below). The vault copy is the independent recovery path.

## Alerts and metrics (counts only; Telegram `OPS_ALERT_CHAT_ID` or log lines; at most one per kind per day)

| Alert | Meaning | Action |
|---|---|---|
| `journal_lag pending=<n>` | oldest pending row older than 30 min | D1 down / quota / key or binding wrong. Check `schema-preflight.ts --journal`. Operations are unaffected. |
| `journal_stalled state=failed\|unconfigured` | the cron could not write the checkpoint, or binding/key missing | same |
| `journal_gap missing=<n>` | D1 lacks seqs the checkpoint would cover (a copy was lost or a row deleted) | do NOT clear it by editing meta. Treat as incident; see `floor_seq` below. |
| `journal_checkpoint_stale age_s=<n> state=<s>` | the checkpoint is older than 15 min and the cron could not advance it (the restore would refuse) | `schema-preflight.ts --journal`, then fix the cause named by `state` (gap, regressed, failed). |
| `journal_seq_regressed` | Auth's seq counter is below the checkpoint | Auth was restored without `journal-restore.ts`/`restore-merge.ts --journal` (the seq bump). Run the restore tooling, or [OWNER] on the Auth DB: `UPDATE sqlite_sequence SET seq = MAX(seq, <highest seq in the journal>) WHERE name = 'journal_pending'` (take the value from `SELECT MAX(seq) FROM journal` on the journal D1; if the sqlite_sequence row is absent: `INSERT INTO sqlite_sequence (name, seq) VALUES ('journal_pending', <that value>)`). |

`schema-preflight.ts --journal` is the on-demand metric: checkpoint age, pending count and oldest pending age.

## Restore (break-glass) - the journal fails CLOSED

Export (agent, SELECT only, ciphertext): replace `<R-300>` with the restore point minus 300 seconds. The export is anchored on the last record BEFORE that
time, so the contiguity proof has no lower-boundary hole and a quiet period before R does not cause a false refusal.
```
bunx wrangler d1 execute meowerse-auth-journal --remote --json --command "SELECT id, seq, at, kind, kid, iv, ct FROM journal WHERE seq >= (SELECT COALESCE(MAX(seq), 0) FROM journal WHERE at < <R-300>) ORDER BY seq" > journal.json
bunx wrangler d1 execute meowerse-auth-journal --remote --json --command "SELECT k, v FROM journal_meta" > meta.json
```
**Source readable** (normal): pass `--journal journal.json` (and `JOURNAL_KEYS`) to the `restore-merge.ts` runs. The journal decision is explicit: `restore-merge.ts` exits 2 unless you
pass `--journal <export>` or `--no-journal` (only when no journal was ever deployed). `journal_unmatched` = wrong/corrupt source: STOP. The cross-check compares each record after R with the
source: tombstone present (`acct_deleted`), unlink/consent gone or re-created later, `deleted_at` set (`client_deleted`). **`acct_revoked` and `rp_session_revoked` records older than 8 days
(`REVOCATION_RETENTION_S`) are skipped**: housekeeping purges those source rows after 8 days while the journal keeps 30, so they can no longer match a healthy source. `password_changed` is not checkable.
The merge also moves the fork's seq counter above the journal's.

**Source lost** (`--journal-only`), [OWNER] pastes `JOURNAL_KEYS`, `--lost-at L` = the last moment the source is known to have accepted writes:
```
FORK_AUTH_TOKEN=... JOURNAL_KEYS=... bun workers/auth/scripts/journal-restore.ts --journal-only --fork <fork url> \
  --journal journal.json --meta meta.json --since <R> --lost-at <L> --reconcile-out reconcile.json --counts-out counts.json      # dry run: read the counts
... same + --apply --counts counts.json     # refuses without the dry-run counts file, and when a fresh plan no longer matches it
```
Both scripts print `floor_seq_required=<n>`. **MANDATORY post-restore step [OWNER], before reopening:** `bunx wrangler d1 execute meowerse-auth-journal --remote --command "INSERT INTO journal_meta (k, v) VALUES ('floor_seq', <n>) ON CONFLICT(k) DO UPDATE SET v = MAX(v, excluded.v)"`.
Without it, any hole above `complete_seq` (a record that reached D1 out of order and whose predecessor was lost) keeps the checkpoint from ever advancing (`journal_gap` / `journal_checkpoint_stale` forever).
* It **refuses** (exit 1, nothing written) with `journal_incomplete` when `complete_through < R` or `< L - 900 s` or there is no checkpoint, and with `journal_gap`
  when the exported seqs up to `complete_seq` are not contiguous or the record AT `complete_seq` is missing (retention always keeps the newest record, so an emptied or truncated journal refuses). A journal that is merely "recent" does not pass.
* `--accept-gap <incident-ref>` (a ticket-like token, 3-64 chars of `A-Za-z0-9._:/-`, never starting with `-`; anything else is refused) proceeds anyway and prints `incident: true`. **Authenticated access must not reopen** until the owner signs off the reconciliation of the
  unproven window (support records, Meowsenger `erased_subjects`, known password changes). After sign-off, set `floor_seq` so the checkpoint proof restarts above the lost
  seqs: `bunx wrangler d1 execute meowerse-auth-journal --remote --command "INSERT INTO journal_meta (k, v) VALUES ('floor_seq', <highest lost seq>) ON CONFLICT(k) DO UPDATE SET v = MAX(v, excluded.v)"` [OWNER].
* It always applies the global invalidation and deletes ALL `oauth_client_secrets` (owner decision, Addendum 7), keeping registrations, ownership and redirect URIs; then replays
  deletions, account-wide revocations, password disabling (`password_disabled`; the old password must never work again), unlinks, consent revocations, client deletions and RP session
  revocations. Replay covers `at > R - 120 s` (commit skew) and is narrowing-only and idempotent. stdout shows COUNTS only; ids of accounts needing support reconciliation
  (`accounts_locked_out`, `password_disabled`) go ONLY to `--reconcile-out` (mode 0600, also enforced on an existing file). Errors print a fixed code only (`journal_restore_failed: <code>`), never driver text.
* After the merge, keep public access closed and follow the restore gate procedure in `lifecycle-events.md` in this order.
  1. Set and deploy the Meowsenger gate variable, then cut Auth over to the fork.
  2. [OWNER] Rotate a separate secret on the fork for every active confidential system client, including Meowsenger and MeowQuiz.
     Install each with `wrangler secret put OIDC_CLIENT_SECRET` on the corresponding Worker. Notify third-party owners to rotate their secrets via the dashboard.
  3. Arm the gate with NO D1 restore and NO `drained_at` (`restored_to = R * 1000`). Wait for `phase` to reach `done`.
     An `auth_rejected` error blocks reconciliation. Check the replacement credentials and leave the gate in place.
  4. Verify sign-in, code exchange and refresh on each system client through maintenance access before reopening public access.

## Residuals (stated, not hidden)

* A change whose best-effort copy AND cron copy both failed, committed after the checkpoint, with Turso lost before the next copy: needs correlated D1 + Turso failure in the last
  <= 15 min. The restore refuses whenever the lag exceeded that, so it is caught, but the window itself cannot be replayed (owner accepted the 15-minute lag as a documented recovery risk).
* Deletion detection is partial, not complete. Detected: a record missing inside the checkpointed, exported range (contiguity), a missing record AT the checkpoint, and an emptied journal
  with a non-zero checkpoint. NOT detected: deletion of records above the checkpoint (these are the unproven window anyway), deletion of the oldest records at the export anchor, and a
  holder of the D1 binding or a broad Cloudflare token rewriting `journal_meta` together with the records. The compensations are the agent rule (SELECT only), D1 Time Travel (7 days on Free,
  30 on Paid), and AEAD (edits without the key fail to decrypt).
* The restore export starts at the last record before `R - 300`; records older than the 30-day retention are gone by design (the newest record is always kept).
