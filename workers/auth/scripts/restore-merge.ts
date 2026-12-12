/**
 * Auth restore merge (design 2026-12-09-lifecycle-completion §5). BREAK-GLASS, owner-run, DRY-RUN BY DEFAULT.
 *
 * After a Turso point-in-time restore the worker is pointed at a FORK of the database at restore point R. Everything the
 * live (pre-restore) SOURCE database recorded after R that makes access narrower would otherwise come back: deleted
 * accounts, revoked sessions/tokens, changed passwords, unlinked Telegram, revoked consents, rotated client secrets. This
 * script replays that SECURITY STATE from the source into the fork before cut-over. Security state: SOURCE WINS. The fork
 * stays the data-recovery copy; only the rows below are touched. The source is only ever READ (a guard rejects any
 * non-SELECT on it).
 *
 *   bun workers/auth/scripts/restore-merge.ts --source <url> --fork <url> --since <R epoch s> --counts-out counts.json
 *   bun workers/auth/scripts/restore-merge.ts --source <url> --fork <url> --since <R epoch s> --apply --counts counts.json
 *
 * Tokens: SOURCE_AUTH_TOKEN / FORK_AUTH_TOKEN (env; never printed). Output is COUNTS PER ROW TYPE ONLY, never an account id.
 * `--apply` refuses unless `--counts` is the dry-run file for the SAME source, fork and R, and a fresh plan still yields the
 * SAME counts (so the owner read exactly what is about to be written). Exit code is non-zero when any deletion could not be
 * replayed (`replay_blocked`). Re-running after a partial apply needs a new dry-run (the plan is computed from live state).
 *
 * FREEZE THE SOURCE: it must take no writes from the final dry-run until the cut-over (maintenance mode or Turso read-only),
 * otherwise changes made in between are missed. The script refuses (`fork_newer_than_source`) when the fork holds rows newer
 * than the source's newest: swapped --source/--fork, or a fork that already took traffic (a re-run after cut-over would
 * otherwise revoke every session minted since). It also refuses a `--since` earlier than the fork's newest session login.
 *
 * Coverage: `COVERAGE` classifies EVERY table in `SCHEMA`; test/restore-merge.test.ts fails when a table with a
 * credential-like column is missing from it (a new credential table must be added here, or its omission justified).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@libsql/client";
import { SCHEMA } from "../src/db";
import { eraseAccountStatements } from "../src/accounts";
import { restoreRecipients } from "./restore-recipients";
import { checkpointStmt } from "../src/lifecycle";
import type { DbClient } from "../src/types";
import { crossCheck, bumpJournalSeq, decryptAll, rowsOf, type JournalRecord } from "./journal-restore";

type Row = Record<string, unknown>;
type Stmt = { sql: string; args: unknown[] };

/** Every table in SCHEMA -> how the merge treats it. "ignore:<why>" must be a reason a reviewer can check. */
export const COVERAGE: Record<string, "replay" | `ignore:${string}`> = {
  accounts: "replay",
  account_tombstones: "replay",
  account_revocations: "replay",
  password_credentials: "replay",
  telegram_links: "replay",
  recovery_codes: "replay",
  sessions: "replay",
  access_tokens: "replay",
  refresh_tokens: "replay",
  oauth_codes: "replay",
  login_requests: "replay",
  login_tickets: "replay",
  login_ticket_ctx: "replay",
  account_delete_confirmations: "replay",
  oauth_clients: "replay",
  oauth_client_secrets: "replay",
  oauth_client_redirect_uris: "replay",
  consents: "replay",
  management_tokens: "replay",
  rp_session_revocations: "replay",
  lifecycle_outbox: "replay",
  journal_pending: "ignore:journal queue; forked rows re-flush under their original id (INSERT OR IGNORE); scripts/journal-restore.ts bumps the fork's seq counter past the journal's",
  rate_limits: "ignore:abuse counters only; no access decision reads them",
  audit_log: "ignore:evidence, not state; the replayed deletion writes its own account.delete_replayed row",
  lifecycle_recipients: "ignore:operator-managed registration checked separately by restoreRecipients; never auto-promote on restore",
};

