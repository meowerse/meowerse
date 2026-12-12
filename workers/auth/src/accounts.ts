import { validatePassword } from "@meowerse/auth-shared";
import { hashPassword, verifyPassword, DEFAULT_PBKDF2, type Pbkdf2Params } from "./crypto";
import { randomId } from "./security";
import { IDLE_TTL, ABSOLUTE_TTL } from "./session";
import { accountPresent, allOf, sessionLive, guardedInsert, type Guard } from "./codeguard";
import { enqueueStmt, checkpointStmt } from "./lifecycle";
import { journalStmt } from "./journal";
import type { DbClient } from "./types";

const USERNAME_RE = /^[a-zA-Z0-9_]{3,32}$/;

export interface SignupInput {
  username: string;
  password: string;
  displayName?: string;
}
export type SignupResult = { ok: true; accountId: string } | { ok: false; error: string };

export interface SignupOpts {
  pbkdf2?: Pbkdf2Params;
}

/**
 * Create a password account (spec §4, §7). Validates username + password, fails
 * with a generic "unavailable" if the username is taken, then writes the
 * account + PBKDF2 credential. (Recovery codes were removed 2026-11-26: none are generated.)
 */
export async function signup(db: DbClient, input: SignupInput, opts: SignupOpts = {}): Promise<SignupResult> {
  const username = (input.username ?? "").trim();
  if (!USERNAME_RE.test(username)) return { ok: false, error: "invalid username" };
  // Reserved: account ids look like acct_…, and Meowsenger shows a username-less account
  // by its id, so a username shaped like an id could pose as that account.
  if (/^acct_/i.test(username)) return { ok: false, error: "invalid username" };
  const pw = validatePassword(input.password);
  if (!pw.ok) return { ok: false, error: pw.error };

  const existing = await db.execute({ sql: "SELECT id FROM accounts WHERE username = ?", args: [username] });
  if (existing.rows.length > 0) return { ok: false, error: "unavailable" };

  const accountId = "acct_" + randomId(16);
  const phc = await hashPassword(pw.password, opts.pbkdf2 ?? DEFAULT_PBKDF2);
  await db.execute({
    sql: "INSERT INTO accounts (id, username, display_name) VALUES (?, ?, ?)",
    args: [accountId, username, input.displayName ?? username],
  });
  await db.execute({
    sql: "INSERT INTO password_credentials (account_id, phc) VALUES (?, ?)",
    args: [accountId, phc],
  });

  return { ok: true, accountId };
}

/**
 * Canonical dummy PHC (default params). A login for an unknown username runs a
 * full verify against this so CPU + wall-time are account-independent — the
 * structural half of enumeration-safety (spec §10/#7). Salt/hash are arbitrary;
 * only the rounds/iter (the cost) must mirror real credentials.
 */
export const DEFAULT_DUMMY_PHC =
  `pbkdf2$sha256$${DEFAULT_PBKDF2.rounds}$${DEFAULT_PBKDF2.iter}$` +
  "AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export interface LoginInput {
  username: string;
  password: string;
}
/** On failure `accountId` is set only when the username exists (for the audit log; never exposed to clients). */
export type LoginResult = { ok: true; accountId: string } | { ok: false; accountId?: string };

/**
 * Verify username + password. On a missing user OR a missing credential it still
 * runs a verify against the dummy PHC, so the response time does not reveal
 * whether the account exists.
 */
