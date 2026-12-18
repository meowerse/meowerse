# Lifecycle production activation (Auth first, then Meowsenger)

Design: `meowverse-design/2026-12-10-lifecycle-journal-and-activation.md` section 5 (binding). Event mechanics, restore and
requeue detail: [lifecycle-events.md](lifecycle-events.md). Everything below is ordered; do not skip a STOP.

**Conventions**
- **AGENT** = an agent may run it (read-only). **OWNER** = only the owner, or an agent after an explicit owner "go" for that step in the conversation. **Every prod write is OWNER.**
- `STOP` = halt and report, no workaround.
- Run from a **clean worktree at a fresh `origin/master`** that contains C1 (this tooling) and harness part 1 (deploy scripts build the local checkout).
- Shell: `set -a; . ./.env; set +a` (CLOUDFLARE_*, DATABASE_URL / DATABASE_AUTH_TOKEN). Never print tokens. Every script below prints counts and names only.
- Tools (all in this repo):
  - `workers/auth/scripts/schema-preflight.ts` (**read-only**: its database handle refuses anything but a single SELECT)
  - `workers/auth/scripts/apply-sql.ts` (**writes, owner only**: additive DDL and recipient registration; dry run unless `--apply`)
  - `workers/meowsenger/scripts/lifecycle-ops.ts` (**read-only** except `requeue`; every D1 call is `--remote`)
- Scripts are tooling only: no worker imports them (`grep` in `workers/*/src` finds none).

## Known limits of the deploy gates (read before relying on them)

- **Auth bypass paths.** `deploy-auth.sh` runs the shared preflight runner, which executes `preflight-auth.sh` and `schema-preflight --deploy-check` from `services.json` (needs `DATABASE_URL`/`DATABASE_AUTH_TOKEN`). `workers/auth` `bun run deploy`, every other package `bun run deploy`, and the `.github/workflows/deploy.yml` deploy path route through the shared guarded scripts/runner (CI validates required env for all planned services and requires `DATABASE_URL`/`DATABASE_AUTH_TOKEN` for Auth; a missing secret fails explicitly). Only a direct manual `wrangler deploy` bypasses the gate. **Known bypass: deploy Auth only through `deploy-auth.sh` / shared scripts after phase A1.** Meowsenger needs only the Cloudflare token; its check is wired via `preflightScripts` (`preflight-meowsenger.sh`, which owns the D1 schema check; `schemaPreflight` is null to avoid duplication), `workers/meowsenger` `bun run deploy` and the workflow step. Deployment order, stale-guard, evidence and rollback details: [deployment-reliability.md](deployment-reliability.md).
- **Older checkout.** The preflights compare prod with the checked-out `SCHEMA` / `schema.sql`. An emergency redeploy of an OLDER checkout passes (prod is ahead, extras are ignored); that is intended.
- **Rollback is ungated.** `wrangler rollback` and `wrangler deployments` bypass every preflight by design (rollback must always be possible; the tables stay).
- Preflight exit codes: `lifecycle-ops.ts` exits 1 for a schema difference and 2 for wrangler/network/parse failure; `preflight-meowsenger.sh` refuses on both but says which.

## Phase 0: readiness (read-only)

