# Operational read-only status (production evidence)

Run date: 2026-12-17 (UTC), evidence window 08:21-08:27 UTC.
Worktree: `/home/alxnko/Projects/code/meow/meowerse/.worktrees/audit/ops-readonly`, branch
`audit/ops-readonly`, base `origin/master` `465730b`.

Scope: read-only production verification only. No deploy, rollback, flag change, secret change, migration,
schema write, requeue, delete, restore, dry-run activation, or destructive SQL was run. Cloudflare/Turso
credentials were sourced in a subshell from the owner `.env`; values were never printed. Only aggregate
counts and configuration metadata are recorded below. No user IDs, emails, subjects, or event/account
identifiers are included. Raw Wrangler deployment metadata contained author information; it was omitted.

## Commands run (redacted)

All remote scripts were invoked after sourcing `.env` in a subshell (`set -a; . <owner-env>; set +a`), with
no secret values in arguments or output.

| Check | Command / query | Result |
|---|---|---|
| Auth and Meowsenger deployed versions | `bun workers/auth/scripts/schema-preflight.ts --versions`; `bunx wrangler deployments status --json` in each Worker directory | See version table. `--versions` prints 8-character IDs; status confirms 100% traffic on the newest version. |
| Live Worker bindings/flags | `bunx wrangler versions view <current-version-id> --json` filtered to lifecycle vars and secret names only | Confirms live flags below. Author metadata and unrelated vars omitted. |
| Committed flag guard | `bun workers/auth/scripts/schema-preflight.ts --flags` | All shipped flags match expected values. |
| Secret names | `bun workers/auth/scripts/schema-preflight.ts --secrets`; `bunx wrangler secret list --format json` filtered to names | Values never printed; see secret-name result below. |
| Auth schema/client preflight | `bun workers/auth/scripts/schema-preflight.ts` | `schema_diff=none`, Meowsenger client eligible, recipient verified, hosts ok. |
| MeowQuiz client preflight | `bun workers/auth/scripts/schema-preflight.ts --client mw_1659b4776b90452887c1b7ee8992af02` | `schema_diff=none`, client eligible, recipient verified, hosts ok. |
| Auth checkpoint tables | `bun workers/auth/scripts/schema-preflight.ts --probe` | All three checkpoint SELECT probes passed. |
| Auth revocation count | `bun workers/auth/scripts/schema-preflight.ts --rp-revocations mw_3r2h7kHnfV_tOLGTTND4Yw` | `rp_session_revocations=0`. |
| Journal preflight | `bun workers/auth/scripts/schema-preflight.ts --journal` | Binding ok, `JOURNAL_KEY` present, D1 schema diff none, checkpoint fresh, pending 0. |
| Auth outbox/checkpoint counts | One-off `@libsql/client` read-only wrapper: only a single SELECT allowed; semicolons/writes/DDL refused before execution. SQL: `SELECT kind, state, COUNT(*) AS n, MIN(created_at) AS oldest_created_at, MAX(attempts) AS max_attempts FROM lifecycle_outbox GROUP BY kind, state ORDER BY kind, state`; `SELECT status, COUNT(*) AS n FROM lifecycle_recipients GROUP BY status ORDER BY status`; `SELECT COUNT(*) AS n FROM lifecycle_outbox`; `SELECT (SELECT COUNT(*) FROM account_tombstones) AS tombstones, (SELECT COUNT(*) FROM account_revocations) AS account_revocations, (SELECT COUNT(*) FROM rp_session_revocations) AS rp_session_revocations` | Aggregate counts below. |
| Meowsenger lifecycle counts | `bun workers/meowsenger/scripts/lifecycle-ops.ts counts` | Counts below. |
| Meowsenger drain status | `bun workers/meowsenger/scripts/lifecycle-ops.ts drain-status` | `unsent=0 total=0`. |
| Meowsenger schema preflight | `bun workers/meowsenger/scripts/lifecycle-ops.ts schema` | `users=14`, `schema_diff=none`. |

Tooling note: the standalone `turso` CLI is not installed in this environment. The documented Auth styles/queries
were executed through the repository's installed `@libsql/client` with an explicit SELECT-only guard; no
write-capable statement was sent.

## Deployed production versions

No separate deployed lifecycle Worker exists in this repository. Lifecycle logic is deployed inside
`meowerse-auth` (Auth outbox/journal/recipient handling) and `meowsenger` (receiver, job runner, outbox, and
health ping). `workers/lifecycle-int` is a local integration-test package only and has no Wrangler config.

| Worker | Current deployment | Current version | Deployed at (UTC) | Traffic |
|---|---|---|---|---|
| `meowerse-auth` | `f3414f11` | `cce3e2ac` | 2026-12-15T18:44:26Z | 100% |
| `meowsenger` | `fb507909` | `3af166a4` | 2026-12-13T10:59:09Z | 100% |