export async function loginVerify(
  db: DbClient,
  input: LoginInput,
  opts: { dummyPhc?: string } = {},
): Promise<LoginResult> {
  const username = (input.username ?? "").trim();
  const dummy = opts.dummyPhc ?? DEFAULT_DUMMY_PHC;

  // One round-trip: account id + its password hash (null if account or credential
  // is missing). Either miss still runs a dummy verify so wall-time is
  // account-independent (enumeration-safety, spec §10/#7).
  const res = await db.execute({
    sql: `SELECT a.id AS id,
                 (SELECT phc FROM password_credentials p WHERE p.account_id = a.id) AS phc
          FROM accounts a WHERE a.username = ?`,
    args: [username],
  });
  const row = res.rows[0];
  if (!row || row.phc == null) {
    await verifyPassword(input.password, dummy);
    return row ? { ok: false, accountId: String(row.id) } : { ok: false };
  }
  const ok = await verifyPassword(input.password, String(row.phc));
  return ok ? { ok: true, accountId: String(row.id) } : { ok: false, accountId: String(row.id) };
}

/**
 * The authoritative `verified` value: derived LIVE from the existence of a
 * Telegram link, never read from the `accounts.verified` mirror (spec §10/#9).
 */
export async function deriveVerified(db: DbClient, accountId: string): Promise<boolean> {
  const res = await db.execute({ sql: "SELECT 1 FROM telegram_links WHERE account_id = ? LIMIT 1", args: [accountId] });
  return res.rows.length > 0;
}

// --- account self-service (spec R14) ---

export interface AccountInfo {
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  hasPassword: boolean;
}

/** Profile + whether a password credential exists (telegram-only accounts have
 *  none) — folded into ONE round-trip via an EXISTS subquery. */
export async function getAccountInfo(db: DbClient, accountId: string): Promise<AccountInfo | null> {
  const a = await db.execute({
    sql: `SELECT username, display_name, avatar_url,
                 EXISTS(SELECT 1 FROM password_credentials p WHERE p.account_id = ?) AS has_password
          FROM accounts WHERE id = ?`,
    args: [accountId, accountId],
  });
  const row = a.rows[0];
  if (!row) return null;
  return {
    username: row.username == null ? null : String(row.username),
    displayName: row.display_name == null ? null : String(row.display_name),
    avatarUrl: row.avatar_url == null ? null : String(row.avatar_url),
    hasPassword: Number(row.has_password) === 1,
  };
}

export interface AccountDetail extends AccountInfo {
  verified: boolean;
  telegram: { linked: boolean; username: string | null };
}

/**
 * Everything the account page renders — profile + password/telegram/verified +
 * in ONE query. Replaces getAccountInfo +
 * deriveVerified + getTelegramLink (3 hops). `verified` is
 * the LIVE existence of a telegram link (never the accounts.verified mirror),
 * which is also exactly "telegram linked".
 */
export async function getAccountDetail(db: DbClient, accountId: string): Promise<AccountDetail | null> {
  const r = await db.execute({
    sql: `SELECT a.username, a.display_name, a.avatar_url,
                 EXISTS(SELECT 1 FROM password_credentials p WHERE p.account_id = a.id) AS has_password,
                 (SELECT telegram_username FROM telegram_links t WHERE t.account_id = a.id) AS telegram_username,
                 EXISTS(SELECT 1 FROM telegram_links t WHERE t.account_id = a.id) AS verified
          FROM accounts a WHERE a.id = ?`,
    args: [accountId],
  });
  const row = r.rows[0];
  if (!row) return null;
  const verified = Number(row.verified) === 1;
  return {
    username: row.username == null ? null : String(row.username),
    displayName: row.display_name == null ? null : String(row.display_name),
    avatarUrl: row.avatar_url == null ? null : String(row.avatar_url),
    hasPassword: Number(row.has_password) === 1,
    verified,
    telegram: { linked: verified, username: row.telegram_username == null ? null : String(row.telegram_username) },
  };
}