| # | Who | Action | STOP if |
|---|---|---|---|
| 0.1 | AGENT | `git fetch && git status` (clean, HEAD == `origin/master`). C1 and harness part 1 (H0-H4, H8) merged and green. C2 (maintenance UI) is a choice for Phase A (no gate is armed), required before any restore. | C1 or harness part 1 missing |
| 0.2 | AGENT | Rollback targets: `bun workers/auth/scripts/schema-preflight.ts --versions` (the three newest deployments of each worker: deployment id, version id, time). Expected Auth `a39a1923`. Then `git log --oneline <live sha>..HEAD -- workers/auth apps/auth-web packages/auth-shared packages/ui packages/brand` and the same for meowsenger paths, so the owner sees **everything** that ships. `infra/deploy-state.json` is stale: do not use it. | live version cannot be determined |
| 0.3 | AGENT | `bun workers/auth/scripts/schema-preflight.ts --expect-missing account_revocations,rp_session_revocations,idx_acct_rev_at,idx_rp_sess_rev_at` (plus `journal_pending,idx_journal_pending_at` once C4 is on the commit being deployed, see Phase J). Compares every `SCHEMA` table, column and index with prod Turso, then checks the Meowsenger client (`mw_3r2h7kHnfV_tOLGTTND4Yw`: confidential, explicitly approved, `acct_system`, live, sole production callback), its recipient status (`none/pending/verified/disabled`) and that `LIFECYCLE_RECIPIENT_HOSTS` includes `meowsenger.alxnko.dev`. Exit 0 only on an exact match of the expected set. | any other difference; `client=NOT_ELIGIBLE` |
| 0.4 | AGENT | `bun workers/meowsenger/scripts/lifecycle-ops.ts schema --allow-missing lifecycle_inbox,erased_subjects,lifecycle_jobs,lifecycle_state,rp_logout_outbox,lifecycle_job_items,idx_sessions_user,lifecycle_jobs.parked_at` and the six fixed index names `idx_lifecycle_inbox_exp,idx_jobs_open_purge,idx_jobs_open_orphan,idx_jobs_open,idx_rp_logout_due,idx_job_items_due` (`schema_unexpected=` lists anything else). Prints the `database_id` from `wrangler.jsonc` and requires `SELECT COUNT(*) FROM users` > 0 (remote proof). | an unexpected difference (`schema_unexpected=`); `users=0` (not prod) |
| 0.5 | AGENT | `bun workers/auth/scripts/schema-preflight.ts --flags --secrets`. Phase 0 and Phase A start with all four switches at `"0"` and the restore gate empty. The check compares the committed configuration against the current rollout phase. For B1 expect Auth `LIFECYCLE_EVENTS "0"`, Meowsenger `LIFECYCLE_RECEIVER "1"`, `RECONCILE "0"`, `ORPHAN_CLEANUP "0"`, `RESTORE_GATE ""`. At B2 only Auth `LIFECYCLE_EVENTS` changes to `"1"`. Secrets by NAME: Auth `STATE_SECRET`; Meowsenger `OIDC_CLIENT_SECRET`. | any `DIFFERS` / `MISSING` |
| 0.6 | OWNER | Approve the window. Have test identities **T1, T2, T3** ready (owner-created, credentials held by the owner) and one test chat between T1 and T2. | - |
| 0.7 | OWNER + AGENT | **Turso remote proof** (ties `.env`'s `DATABASE_URL` to the database the live Worker writes; the Worker's own secret is unreadable). OWNER: T1 signs in at `https://auth.alxnko.dev`. AGENT: `bun workers/auth/scripts/schema-preflight.ts --account <T1 id> --require-session` must report `sessions_last10m >= 1`. | no fresh row: `.env` points at a different database than the live Worker. **STOP: no Auth DDL, no deploy.** |

## Phase A: schema + code, flags unchanged