Newest three rollback targets reported by `schema-preflight.ts --versions`:

| Worker | Deployment | Version | Created at (UTC) |
|---|---|---|---|
| `meowerse-auth` | `f3414f11` | `cce3e2ac` | 2026-12-15T18:44:26.014125Z |
| `meowerse-auth` | `460519b3` | `966cb511` | 2026-12-14T09:00:21.316712Z |
| `meowerse-auth` | `a3443366` | `374a94e7` | 2026-12-13T06:00:36.786043Z |
| `meowsenger` | `fb507909` | `3af166a4` | 2026-12-13T10:59:09.54082Z |
| `meowsenger` | `64da90fb` | `c47f2ab8` | 2026-12-13T06:01:18.512624Z |
| `meowsenger` | `b2bf18fa` | `9f5f3839` | 2026-12-08T12:20:27.740214Z |

## Live lifecycle configuration and alert status

| Worker | Variable / secret name | Live observed state |
|---|---|---|
| `meowerse-auth` | `LIFECYCLE_EVENTS` | `"1"` |
| `meowerse-auth` | `ACCOUNT_DELETE_ENABLED` | `"1"` |
| `meowerse-auth` | `OPS_ALERT_CHAT_ID` | Present as plain-text variable, empty string (`""`) |
| `meowerse-auth` | `TELEGRAM_BOT_TOKEN` | Secret name present; value not read |
| `meowerse-auth` | `JOURNAL_KEY` | Secret name present; value not read |
| `meowerse-auth` | `STATE_SECRET` | Secret name present; value not read |
| `meowsenger` | `LIFECYCLE_RECEIVER` | `"1"` |
| `meowsenger` | `LIFECYCLE_RECONCILE` | `"0"` |
| `meowsenger` | `LIFECYCLE_ORPHAN_CLEANUP` | `"0"` |
| `meowsenger` | `LIFECYCLE_RESTORE_GATE` | `""` |
| `meowsenger` | `OIDC_CLIENT_SECRET` | Secret name present; value not read |

Secret list names observed (no values): Auth has `STATE_SECRET`, `JOURNAL_KEY`, `TELEGRAM_BOT_TOKEN`,
`DATABASE_URL`, `DATABASE_AUTH_TOKEN`, `AUTH_SIGNING_KEYS`, `INTERNAL_HMAC_KEY`, and `TURNSTILE_SECRET_KEY`;
Meowsenger has `OIDC_CLIENT_SECRET` and `VAPID_PRIVATE_JWK`.

Because `OPS_ALERT_CHAT_ID` is empty in both the deployed Auth version and committed config, lifecycle alerts
are currently log-only (`lifecycle_alert ...`) rather than Telegram messages, even though
`TELEGRAM_BOT_TOKEN` exists by name.

## Aggregate operational results

### Auth schema, journal, and lifecycle counts

| Check | Aggregate result |
|---|---|
| Auth schema diff | `schema_diff=none` |
| Auth Meowsenger recipient | `client=eligible recipient=verified recipient_hosts_ok=true` |
| Auth MeowQuiz recipient | `client=eligible recipient=verified recipient_hosts_ok=true` |
| Checkpoint probes | `probe ok account_tombstones`, `account_revocations`, `rp_session_revocations` |
| Journal binding and schema | `journal_binding=ok (bound only by auth)`, `journal_d1_schema_diff=none` |
| Journal secret | `secret auth.JOURNAL_KEY present` |
| Journal checkpoint | `complete_seq=2 age_s=115` at query time (threshold `<= 900`) |
| Journal pending rows | `journal_pending=0 oldest_age_s=0` |
| Lifecycle recipients | 2 rows, both `verified` |
| Lifecycle outbox total | 6 rows, all `delivered`; no `pending` or `dead` rows |
| Outbox by kind/state | `logout/delivered:2`, `purge/delivered:2`, `verify/delivered:2` |
| Outbox oldest age | Approx. 254,966 s (`logout`), 254,860 s (`purge`), 257,102 s (`verify`) (~3 days) |
| Outbox failure attempts | `MAX(attempts)=0` for all groups (attempts increment on failure only) |
| Checkpoint/tombstone counts | `tombstones=1`, `account_revocations=2`, `rp_session_revocations=0` |
| Meowsenger reported logout revocations | `rp_session_revocations=0` |

### Meowsenger schema and lifecycle counts

| Check | Aggregate result |
|---|---|
| Schema preflight | `users=14`, `schema_diff=none` |
| Pending jobs | `pending_jobs=0` |
| Parked jobs | `parked_jobs=0` |
| Dead items | `dead_items=0` |
| Live items | `live_items=0` |
| Completed jobs | `last24h:0 last30d:2` |
| Erased subjects | `erased_subjects=1` |
| Logout outbox | `outbox=total:0 unsent:0` |
| Drain status | `unsent=0 total=0` |