/** Change password — verify the current one, validate + hash the new one. */
export async function changePassword(
  db: DbClient,
  i: {
    accountId: string; currentPassword: string; newPassword: string; pbkdf2?: Pbkdf2Params; sessionIdHash: string;
    newSession: { idHash: string; csrf: string; now: number };
    /** LIFECYCLE_EVENTS on: append the back-channel logout event to the same batch (conditioned on OUR new hash being current). */
    lifecycle?: boolean;
  },
): Promise<{ ok: boolean; error?: string }> {
  const cred = await db.execute({ sql: "SELECT phc FROM password_credentials WHERE account_id = ?", args: [i.accountId] });
  const row = cred.rows[0];
  if (!row) return { ok: false, error: "no_password" };
  const oldPhc = String(row.phc);
  if (!(await verifyPassword(i.currentPassword, oldPhc))) return { ok: false, error: "wrong_password" };
  const pw = validatePassword(i.newPassword);
  if (!pw.ok) return { ok: false, error: pw.error };
  const phc = await hashPassword(pw.password, i.pbkdf2 ?? DEFAULT_PBKDF2);
  const ns = i.newSession;
  // The verify + hash above take ~1 s, so everything is re-checked INSIDE the batch. Statement 0 is the gate: it only
  // writes while the credential is still the one we verified (no lost update between two submits) AND the calling session
  // is still live (a session revoked meanwhile cannot mint a new one). Every later statement is guarded on OUR new hash
  // being the current one (salted, so unique): a loser of the race changes nothing and can never revoke the winner's
  // fresh session. Atomic: the user never ends with zero or two valid sessions.
  const ours: Guard = { sql: "EXISTS (SELECT 1 FROM password_credentials WHERE account_id = ? AND phc = ?)", args: [i.accountId, phc] };
  const gate = allOf({ sql: "phc = ?", args: [oldPhc] }, sessionLive(i.sessionIdHash, i.accountId, ns.now));
  const res = await db.batch(
    [
      { sql: `UPDATE password_credentials SET phc = ? WHERE account_id = ? AND ${gate.sql}`, args: [phc, i.accountId, ...gate.args] },
      { sql: `UPDATE sessions SET revoked_at = datetime('now') WHERE account_id = ? AND revoked_at IS NULL AND ${ours.sql}`, args: [i.accountId, ...ours.args] },
      {
        // auth_time = now / amr = pwd: the user just proved the password (same shape as rotateSession).
        sql: `INSERT INTO sessions (id_hash, account_id, auth_time, amr, csrf_token, idle_expires_at, absolute_expires_at)
              SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${accountPresent(i.accountId).sql} AND ${ours.sql}`,
        args: [ns.idHash, i.accountId, ns.now, "pwd", ns.csrf, ns.now + IDLE_TTL, ns.now + ABSOLUTE_TTL, i.accountId, ...ours.args],
      },
      // DELETE (not "mark used"): a used row would make the holder's next refresh look like token REUSE and raise a
      // false token.reuse_detected audit. With no row it is a plain invalid_grant.
      { sql: `DELETE FROM refresh_tokens WHERE account_id = ? AND ${ours.sql}`, args: [i.accountId, ...ours.args] },
      { sql: `UPDATE access_tokens SET revoked_at = datetime('now') WHERE account_id = ? AND revoked_at IS NULL AND ${ours.sql}`, args: [i.accountId, ...ours.args] },
      // The checkpoint commits iff the password change did (same guard), and is written whether or not events are on.
      checkpointStmt(i.accountId, ns.now, ours),
      // The logout event commits iff the password change did (guarded like every statement above), so a loser of the race enqueues nothing.
      ...(i.lifecycle ? [enqueueStmt("logout", i.accountId, ns.now, ours)] : []),
      // Journal records last, same guard: a loser of the race writes none (design 2026-12-10 §1.2).
      journalStmt("acct_revoked", { a: i.accountId, rb: ns.now }, ns.now, ours),
      journalStmt("password_changed", { a: i.accountId }, ns.now, ours),
    ],
    "write",
  );
  if ((res[0]?.rowsAffected ?? 0) !== 1) {
    // Nothing was written. Say why (read-only): account deleted, session no longer live, or someone else changed the password first.
    if (!(await accountExists(db, i.accountId))) return { ok: false, error: "account_gone" };
    const live = await db.execute({ sql: `SELECT ${sessionLive(i.sessionIdHash, i.accountId, ns.now).sql} AS live`, args: sessionLive(i.sessionIdHash, i.accountId, ns.now).args });
    return { ok: false, error: Number(live.rows[0]?.live) === 1 ? "conflict" : "no_session" };
  }
  if ((res[2]?.rowsAffected ?? 0) !== 1) return { ok: false, error: "account_gone" };
  return { ok: true };
}