| # | Who | Action | Verify / STOP | Rollback |
|---|---|---|---|---|
| A1 | OWNER | Auth DDL. Dry run first: `bun workers/auth/scripts/apply-sql.ts workers/auth/schema-lifecycle-checkpoint.sql`, then add `--apply`. Refuses the whole file if any statement is not additive (`CREATE TABLE/INDEX IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN`); runs each statement separately; "duplicate column name" counts as already applied; STOP CHECK 0 (the three WP3 tables exist) runs first inside the script. | `schema-preflight.ts` (no `--expect-missing`) reports `schema_diff=none`. Partial apply: re-run the file (idempotent). Still different: **STOP, do not deploy** (live old code ignores the extra tables). | none needed; tables stay (never drop) |
| A2 | OWNER | Register the recipient as pending: `bun workers/auth/scripts/apply-sql.ts --register-recipient mw_3r2h7kHnfV_tOLGTTND4Yw meowsenger.alxnko.dev --apply` (dry run without `--apply`). Generates `verify_state` itself and never prints it; prints `inserted 1` or `exists status=<s>`. Safe on the live Auth (it delivers only to `verified` recipients, and only while `LIFECYCLE_EVENTS` is on). | `inserted 1`, or `exists`. `refused` or `inserted 0` (exit 1): **STOP** (client not eligible) | `DELETE FROM lifecycle_recipients WHERE client_id=? AND status='pending'` (safe: no outbox rows exist while events are off) |
| A3 | OWNER | Auth deploy: `bash infra/cloudflare/deploy-auth.sh` from the clean worktree. No `ALLOW_DIRTY`. The script now also runs `schema-preflight.ts --deploy-check` and refuses on any missing table, column or index (and when `DATABASE_URL` is unset). Record the new version id. | (a) `bun workers/auth/scripts/schema-preflight.ts --post-deploy https://auth.alxnko.dev`: `openid_configuration status=200` and `session_revocations_unauthenticated status=401 error=invalid_client` (anything else means the new route is not live: **STOP**). (b) `schema-preflight.ts --probe`: the three checkpoint tables answer (replaces STOP CHECK 2, which needs the client secret). (c) OWNER: T1 signs in at Auth, refreshes, logs out; then runs sign-out-everywhere. AGENT: `--account <T1 id>` shows `account_revocations=1`. (d) `wrangler tail` 10 min: no `lifecycle_cron_failed`, no 5xx spike. | `wrangler rollback <0.2 Auth id>`. Checkpoint rows stay (old code ignores them). |
| A4 | AGENT | `bun workers/meowsenger/scripts/lifecycle-ops.ts counts`: `erased_subjects` is `0` or `absent`. | non-zero: **STOP** (a rollback of Meowsenger to pre-decoupling code would lift enforcement) | - |
| A5 | OWNER | Meowsenger D1 DDL, three separate commands from `workers/meowsenger`: `bunx wrangler d1 execute meowsenger --remote --file schema-lifecycle.sql`, then `... schema-lifecycle-2.sql`, then `... schema-lifecycle-2-alter.sql` ("duplicate column name" on a re-run is harmless). | `lifecycle-ops.ts schema` reports `schema_diff=none`. Partial: re-run the failed file. Still different: **STOP, do not deploy** (new code fails closed without these). | none; tables stay |
| A6 | OWNER | Meowsenger deploy: `bash infra/cloudflare/deploy-meowsenger.sh` from the clean worktree (no `ALLOW_DIRTY`). `preflight-meowsenger.sh` (via the shared `infra/run-preflights.sh` runner) refuses on any schema difference. Record the version id. | (a) `/health` 200, landing page loads. (b) OWNER: T1 and T2 sign in to Meowsenger and exchange a message in the test chat. (c) OWNER: T2 logs out of Meowsenger; AGENT: `lifecycle-ops.ts counts` shows `outbox total >= 1`, and within 10 min `lifecycle-ops.ts drain-status` shows `unsent=0` and `schema-preflight.ts --rp-revocations mw_3r2h7kHnfV_tOLGTTND4Yw` shows `>= 1` (end-to-end STOP CHECK 2). `rp_logout_report_failed 401` in `wrangler tail` = A2 registration missing: fix A2 (rows are kept 8 d). (d) OWNER: delete test identity T3 at Auth (**OQ2**); AGENT: `--account <T3 id>` shows `tombstones=1 account_revocations=1` with `LIFECYCLE_EVENTS="0"`. | `wrangler rollback <0.2 Meowsenger id>`. Safe because A4 proved `erased_subjects` empty. Unsent outbox rows wait (8 d). |
| A7 | AGENT | Update memory `auth-lifecycle-deploy-gate` and the wave ledger: versions, DDL applied, recipient pending, flags 0. | - | - |

**Deploy-order failures, settled**

| Situation | Effect | Action |
|---|---|---|
| Auth new + Meowsenger old (A5 or A6 failed) | Compatible indefinitely | Retry A5/A6 |
| Meowsenger new + Auth rolled back | Logout reports get 404; rows kept 8 d; local enforcement unaffected | Fix forward within 8 d |
| Meowsenger new ahead of its DDL | Impossible through the deploy script (preflight). If forced, login fails closed | Roll back |
| A deploy command fails mid-way | Nothing switched (wrangler is atomic per version) | Retry |

## Phase B: ingestion on; reconcile and orphan cleanup DRY only

Each row is its own owner-approved flag PR (a `wrangler.jsonc` edit), its review and gate, then a deploy by the A3/A6 mechanics.
Rollback for each row: the previous version, or a revert PR flipping the flag back. No PR here flips a flag by itself.