export const COUNT_KEYS = [
  "account_delete_replayed", "account_delete_replayed_untombstoned", "replay_blocked", "owned_clients_soft_deleted",
  "account_revocations", "account_checkpoints_copied", "account_tombstones", "accounts_absent_in_fork", "accounts", "password_credentials", "telegram_links", "recovery_codes", "sessions", "access_tokens", "refresh_tokens",
  "oauth_codes", "login_requests", "login_tickets", "login_ticket_ctx", "account_delete_confirmations",
  "oauth_clients", "oauth_client_secrets", "oauth_client_redirect_uris", "consents", "management_tokens",
  "rp_session_revocations", "lifecycle_outbox",
] as const;
export type Counts = Record<(typeof COUNT_KEYS)[number], number>;

/** Tables that may legitimately be absent (DDL not yet applied on that side): read as empty. */
const OPTIONAL = new Set(["account_tombstones", "account_revocations", "rp_session_revocations", "lifecycle_outbox", "login_ticket_ctx", "account_delete_confirmations"]);
/** Created (idempotently) in the fork before apply: the fork may predate the lifecycle DDL. */
const FORK_ENSURE = ["account_tombstones", "account_revocations", "rp_session_revocations", "idx_acct_rev_at", "idx_rp_sess_rev_at"];

/** The source must never be written. */
function readOnly(db: DbClient): DbClient {
  return {
    execute: async (stmt) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      if (!/^\s*(SELECT|PRAGMA)\b/i.test(sql)) throw new Error("source_is_read_only");
      return db.execute(stmt);
    },
    batch: async () => {
      throw new Error("source_is_read_only");
    },
  };
}

async function table(db: DbClient, name: string): Promise<Row[]> {
  try {
    return (await db.execute(`SELECT * FROM ${name}`)).rows;
  } catch (e) {
    if (OPTIONAL.has(name) && /no such table/i.test(String((e as { message?: unknown })?.message ?? e))) return [];
    throw e;
  }
}

const s = (v: unknown) => (v == null ? null : String(v));
const key = (...p: unknown[]) => p.map(String).join("\u0000");
const indexBy = (rows: Row[], f: (r: Row) => string) => new Map(rows.map((r) => [f(r), r]));

export interface Plan {
  counts: Counts;
  ops: { key: keyof Counts; stmts: Stmt[] }[];
  /** Deletions to replay; applied one batch each, because one blocked deletion must not stop the others. */
  deletes: { accountId: string; at: number; unblock: Stmt[] }[];
}

/** Newest non-merge audit row and newest session login of a database (merge-written audit rows are excluded so a finished merge does not trip the guard). */
async function newest(db: DbClient): Promise<{ audit: number; login: number }> {
  const a = await db.execute("SELECT COALESCE(MAX(id), 0) AS m FROM audit_log WHERE event NOT IN ('restore.merge', 'account.delete_replayed')");
  const l = await db.execute("SELECT COALESCE(MAX(auth_time), 0) AS m FROM sessions");
  return { audit: Number(a.rows[0]?.m ?? 0), login: Number(l.rows[0]?.m ?? 0) };
}

/** Refuse a fork that is newer than the source (swapped args, or live traffic since cut-over) or a `since` before the fork's data. */
async function assertDirection(src: DbClient, fork: DbClient, since: number): Promise<void> {
  const [sn, fn] = [await newest(src), await newest(fork)];
  if (fn.audit > sn.audit || fn.login > sn.login) throw new Error("fork_newer_than_source: swapped --source/--fork, or the fork already took traffic; nothing was changed");
  if (fn.login > since + 60) throw new Error("since_is_before_fork_data: the fork holds a login newer than --since; check the restore point");
}