/** The step-up confirmation that authorises ONE deletion: bound to the account, the session, and an expiry. */
export interface DeleteConfirmation {
  tokenHash: string;
  sessionIdHash: string;
  now: number;
}

/** Lifetime of a delete confirmation token, seconds. */
export const DELETE_CONFIRM_TTL = 300;

/**
 * Check the account's current password. "none" = the account has no password credential (Telegram-only).
 * A wrong/missing password costs the same PBKDF2 verify (dummy PHC when absent is unnecessary: this
 * runs only for an already-authenticated session, so there is no account-enumeration surface).
 */
export async function verifyAccountPassword(db: DbClient, accountId: string, password: string): Promise<"ok" | "wrong" | "none"> {
  const cred = await db.execute({ sql: "SELECT phc FROM password_credentials WHERE account_id = ?", args: [accountId] });
  const row = cred.rows[0];
  if (!row) return "none";
  return (await verifyPassword(password, String(row.phc))) ? "ok" : "wrong";
}

/**
 * Store a new single-use delete confirmation (only the SHA-256 of the token) bound to this account + session, and
 * invalidate every earlier unused one for the account. ONE write batch; the insert is guarded on the account
 * existing and the session being live, so nothing is written for a deleted account / revoked session.
 * Returns false when nothing was issued.
 */
export async function issueDeleteConfirmation(
  db: DbClient,
  i: { accountId: string; sessionIdHash: string; tokenHash: string; now: number },
): Promise<boolean> {
  const guard = allOf(accountPresent(i.accountId), sessionLive(i.sessionIdHash, i.accountId, i.now));
  const res = await db.batch(
    [
      { sql: "DELETE FROM account_delete_confirmations WHERE account_id = ? AND used_at IS NULL", args: [i.accountId] },
      guardedInsert(
        "account_delete_confirmations",
        "token_hash, account_id, session_id_hash, created_at, expires_at",
        "?, ?, ?, ?, ?",
        [i.tokenHash, i.accountId, i.sessionIdHash, i.now, i.now + DELETE_CONFIRM_TTL],
        guard,
      ),
    ],
    "write",
  );
  return (res[1]?.rowsAffected ?? 0) === 1;
}

/** Read-only probe (after a failed delete batch): is this confirmation still usable for this account + session? */
export async function deleteConfirmationUsable(db: DbClient, accountId: string, c: DeleteConfirmation): Promise<boolean> {
  const live = sessionLive(c.sessionIdHash, accountId, c.now);
  const r = await db.execute({
    sql: `SELECT 1 FROM account_delete_confirmations WHERE token_hash = ? AND account_id = ? AND session_id_hash = ? AND used_at IS NULL AND expires_at > ? AND ${live.sql}`,
    args: [c.tokenHash, accountId, c.sessionIdHash, c.now, ...live.args],
  });
  return r.rows.length > 0;
}

/**
 * The erasure statements of deleteAccount after the step-up confirmation (shared with the break-glass Auth restore merge,
 * which replays a source-side deletion into a restored fork with the SAME batch). `auditEvent` is the audit row written last;
 * `at` is the tombstone / checkpoint / purge-event time; `enqueue` adds the purge event (a no-op without a verified recipient).
 */