| # | Who | Change | Verify / STOP |
|---|---|---|---|
| B1 | OWNER | Meowsenger `LIFECYCLE_RECEIVER "1"` | AGENT: `curl -s -X POST -d 'logout_token=x' https://meowsenger.alxnko.dev/oidc/backchannel-logout` returns **400 `invalid_request`** (with the receiver off it is 404 `lifecycle_disabled`). No `health_failed` in `wrangler tail` after the hourly ping. |
| B2 | OWNER | Before deployment run both preflights below. Require both clients eligible, hosts approved and both recipients pending or verified. Stop on a missing or disabled registration. Auth `LIFECYCLE_EVENTS "1"` (after B1 and the MeowQuiz receiver at `quiz-lc.alxnko.dev` are live) | AGENT: within 15 min `schema-preflight.ts` (default mode) shows `recipient=verified`. For MeowQuiz run `bun workers/auth/scripts/schema-preflight.ts --client mw_1659b4776b90452887c1b7ee8992af02` and verify `client=eligible recipient=verified recipient_hosts_ok=true`. Keep connected access closed until both recipients are verified. Still pending after 30 min: **STOP** (endpoint not echoing). OWNER: T1 sign-out-everywhere; AGENT: run the read-only Meowsenger D1 query `SELECT COUNT(*) FROM lifecycle_jobs WHERE kind='revoke' AND created_at >= ? AND done_at BETWEEN ? AND ?` with the test start, start and end in epoch milliseconds. Require a positive count and correlate it with T1 losing access, `wrangler tail` shows `lifecycle_logout sessions=` >= 1; T1 must re-sign-in to Meowsenger. |
| B3 | OWNER | Meowsenger `LIFECYCLE_RECONCILE "dry"` | After >= 1 full cycle (`users/100` hours), collect `reconcile_dry checked= gone=` lines: **OWNER reviews the counts**. `"1"` is a separate irreversible decision, outside this runbook. |
| B4 | OWNER | Meowsenger `LIFECYCLE_ORPHAN_CLEANUP "dry"` | `orphan_dry chats= rows=`: OWNER reviews. `"1"` is outside this runbook. |

## Phase J: journal activation (C4, `security-journal.md` is the detailed runbook)

C4 is on master once merged. Every Auth deploy then needs `journal_pending` in prod (the deploy-check: it is in `SCHEMA`), the `JOURNAL_KEY` secret
and a real D1 `database_id` in `wrangler.jsonc` (both enforced by `preflight-auth.sh`). **If C4 is already on the commit you deploy in Phase A, Phase 0.3 `--expect-missing`
gains `journal_pending,idx_journal_pending_at` and A1 also applies `schema-journal.sql`** (additive; the live code ignores it). J1-J3 are additive and run first.

| # | Who | Action |
|---|---|---|
| J1 | OWNER | `bunx wrangler d1 create meowerse-auth-journal`; `bunx wrangler d1 execute meowerse-auth-journal --remote --file workers/auth/journal-d1.sql`; put the `database_id` into `workers/auth/wrangler.jsonc` in a PR (shipped config already carries the real id `147d9f84-ffec-4f43-ac57-e0fdadb8e322`, done in J1; preflight rejects a placeholder `00000000-...`; nothing is created or applied by the build). |
| J2 | OWNER | Generate the key offline (`printf 'k1:%s\n' "$(openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '=')"`), store it in the password manager FIRST, then `(cd workers/auth && bunx wrangler secret put JOURNAL_KEY)`. Never in `.env` or the repo. |
| J3 | OWNER | `bun workers/auth/scripts/apply-sql.ts workers/auth/schema-journal.sql`; then `schema-preflight.ts` must report `schema_diff=none`. |
| J4 | OWNER | Orchestrator merges C4; OWNER deploys Auth from a clean fresh master (`deploy-auth.sh`). |
| J5 | OWNER + AGENT | OWNER: T1 sign-out-everywhere. AGENT: `bun workers/auth/scripts/schema-preflight.ts --journal` (binding ok, `JOURNAL_KEY` present, D1 schema none, `journal_checkpoint age_s <= 900`, `journal_pending=0`) and `bunx wrangler d1 execute meowerse-auth-journal --remote --command "SELECT kind, COUNT(*) FROM journal GROUP BY kind"` shows `acct_revoked >= 1`. |

Rollback: the previous Auth version. Pending rows stay (harmless); the D1 database stays.
**Agent rule for the journal database:** agents send ONLY `SELECT` to `meowerse-auth-journal`, apart from the owner-approved J1 DDL (the `.env` token can write and delete there).