## Discrepancies, risks, and limits

1. **Telegram alert delivery is not active.** Live Auth has `OPS_ALERT_CHAT_ID=""`; `TELEGRAM_BOT_TOKEN` is
   present only as a secret name. No Telegram alert was delivered or verified. Production has not exercised a
   forced failure/alert/requeue.
2. **Deployed Meowsenger predates the newest lifecycle hardening.** Live Meowsenger `3af166a4` was deployed
   at 2026-12-13T10:59:09Z. Base `465730b` (branch head `1ccbd44`) includes 2026-12-16 commits `ca11b7f` and `61a4888` touching
   `workers/meowsenger/src/lifecycle.ts` and `workers/meowsenger/scripts/lifecycle-ops.ts`. Wrangler output
   does not map version IDs to git commits, so the deployment cannot be proven to include those fixes. Live
   Auth `cce3e2ac` was deployed 2026-12-15T18:44:26Z; base `465730b` has no `workers/auth/src` changes after that
   timestamp, but the branch also contains later documentation/dependency changes not proven deployed.
3. **No dry runs have been approved or executed.** Live `LIFECYCLE_RECONCILE="0"` and
   `LIFECYCLE_ORPHAN_CLEANUP="0"`. `erased_subjects=1` shows a historical erased subject exists, but no
   `reconcile_dry` or `orphan_dry` counts were collected or reviewed. Irreversible `"1"` cleanup is not
   approved.
4. **Fresh local-logout acceptance evidence is absent.** Meowsenger outbox is `total=0 unsent=0` and Auth
   `rp_session_revocations=0` for the Meowsenger client. This is consistent with no recorded local logout in
   the current window; it does not prove a fresh disposable-account logout round trip.
5. **Deletion/purge aggregates are not tied to a specific fresh test identity.** The aggregate counts show
   2 delivered Auth `purge` events, 1 Auth tombstone, 1 Meowsenger erased subject, and 2 completed Meowsenger
   jobs in 30 days. This check did not perform or correlate a fresh disposable T3 deletion acceptance run; no
   subject/account IDs were read.
6. **Database identity is not independently tied to the live Auth Worker without a fresh session probe.** The
   Turso database configured in `.env` matches the deployed schema and shows healthy journal/outbox activity,
   but Phase 0.7's `--account <T1> --require-session` proof needs a fresh owner test sign-in.
7. **Journal restore tabletop remains undone.** Read-only preflight confirms binding, key name, schema,
   checkpoint freshness, and zero pending rows. No restore, fork merge, or break-glass path was exercised;
   production ciphertext/key custody was not read.

## Remaining owner actions

1. **Alert configuration and delivery:** set a non-empty `OPS_ALERT_CHAT_ID` through the normal reviewed
   config/deploy gate (or an owner-approved secret mechanism), confirm `TELEGRAM_BOT_TOKEN` remains present,
   and verify a Telegram alert is actually delivered. Do not induce a production failure to test it.
2. **Disposable-account logout/deletion acceptance:** have the owner run a disposable test identity through
   Meowsenger local logout and Auth account deletion, then repeat the read-only counts/preflight checks and
   record the result without IDs or personal data. Keep journal restore tabletop on a disposable libSQL fork
   with owner-supplied production ciphertext and keys; never run it against production.
3. **Approve dry runs:** owner reviews and approves deploying `LIFECYCLE_RECONCILE="dry"` first, reviews a
   full cycle of `reconcile_dry checked= gone=`, then decides on `LIFECYCLE_ORPHAN_CLEANUP="dry"` and any
   documented historical orphan enqueue. `"1"` remains a separate, explicit irreversible decision.
4. **Deployment alignment:** if the 2026-12-16 Meowsenger lifecycle fixes are intended for production, owner
   reviews and deploys them through the normal gate after this read-only evidence branch. No deploy is made
   here.
5. **Fresh database proof (optional but recommended):** after an owner test identity signs in at Auth, run
   `bun workers/auth/scripts/schema-preflight.ts --account <T1 id> --require-session` and record only the
   aggregate result.

## Commands skipped or blocked

- No production writes were attempted: no deploy, rollback, flag/config change, secret write, migration,
  schema DDL, requeue, outbox delete, restore, or destructive SQL.
- No irreversible cleanup (`LIFECYCLE_RECONCILE="1"` / `LIFECYCLE_ORPHAN_CLEANUP="1"`), restore gate arming,
  or restore script was run.
- No `wrangler tail` was run (long-running log streaming); current counts and config were read instead.
- No forced production failure or Telegram alert delivery test was run.
- No separate lifecycle Worker deployment could be checked because no such Worker exists in this repository;
  `workers/lifecycle-int` is test-only.
- No fresh disposable T1/T2/T3 identity actions were run in this worker; those require owner-held test
  credentials/UI actions.