export function eraseAccountStatements(
  accountId: string,
  audit: { ipTrunc: string | null; uaHash: string | null },
  at: number,
  enqueue: boolean,
  auditEvent = "account.delete",
): { sql: string; args: unknown[] }[] {
  const owned = "(SELECT client_id FROM oauth_clients WHERE owner_account_id = ?)";
  const stmts: { sql: string; args: unknown[] }[] = [];
  stmts.push(
    // In-batch guard: an ACTIVE owned client (created after the handler's pre-check) must never be
    // hard-deleted silently. This inserts a row with a NULL (NOT NULL) `event` only when one exists, so
    // the constraint error aborts and rolls back the WHOLE batch. With none it inserts nothing.
    {
      sql: "INSERT INTO audit_log (event) SELECT NULL WHERE EXISTS (SELECT 1 FROM oauth_clients WHERE owner_account_id = ? AND deleted_at IS NULL)",
      args: [accountId],
    },
    { sql: `DELETE FROM oauth_client_secrets WHERE client_id IN ${owned}`, args: [accountId] },
    { sql: `DELETE FROM oauth_client_redirect_uris WHERE client_id IN ${owned}`, args: [accountId] },
    // Owned clients are all soft-deleted here (guard above): every user's codes/tokens/consents for them are dead.
    { sql: `DELETE FROM oauth_codes WHERE client_id IN ${owned}`, args: [accountId] },
    { sql: `DELETE FROM access_tokens WHERE client_id IN ${owned}`, args: [accountId] },
    { sql: `DELETE FROM refresh_tokens WHERE client_id IN ${owned}`, args: [accountId] },
    { sql: `DELETE FROM consents WHERE client_id IN ${owned}`, args: [accountId] },
  );
  const accountKeyed = [
    // recovery_codes: legacy table kept (phase 2 = owner-approved drop); rows of existing accounts still erased here.
    "recovery_codes", "password_credentials", "telegram_links", "sessions",
    "consents", "access_tokens", "refresh_tokens",
    "oauth_codes", "login_requests", "login_tickets", "account_delete_confirmations",
  ];
  for (const tbl of accountKeyed) {
    stmts.push({ sql: `DELETE FROM ${tbl} WHERE account_id = ?`, args: [accountId] });
  }
  // management_tokens is keyed by owner_account_id (no account_id column).
  stmts.push({ sql: "DELETE FROM management_tokens WHERE owner_account_id = ?", args: [accountId] });
  stmts.push({ sql: "DELETE FROM oauth_clients WHERE owner_account_id = ?", args: [accountId] });
  // The tombstone goes BEFORE the accounts DELETE so `changes()` in the audit statement still refers to that DELETE.
  // Its primary key makes a second concurrent deleter abort the whole batch: the purge is enqueued at most once.
  // Tombstone + checkpoint are written ALWAYS (restore witnesses, design §2.1); only the purge event is flag-gated.
  stmts.push({ sql: "INSERT INTO account_tombstones (account_id, deleted_at) VALUES (?, ?)", args: [accountId, at] });
  stmts.push(checkpointStmt(accountId, at));
  stmts.push({ sql: "DELETE FROM accounts WHERE id = ?", args: [accountId] });
  // LAST: the audit row commits iff the deletion committed (same columns as recordAudit writes).
  // `changes() = 1` (rows changed by the immediately preceding accounts DELETE) makes a concurrent
  // double submit write no second row: only the batch that actually deleted the account audits it.
  stmts.push({
    sql: "INSERT INTO audit_log (event, account_id, client_id, ip_trunc, ua_hash) SELECT ?, ?, ?, ?, ? WHERE changes() = 1",
    args: [auditEvent, accountId, null, audit.ipTrunc, audit.uaHash],
  });
  // After the audit row: reaching here means every guard above held, so the purge row exists iff the deletion committed (I1).
  if (enqueue) {
    // Restore copies outstanding purges first. Fill only missing recipients in the deletion batch.
    const guard = auditEvent === "account.delete_replayed" ? {
      sql: "NOT EXISTS (SELECT 1 FROM lifecycle_outbox o WHERE o.recipient = r.client_id AND o.kind = 'purge' AND o.sub = ? AND o.state IN ('pending','dead'))",
      args: [accountId],
    } : undefined;
    stmts.push(enqueueStmt("purge", accountId, at, guard));
  }
  // The batch aborts as a whole (tombstone PK / active-client guard), so this record commits iff the deletion did.
  stmts.push(journalStmt("acct_deleted", { a: accountId }, at));
  return stmts;
}