export async function buildPlan(sourceDb: DbClient, forkDb: DbClient, since: number): Promise<Plan> {
  const src = readOnly(sourceDb);
  await assertDirection(src, forkDb, since);
  // Operator-managed registrations are never copied implicitly. A fork from before a
  // callback change must be repaired before the merge can replay any deletions.
  const expected = await restoreRecipients(src);
  if (expected !== await restoreRecipients(forkDb)) throw new Error("restore_recipient_mismatch");
  // shortcut: whole tables are loaded into memory (Auth is small; break-glass tool), upgrade to keyed/paged reads if Auth outgrows ~1e6 rows per table.
  const names = Object.entries(COVERAGE).filter(([, v]) => v === "replay").map(([k]) => k);
  const S: Record<string, Row[]> = {};
  const F: Record<string, Row[]> = {};
  for (const n of names) {
    S[n] = await table(src, n);
    F[n] = await table(forkDb, n);
  }
  const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as Counts;
  const ops: Plan["ops"] = [];
  const deletes: Plan["deletes"] = [];
  const add = (k: keyof Counts, ...stmts: Stmt[]) => {
    counts[k]++;
    ops.push({ key: k, stmts });
  };

  const sAcct = new Set(S.accounts!.map((r) => String(r.id)));
  const fAcct = new Set(F.accounts!.map((r) => String(r.id)));
  const sTomb = new Map(S.account_tombstones!.map((r) => [String(r.account_id), Number(r.deleted_at)]));
  const sClients = indexBy(S.oauth_clients!, (r) => String(r.client_id));
  const ownerOf = new Map(F.oauth_clients!.map((r) => [String(r.client_id), String(r.owner_account_id)]));

  // 1. Deletions: account present in the fork, absent in the source.
  const D = new Set<string>();
  for (const id of fAcct) {
    if (sAcct.has(id)) continue;
    const owned = F.oauth_clients!.filter((c) => String(c.owner_account_id) === id && c.deleted_at == null);
    // The source soft-deleted (or removed) these: replay that so the in-batch active-client guard passes.
    const stillActive = owned.filter((c) => {
      const sc = sClients.get(String(c.client_id));
      return sc && sc.deleted_at == null;
    });
    if (stillActive.length) {
      counts.replay_blocked++;
      continue;
    }
    D.add(id);
    const at = sTomb.get(id);
    counts.account_delete_replayed++;
    if (at === undefined) counts.account_delete_replayed_untombstoned++;
    counts.owned_clients_soft_deleted += owned.length;
    deletes.push({
      accountId: id,
      at: at ?? since,
      unblock: owned.map((c) => ({ sql: "UPDATE oauth_clients SET deleted_at = datetime('now') WHERE client_id = ? AND deleted_at IS NULL", args: [c.client_id] })),
    });
  }
  const skipClient = (cid: string) => D.has(ownerOf.get(cid) ?? "");

  // 2. Account-wide revocations after R: kill every credential of the account in the fork, keep the checkpoint.
  const R2 = new Set<string>();
  const fRb = new Map(F.account_revocations!.map((r) => [String(r.account_id), Number(r.revoked_before)]));
  for (const r of S.account_revocations!) {
    const id = String(r.account_id);
    const rb = Number(r.revoked_before);
    // `(fRb ?? 0) >= rb`: already merged. Makes a re-run harmless (it must never kill sessions minted after cut-over).
    if (rb <= since || !fAcct.has(id) || D.has(id) || (fRb.get(id) ?? 0) >= rb) continue;
    R2.add(id);
    add("account_revocations",
      { sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE account_id = ? AND revoked_at IS NULL", args: [id] },
      { sql: "DELETE FROM refresh_tokens WHERE account_id = ?", args: [id] },
      { sql: "UPDATE access_tokens SET revoked_at = datetime('now') WHERE account_id = ? AND revoked_at IS NULL", args: [id] },
      checkpointStmt(id, rb));
  }
  const skip = (id: unknown) => D.has(String(id)); // the deletion batch already removes that account's rows
  const skipTok = (id: unknown) => D.has(String(id)) || R2.has(String(id));

  // 2a. Witnesses the fork lacks for accounts it does not have (created after R, then deleted in the source): copy them so
  // the restored fork still reports those subs as deleted (D accounts get theirs from the deletion batch).
  const fTombAll = new Set(F.account_tombstones!.map((r) => String(r.account_id)));
  for (const [id, at] of sTomb) {
    if (!fTombAll.has(id) && !D.has(id)) add("account_tombstones", { sql: "INSERT OR IGNORE INTO account_tombstones (account_id, deleted_at, minimised_at) VALUES (?, ?, ?)", args: [id, at, S.account_tombstones!.find((r) => String(r.account_id) === id)?.minimised_at ?? null] });
  }
  for (const r of S.account_revocations!) {
    const id = String(r.account_id);
    if (!fAcct.has(id) && !fRb.has(id)) add("account_checkpoints_copied", { sql: "INSERT OR IGNORE INTO account_revocations (account_id, revoked_before) VALUES (?, ?)", args: [id, r.revoked_before] });
  }
  // Informational: accounts that exist only in the source (post-R signups). They are NOT recreated; if Meowsenger's
  // LIFECYCLE_RECONCILE were on it would purge them as "gone" against the restored fork (runbook).
  for (const id of sAcct) if (!fAcct.has(id)) counts.accounts_absent_in_fork++;

  // 2b. Identity epoch / token version / verified flag (an unlink bumps identity_epoch so armed silent grants cannot fire).
  const sAc = indexBy(S.accounts!, (r) => String(r.id));
  for (const f of F.accounts!) {
    const sr = sAc.get(String(f.id));
    if (!sr || skip(f.id)) continue;
    if (sr.identity_epoch !== f.identity_epoch || sr.token_version !== f.token_version || sr.verified !== f.verified) {
      add("accounts", { sql: "UPDATE accounts SET identity_epoch = ?, token_version = ?, verified = ? WHERE id = ?", args: [sr.identity_epoch, sr.token_version, sr.verified, f.id] });
    }
  }

  // 3. password_credentials: source wins (copy a changed phc, copy a new one, delete one the source no longer has).
  const sPw = indexBy(S.password_credentials!, (r) => String(r.account_id));
  const fPw = indexBy(F.password_credentials!, (r) => String(r.account_id));
  for (const [id, f] of fPw) {
    if (skip(id) || !sAcct.has(id)) continue;
    const sp = sPw.get(id);
    if (!sp) add("password_credentials", { sql: "DELETE FROM password_credentials WHERE account_id = ?", args: [id] });
    else if (sp.phc !== f.phc) add("password_credentials", { sql: "UPDATE password_credentials SET phc = ? WHERE account_id = ?", args: [sp.phc, id] });
  }
  for (const [id, sp] of sPw) if (!fPw.has(id) && fAcct.has(id) && !skip(id)) add("password_credentials", { sql: "INSERT INTO password_credentials (account_id, phc) VALUES (?, ?)", args: [id, sp.phc] });

  // 4. telegram_links: a link the source no longer has (unlink replayed) is removed.
  const sTg = indexBy(S.telegram_links!, (r) => String(r.telegram_id));
  for (const f of F.telegram_links!) {
    if (skip(f.account_id)) continue;
    const sl = sTg.get(String(f.telegram_id));
    if (!sl || String(sl.account_id) !== String(f.account_id)) add("telegram_links", { sql: "DELETE FROM telegram_links WHERE telegram_id = ?", args: [f.telegram_id] });
  }

  // 5. recovery_codes: used or absent in the source -> used / deleted in the fork.
  const sRc = indexBy(S.recovery_codes!, (r) => key(r.account_id, r.code_hash));
  for (const f of F.recovery_codes!) {
    if (skip(f.account_id)) continue;
    const sr = sRc.get(key(f.account_id, f.code_hash));
    if (!sr) add("recovery_codes", { sql: "DELETE FROM recovery_codes WHERE account_id = ? AND code_hash = ?", args: [f.account_id, f.code_hash] });
    else if (sr.used_at != null && f.used_at == null) add("recovery_codes", { sql: "UPDATE recovery_codes SET used_at = ? WHERE account_id = ? AND code_hash = ?", args: [sr.used_at, f.account_id, f.code_hash] });
  }

  // 6. sessions: revoked or absent in the source -> revoked in the fork.
  const sSess = indexBy(S.sessions!, (r) => String(r.id_hash));
  for (const f of F.sessions!) {
    if (f.revoked_at != null || skipTok(f.account_id)) continue;
    const sr = sSess.get(String(f.id_hash));
    if (!sr || sr.revoked_at != null) add("sessions", { sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE id_hash = ? AND revoked_at IS NULL", args: [f.id_hash] });
  }

  // 7. access_tokens: revoked/absent -> revoke. refresh_tokens: absent -> delete (a plain invalid_grant); used/revoked -> copy.
  const sAt = indexBy(S.access_tokens!, (r) => String(r.jti));
  for (const f of F.access_tokens!) {
    if (f.revoked_at != null || skipTok(f.account_id)) continue;
    const sr = sAt.get(String(f.jti));
    if (!sr || sr.revoked_at != null) add("access_tokens", { sql: "UPDATE access_tokens SET revoked_at = datetime('now') WHERE jti = ? AND revoked_at IS NULL", args: [f.jti] });
  }
  const sRt = indexBy(S.refresh_tokens!, (r) => String(r.token_hash));
  for (const f of F.refresh_tokens!) {
    if (skipTok(f.account_id)) continue;
    const sr = sRt.get(String(f.token_hash));
    if (!sr) add("refresh_tokens", { sql: "DELETE FROM refresh_tokens WHERE token_hash = ?", args: [f.token_hash] });
    else if ((sr.used_at != null && f.used_at == null) || (sr.revoked_at != null && f.revoked_at == null)) {
      add("refresh_tokens", { sql: "UPDATE refresh_tokens SET used_at = COALESCE(used_at, ?), revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?", args: [s(sr.used_at), s(sr.revoked_at), f.token_hash] });
    }
  }

  // 8. Short-lived, single-use rows: consumed/used/absent in the source -> delete (always safe).
  const sOc = indexBy(S.oauth_codes!, (r) => String(r.code_hash));
  for (const f of F.oauth_codes!) {
    if (skip(f.account_id)) continue;
    const sr = sOc.get(String(f.code_hash));
    if (!sr || (sr.consumed_at != null && f.consumed_at == null)) add("oauth_codes", { sql: "DELETE FROM oauth_codes WHERE code_hash = ?", args: [f.code_hash] });
  }
  const sLr = indexBy(S.login_requests!, (r) => String(r.rid));
  for (const f of F.login_requests!) {
    if (f.account_id != null && skip(f.account_id)) continue;
    const sr = sLr.get(String(f.rid));
    if (f.consumed_at == null && (!sr || sr.consumed_at != null)) add("login_requests", { sql: "DELETE FROM login_requests WHERE rid = ?", args: [f.rid] });
  }
  const sLt = indexBy(S.login_tickets!, (r) => String(r.ticket_id));
  const gone = new Set<string>();
  for (const f of F.login_tickets!) {
    if (f.account_id != null && skip(f.account_id)) continue;
    const sr = sLt.get(String(f.ticket_id));
    if (!sr || sr.status !== f.status) {
      gone.add(String(f.ticket_id));
      add("login_tickets", { sql: "DELETE FROM login_tickets WHERE ticket_id = ?", args: [f.ticket_id] });
    }
  }
  const sCtx = new Set(S.login_ticket_ctx!.map((r) => String(r.ticket_id)));
  for (const f of F.login_ticket_ctx!) {
    const id = String(f.ticket_id);
    if (gone.has(id) || !sCtx.has(id)) add("login_ticket_ctx", { sql: "DELETE FROM login_ticket_ctx WHERE ticket_id = ?", args: [id] });
  }
  const sDc = indexBy(S.account_delete_confirmations!, (r) => String(r.token_hash));
  for (const f of F.account_delete_confirmations!) {
    if (skip(f.account_id) || f.used_at != null) continue;
    const sr = sDc.get(String(f.token_hash));
    if (!sr || sr.used_at != null) add("account_delete_confirmations", { sql: "DELETE FROM account_delete_confirmations WHERE token_hash = ?", args: [f.token_hash] });
  }

  // 9. OAuth clients: soft-deleted/disabled in the source -> same in the fork; secrets and redirect URIs follow the source.
  for (const f of F.oauth_clients!) {
    const cid = String(f.client_id);
    if (skipClient(cid) || !fAcct.has(String(f.owner_account_id))) continue;
    const sc = sClients.get(cid);
    const deletedAt = f.deleted_at != null ? null : sc ? s(sc.deleted_at) : "now";
    const disable = sc?.status === "disabled" && f.status !== "disabled";
    if (deletedAt === null && !disable) continue;
    add("oauth_clients", {
      sql: `UPDATE oauth_clients SET deleted_at = COALESCE(deleted_at, ${deletedAt === "now" ? "datetime('now')" : "?"}), status = ? WHERE client_id = ?`,
      args: [...(deletedAt === "now" || deletedAt === null ? [] : [deletedAt]), disable ? "disabled" : f.status, cid],
    });
  }
  const sSec = indexBy(S.oauth_client_secrets!, (r) => key(r.client_id, r.secret_phc));
  const fSec = indexBy(F.oauth_client_secrets!, (r) => key(r.client_id, r.secret_phc));
  for (const [k, f] of fSec) {
    if (skipClient(String(f.client_id))) continue;
    const sr = sSec.get(k);
    if (!sr) add("oauth_client_secrets", { sql: "DELETE FROM oauth_client_secrets WHERE client_id = ? AND secret_phc = ?", args: [f.client_id, f.secret_phc] });
    else if (sr.not_after != null && f.not_after == null) add("oauth_client_secrets", { sql: "UPDATE oauth_client_secrets SET not_after = ? WHERE client_id = ? AND secret_phc = ?", args: [sr.not_after, f.client_id, f.secret_phc] });
  }
  for (const [k, sr] of sSec) {
    const cid = String(sr.client_id);
    if (!fSec.has(k) && ownerOf.has(cid) && !skipClient(cid)) add("oauth_client_secrets", { sql: "INSERT INTO oauth_client_secrets (client_id, secret_phc, created_at, not_after) VALUES (?, ?, ?, ?)", args: [sr.client_id, sr.secret_phc, sr.created_at, sr.not_after] });
  }
  const sUri = new Set(S.oauth_client_redirect_uris!.map((r) => key(r.client_id, r.redirect_uri)));
  for (const f of F.oauth_client_redirect_uris!) {
    if (!skipClient(String(f.client_id)) && !sUri.has(key(f.client_id, f.redirect_uri))) add("oauth_client_redirect_uris", { sql: "DELETE FROM oauth_client_redirect_uris WHERE client_id = ? AND redirect_uri = ?", args: [f.client_id, f.redirect_uri] });
  }

  // 10. consents: absent in the source -> deleted (revocation); narrowed/changed -> copied.
  const sCo = indexBy(S.consents!, (r) => key(r.account_id, r.client_id));
  for (const f of F.consents!) {
    if (skip(f.account_id) || skipClient(String(f.client_id))) continue;
    const sr = sCo.get(key(f.account_id, f.client_id));
    if (!sr) add("consents", { sql: "DELETE FROM consents WHERE account_id = ? AND client_id = ?", args: [f.account_id, f.client_id] });
    else if (sr.scope_set_max !== f.scope_set_max || sr.approved_scope_snapshot !== f.approved_scope_snapshot) {
      add("consents", { sql: "UPDATE consents SET scope_set_max = ?, approved_scope_snapshot = ? WHERE account_id = ? AND client_id = ?", args: [sr.scope_set_max, sr.approved_scope_snapshot, f.account_id, f.client_id] });
    }
  }

  // 11. management_tokens: absent -> delete; revoked -> copy.
  const sMt = indexBy(S.management_tokens!, (r) => String(r.token_hash));
  for (const f of F.management_tokens!) {
    if (skip(f.owner_account_id)) continue;
    const sr = sMt.get(String(f.token_hash));
    if (!sr) add("management_tokens", { sql: "DELETE FROM management_tokens WHERE token_hash = ?", args: [f.token_hash] });
    else if (sr.revoked_at != null && f.revoked_at == null) add("management_tokens", { sql: "UPDATE management_tokens SET revoked_at = ? WHERE token_hash = ?", args: [sr.revoked_at, f.token_hash] });
  }

  // 12. RP session revocations (Meowsenger local logouts): copy what the fork lacks.
  const fRsr = new Set(F.rp_session_revocations!.map((r) => key(r.client_id, r.session_id)));
  for (const r of S.rp_session_revocations!) {
    if (!fRsr.has(key(r.client_id, r.session_id))) add("rp_session_revocations", { sql: "INSERT OR IGNORE INTO rp_session_revocations (client_id, session_id, revoked_at) VALUES (?, ?, ?)", args: [r.client_id, r.session_id, r.revoked_at] });
  }

  // 13. Undelivered events are not lost: copy pending/dead outbox rows the fork lacks.
  const fOb = indexBy(F.lifecycle_outbox!, (r) => String(r.event_id));
  const retryFields = ["state", "attempts", "next_attempt_at", "deadline_at", "lease_owner", "lease_until", "last_status", "last_error", "alerted_at", "escalated_at", "delivered_at"];
  for (const r of S.lifecycle_outbox!) {
    if (r.state !== "pending" && r.state !== "dead") continue;
    const f = fOb.get(String(r.event_id));
    if (f) {
      if (["recipient", "kind", "sub", "toe", "created_at"].some((field) => f[field] !== r[field])) throw new Error("restore_event_identity_mismatch");
      // Take the retry schedule from the frozen source, including a post-backup operator requeue.
      if (retryFields.some((field) => f[field] !== r[field])) add("lifecycle_outbox", {
        sql: `UPDATE lifecycle_outbox SET ${retryFields.map((field) => field + " = ?").join(", ")} WHERE event_id = ?`,
        args: [...retryFields.map((field) => r[field]), r.event_id],
      });
      continue;
    }
    // Retain the original id and retry state even when the fork already has a tombstone.
    const cols = Object.keys(r);
    add("lifecycle_outbox", { sql: `INSERT OR IGNORE INTO lifecycle_outbox (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, args: cols.map((c) => r[c]) });
  }

  return { counts, ops, deletes };
}

export interface CountsFile {
  source: string;
  fork: string;
  since: number;
  counts: Counts;
}

export interface RunInput {
  source: DbClient;
  fork: DbClient;
  /** Identity of the two databases for the counts-file binding (URLs, never tokens). */
  sourceLabel: string;
  forkLabel: string;
  since: number;
  apply?: boolean;
  /** The dry-run counts file, required with `apply`. */
  countsFile?: CountsFile;
  /** Decrypted security-journal records (cross-check only: the source stays authoritative). */
  journal?: JournalRecord[];
}

export interface RunResult {
  /** I2: set journal_meta.floor_seq to this after the restore (only when a journal was supplied). */
  floorSeqRequired?: number;
  counts: Counts;
  applied: boolean;
  exitCode: number;
}

export async function run(i: RunInput): Promise<RunResult> {
  if (i.journal) {
    // A journaled change the readable source does not reflect = wrong or corrupt source: STOP before anything is planned or written.
    const unmatched = await crossCheck(readOnly(i.source), i.journal, i.since);
    if (unmatched > 0) throw new Error(`journal_unmatched: ${unmatched} journal record(s) are not reflected in the source (wrong or corrupt source); nothing was changed`);
  }
  const plan = await buildPlan(i.source, i.fork, i.since);
  if (!i.apply) return { counts: plan.counts, applied: false, exitCode: plan.counts.replay_blocked > 0 ? 1 : 0, floorSeqRequired: i.journal ? Math.max(0, ...i.journal.map((r) => r.seq)) : undefined };

  const c = i.countsFile;
  if (!c) throw new Error("apply_requires_counts_file: run the dry-run first and pass its --counts file");
  if (c.source !== i.sourceLabel || c.fork !== i.forkLabel || c.since !== i.since) throw new Error("counts_file_is_for_a_different_source_fork_or_since");
  const diff = COUNT_KEYS.filter((k) => c.counts[k] !== plan.counts[k]);
  if (diff.length) throw new Error(`counts_changed_since_dry_run: ${diff.join(",")}; re-run the dry-run and read the new counts`);

  for (const st of SCHEMA.filter((x) => FORK_ENSURE.some((n) => x.includes(n)))) await i.fork.execute(st);
  const counts = { ...plan.counts };
  if (i.journal) await bumpJournalSeq(i.fork, Math.max(0, ...i.journal.map((r) => r.seq)));
  for (const op of plan.ops) await i.fork.batch(op.stmts, "write");
  for (const d of plan.deletes) {
    try {
      if (d.unblock.length) await i.fork.batch(d.unblock, "write");
      // The exact deleteAccount batch minus the step-up (the source already proved it): same guards, tombstone, checkpoint, purge event.
      await i.fork.batch(eraseAccountStatements(d.accountId, { ipTrunc: null, uaHash: null }, d.at, true, "account.delete_replayed"), "write");
    } catch {
      counts.account_delete_replayed--;
      counts.replay_blocked++; // never skipped silently: surfaced here and in the exit code
    }
  }
  if (await restoreRecipients(readOnly(i.source)) !== await restoreRecipients(i.fork)) throw new Error("restore_recipient_mismatch");
  await i.fork.execute({ sql: "INSERT INTO audit_log (event) VALUES (?)", args: ["restore.merge"] });
  return { counts, applied: true, exitCode: counts.replay_blocked > 0 ? 1 : 0, floorSeqRequired: i.journal ? Math.max(0, ...i.journal.map((r) => r.seq)) : undefined };
}

// ---- CLI ----------------------------------------------------------------------------------------------------------------

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  const source = arg(argv, "source");
  const fork = arg(argv, "fork");
  const since = Number(arg(argv, "since"));
  if (!source || !fork || !Number.isInteger(since) || since <= 0) {
    console.error("usage: restore-merge.ts --source <url> --fork <url> --since <epoch s> [--counts-out f.json] [--apply --counts f.json] (--journal export.json (+ JOURNAL_KEYS env) | --no-journal)");
    return 2;
  }
  // M5: omitting the journal must be a decision, not an accident: pass --journal <export> (a journal exists) or --no-journal (none was ever deployed).
  if (!arg(argv, "journal") && !argv.includes("--no-journal")) {
    console.error("restore_merge_failed: pass --journal <export.json> (+ JOURNAL_KEYS) when a security journal exists, or --no-journal when none was deployed");
    return 2;
  }
  const apply = argv.includes("--apply");
  const countsPath = arg(argv, "counts");
  try {
    const r = await run({
      source: createClient({ url: source, authToken: env.SOURCE_AUTH_TOKEN }) as unknown as DbClient,
      fork: createClient({ url: fork, authToken: env.FORK_AUTH_TOKEN }) as unknown as DbClient,
      sourceLabel: source,
      forkLabel: fork,
      since,
      apply,
      countsFile: countsPath ? (JSON.parse(readFileSync(countsPath, "utf8")) as CountsFile) : undefined,
      journal: arg(argv, "journal") ? await decryptAll(rowsOf(readFileSync(arg(argv, "journal")!, "utf8")), env.JOURNAL_KEYS ?? "") : undefined,
    });
    console.log(JSON.stringify({ mode: r.applied ? "applied" : "dry-run", counts: r.counts }, null, 2));
    if (r.floorSeqRequired !== undefined) console.log(`floor_seq_required=${r.floorSeqRequired}`);
    if (r.applied && r.floorSeqRequired !== undefined) console.error(`MANDATORY NEXT STEP: set journal_meta.floor_seq to ${r.floorSeqRequired} on the journal D1 (docs/runbooks/security-journal.md); without it the checkpoint can stall forever.`);
    const out = arg(argv, "counts-out");
    if (out && !r.applied) writeFileSync(out, JSON.stringify({ source, fork, since, counts: r.counts } satisfies CountsFile, null, 2));
    if (r.counts.replay_blocked > 0) console.error("replay_blocked: a deletion could not be replayed (owned active client); resolve and re-run");
    return r.exitCode;
  } catch (e) {
    console.error(`restore_merge_failed: ${(e as Error).message}`); // messages are fixed strings and counts, never ids
    return 1;
  }
}

if (process.argv[1] && /restore-merge\.[tj]s$/.test(process.argv[1])) process.exit(await main(process.argv.slice(2), process.env));