/**
 * Erase an account and everything it owns, ATOMICALLY: every DELETE runs in ONE
 * `db.batch(..., "write")` transaction (BEGIN IMMEDIATE), so a mid-sequence
 * failure rolls the whole erasure back and a concurrent token issuance is
 * serialized against it. The guarded token inserts (INSERT ... SELECT WHERE
 * EXISTS(code unconsumed / refresh unused)) cannot write from codes / refresh
 * tokens that existed at deletion, because this transaction removes those rows.
 * Fresh credential INSERTs (sessions, oauth_codes, consents, Telegram links, OAuth
 * clients + children, management tokens, access/refresh tokens) are guarded in-statement on the account
 * still existing (see codeguard.ts `accountPresent`), so none can be written after this commits. Owned-client
 * children are deleted via subqueries on `oauth_clients.owner_account_id`, so
 * nothing depends on a prior read. Children first; `oauth_clients` then
 * `accounts` last. `audit_log` rows are intentionally kept (the account.delete row is the LAST
 * statement of the same batch). Table names below are a fixed allow-list (never user input).
 */
export async function deleteAccount(
  db: DbClient,
  accountId: string,
  audit: { ipTrunc: string | null; uaHash: string | null } = { ipTrunc: null, uaHash: null },
  confirm: DeleteConfirmation,
  /** LIFECYCLE_EVENTS on: the purge event in the SAME batch (it commits iff the deletion did). Tombstone + checkpoint are always written (at `confirm.now` when absent). */
  lifecycle?: { now: number },
): Promise<void> {
  const stmts: { sql: string; args: unknown[] }[] = [];
  // Single-use confirmation, consumed atomically INSIDE the batch (REQUIRED): the UPDATE
  // wins only for an unused, unexpired token bound to this account AND this session; the next statement then
  // aborts the whole batch (NOT NULL violation) when it changed nothing. Two racing requests with the same
  // token serialize on the write transaction, so exactly one consumes it.
  // The UPDATE also requires the session to still be live (unrevoked, unexpired, account present): a logout in
  // another tab between the handler's lookup and this batch makes it change nothing.
  const live = sessionLive(confirm.sessionIdHash, accountId, confirm.now);
  stmts.push(
    {
      sql: `UPDATE account_delete_confirmations SET used_at = ? WHERE token_hash = ? AND account_id = ? AND session_id_hash = ? AND used_at IS NULL AND expires_at > ? AND ${live.sql}`,
      args: [confirm.now, confirm.tokenHash, accountId, confirm.sessionIdHash, confirm.now, ...live.args],
    },
    { sql: "INSERT INTO audit_log (event) SELECT NULL WHERE changes() = 0", args: [] },
  );
  stmts.push(...eraseAccountStatements(accountId, audit, lifecycle?.now ?? confirm.now, !!lifecycle));
  await db.batch(stmts, "write");
}

export interface RevokeAllInput {
  accountId: string;
  /** The caller's own session. Omit (bot "not me" path) to end every session of the account. */
  current?: { sessionIdHash: string; newSession: { idHash: string; csrf: string } };
  now: number;
  /** LIFECYCLE_EVENTS on: back-channel logout event in the same batch. */
  lifecycle: boolean;
  audit?: { ipTrunc: string | null; uaHash: string | null };
}

/**
 * Sign out everywhere (spec §7): ONE write batch that ends every session of the account except a freshly minted copy of the
 * caller's own, deletes the account's refresh tokens (a delete, not "used": no false reuse alert), revokes its access
 * tokens and pending delete confirmations, enqueues the logout event and writes the audit row. The new session copies the
 * ORIGINAL auth_time/amr (a revoke never makes a session look fresher) and is inserted only while the caller's session is
 * still live; otherwise the batch aborts and nothing changes ("no_session").
 */
export async function revokeAllForAccount(db: DbClient, i: RevokeAllInput): Promise<{ ok: true } | { ok: false; error: "no_session" }> {
  const stmts: { sql: string; args: unknown[] }[] = [];
  const keep = i.current?.newSession.idHash ?? null;
  if (i.current) {
    const { sessionIdHash, newSession } = i.current;
    stmts.push(
      {
        sql: `INSERT INTO sessions (id_hash, account_id, auth_time, amr, csrf_token, idle_expires_at, absolute_expires_at)
              SELECT ?, s.account_id, s.auth_time, s.amr, ?, MIN(?, s.absolute_expires_at), s.absolute_expires_at FROM sessions s
              WHERE s.id_hash = ? AND s.account_id = ? AND s.revoked_at IS NULL AND s.idle_expires_at >= ? AND s.absolute_expires_at >= ?
                AND EXISTS (SELECT 1 FROM accounts WHERE id = ?)`,
        args: [newSession.idHash, newSession.csrf, i.now + IDLE_TTL, sessionIdHash, i.accountId, i.now, i.now, i.accountId],
      },
      // The caller's session is no longer live (revoked in another tab): abort the whole batch (NOT NULL violation).
      { sql: "INSERT INTO audit_log (event) SELECT NULL WHERE changes() = 0", args: [] },
    );
  }
  stmts.push(
    { sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE account_id = ? AND revoked_at IS NULL AND id_hash IS NOT ?", args: [i.accountId, keep] },
    { sql: "DELETE FROM refresh_tokens WHERE account_id = ?", args: [i.accountId] },
    { sql: "UPDATE access_tokens SET revoked_at = datetime('now') WHERE account_id = ? AND revoked_at IS NULL", args: [i.accountId] },
    { sql: "DELETE FROM account_delete_confirmations WHERE account_id = ?", args: [i.accountId] },
  );
  stmts.push(checkpointStmt(i.accountId, i.now));
  if (i.lifecycle) stmts.push(enqueueStmt("logout", i.accountId, i.now));
  stmts.push(journalStmt("acct_revoked", { a: i.accountId, rb: i.now }, i.now));
  stmts.push({
    sql: "INSERT INTO audit_log (event, account_id, ip_trunc, ua_hash) VALUES ('sessions.revoke_all', ?, ?, ?)",
    args: [i.accountId, i.audit?.ipTrunc ?? null, i.audit?.uaHash ?? null],
  });
  try {
    await db.batch(stmts, "write");
  } catch (e) {
    // Only the in-batch abort means "caller's session gone"; anything else (outage) must surface: never a false success.
    if (i.current && /NOT NULL constraint failed: audit_log\.event/.test(String((e as { message?: unknown } | null)?.message ?? ""))) return { ok: false, error: "no_session" };
    throw e;
  }
  return { ok: true };
}

/** Active (not soft-deleted) clients owned by the account; deletion is refused while any exist. */
export async function ownsActiveClients(db: DbClient, accountId: string): Promise<boolean> {
  const r = await db.execute({
    sql: "SELECT client_id FROM oauth_clients WHERE owner_account_id = ? AND deleted_at IS NULL",
    args: [accountId],
  });
  return r.rows.length > 0;
}

export async function accountExists(db: DbClient, accountId: string): Promise<boolean> {
  const r = await db.execute({ sql: "SELECT 1 FROM accounts WHERE id = ?", args: [accountId] });
  return r.rows.length > 0;
}
