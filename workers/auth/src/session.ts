import { sha256Hex } from "./crypto";
import { randomId } from "./security";
import { accountPresent } from "./codeguard";
import { revokeFamiliesStmts } from "./refresh";
import type { DbClient } from "./types";

/** Idle (sliding) and absolute session lifetimes, in seconds (spec §3, §7). */
export const IDLE_TTL = 14 * 24 * 3600;
export const ABSOLUTE_TTL = 30 * 24 * 3600;

export interface IssueInput {
  accountId: string;
  amr: string; // 'pwd' | 'tg'
  authTime: number;
  now: number;
}
export interface IssuedSession {
  rawId: string; // goes in the __Host-mw_sess cookie; never stored
  csrf: string;
  idHash: string;
}

/** Fresh session ids: the raw cookie value (never stored), its SHA-256 (the stored key) and a CSRF token. */
export async function mintSessionIds(): Promise<IssuedSession> {
  const rawId = randomId(32);
  return { rawId, idHash: await sha256Hex(rawId), csrf: randomId(24) };
}

/**
 * Issue a session: a 256-bit opaque id (cookie) whose SHA-256 is the stored key.
 * The insert is conditional on the account still existing (checked inside the
 * statement, so it cannot interleave with deleteAccount); returns null when the
 * account is gone and nothing was written.
 */
export async function issueSession(db: DbClient, input: IssueInput): Promise<IssuedSession | null> {
  const { rawId, idHash, csrf } = await mintSessionIds();
  const exists = accountPresent(input.accountId);
  const res = await db.execute({
    sql: `INSERT INTO sessions (id_hash, account_id, auth_time, amr, csrf_token, idle_expires_at, absolute_expires_at)
          SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${exists.sql}`,
    args: [idHash, input.accountId, input.authTime, input.amr, csrf, input.now + IDLE_TTL, input.now + ABSOLUTE_TTL, ...exists.args],
  });
  if ((res.rowsAffected ?? 0) !== 1) return null;
  return { rawId, csrf, idHash };
}

export interface SessionView {
  accountId: string;
  authTime: number;
  csrf: string;
  amr: string | null;
}

/**
 * Resolve a session cookie to its account. Returns null when the row is absent,
 * revoked, past either expiry, or its account no longer exists (a leftover row
 * for a deleted account is treated as no session; same single query). On a hit, rolls the idle window forward.
 *
 * The idle-window roll is an idempotent, non-user-visible keep-alive write. When
 * an `ExecutionContext` is threaded through (prod), it is fired off the response
 * path via `ctx.waitUntil` so the read is the only blocking DB hop; without one
 * (tests, or handlers that don't thread ctx) it is awaited inline as before.
 */
export async function lookupSession(
  db: DbClient,
  rawId: string | undefined,
  now: number,
  ctx?: ExecutionContext,
): Promise<SessionView | null> {
  if (!rawId) return null;
  const idHash = await sha256Hex(rawId);
  const res = await db.execute({
    sql: `SELECT account_id, auth_time, csrf_token, amr, idle_expires_at, absolute_expires_at, revoked_at
          FROM sessions WHERE id_hash = ?
            AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = sessions.account_id)`,
    args: [idHash],
  });
  const row = res.rows[0];
  if (!row) return null;
  if (row.revoked_at != null) return null;
  if (now > Number(row.idle_expires_at) || now > Number(row.absolute_expires_at)) return null;
  if (ctx) ctx.waitUntil(rollIdle(db, idHash, now));
  else await rollIdle(db, idHash, now);
  return {
    accountId: String(row.account_id),
    authTime: Number(row.auth_time),
    csrf: String(row.csrf_token),
    amr: row.amr == null ? null : String(row.amr),
  };
}

/** Roll the idle (sliding) window forward. Split out so hot reads can fire it
 *  off the response path (ctx.waitUntil) instead of blocking on it. */
export async function rollIdle(db: DbClient, idHash: string, now: number): Promise<void> {
  await db.execute({
    sql: "UPDATE sessions SET last_seen = datetime('now'), idle_expires_at = ? WHERE id_hash = ?",
    args: [now + IDLE_TTL, idHash],
  });
}

export interface Whoami {
  username: string | null;
  displayName: string | null;
  verified: boolean;
  idHash: string;
}

/**
 * One-round-trip whoami for /api/session (the header calls it on every page).
 * Validates the session (unrevoked, within both expiries) AND fetches the
 * display fields + LIVE `verified` (existence of a telegram link) in a SINGLE
 * query — replacing lookupSession + getAccountInfo + deriveVerified (5 hops).
 * Does NOT roll the idle window; the caller fires rollIdle() off the response
 * path so the whoami read is the only blocking DB hop.
 */
export async function whoami(db: DbClient, rawId: string | undefined, now: number): Promise<Whoami | null> {
  if (!rawId) return null;
  const idHash = await sha256Hex(rawId);
  const res = await db.execute({
    sql: `SELECT a.username AS username, a.display_name AS display_name,
                 EXISTS(SELECT 1 FROM telegram_links t WHERE t.account_id = s.account_id) AS verified
          FROM sessions s JOIN accounts a ON a.id = s.account_id
          WHERE s.id_hash = ? AND s.revoked_at IS NULL
            AND s.idle_expires_at > ? AND s.absolute_expires_at > ?
          LIMIT 1`,
    args: [idHash, now, now],
  });
  const row = res.rows[0];
  if (!row) return null;
  return {
    username: row.username == null ? null : String(row.username),
    displayName: row.display_name == null ? null : String(row.display_name),
    verified: Number(row.verified) === 1,
    idHash,
  };
}

/**
 * Server-side revoke (logout) — a stolen cookie dies immediately, and so do the token families minted from this session
 * (oauth_codes.session_id_hash -> jti_family): their refresh tokens are marked revoked and their access tokens revoked, in the
 * SAME transaction. A refresh racing the logout either commits first (its successors share the family and are revoked here)
 * or loses its guard (the refresh row is revoked) and mints nothing.
 * Limit: families minted under a session id that was LATER rotated (re-login, Telegram link) stay bound to the old id;
 * sign-out-everywhere (account-wide) ends those.
 */
export async function revokeSession(db: DbClient, rawId: string): Promise<void> {
  const idHash = await sha256Hex(rawId);
  await db.batch(
    [
      { sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE id_hash = ?", args: [idHash] },
      ...revokeFamiliesStmts({ sql: "(SELECT jti_family FROM oauth_codes WHERE session_id_hash = ?)", args: [idHash] }),
    ],
    "write",
  );
}

/**
 * Rotate the session id when `accountId` re-authenticates (today: password login),
 * revoking the old row and issuing a fresh one for the same account. Returns null
 * (caller issues a new session or forces re-auth) if the old session is already gone,
 * belongs to a DIFFERENT account (it is revoked, never renewed), or its account was
 * deleted.
 */
export async function rotateSession(
  db: DbClient,
  oldRawId: string,
  input: { now: number; authTime?: number; accountId: string },
): Promise<IssuedSession | null> {
  const view = await lookupSession(db, oldRawId, input.now);
  if (!view) return null;
  // Rotation keeps the OLD session's account, so it is only valid when the caller just
  // authenticated that same account. Logging in as a different account must never renew
  // (and freshen auth_time on) the previous account's session: revoke it and let the caller
  // issue a new session for the account that actually authenticated.
  if (view.accountId !== input.accountId) {
    await revokeSession(db, oldRawId);
    return null;
  }
  // The old-row revoke and the new-row insert are both known up front (no
  // read-decide-write), so fire them as ONE batch instead of two round-trips.
  const oldHash = await sha256Hex(oldRawId);
  const { rawId, idHash, csrf } = await mintSessionIds();
  const exists = accountPresent(view.accountId);
  const res = await db.batch(
    [
      { sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE id_hash = ?", args: [oldHash] },
      {
        sql: `INSERT INTO sessions (id_hash, account_id, auth_time, amr, csrf_token, idle_expires_at, absolute_expires_at)
              SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${exists.sql}`,
        args: [idHash, view.accountId, input.authTime ?? view.authTime, view.amr ?? "pwd", csrf, input.now + IDLE_TTL, input.now + ABSOLUTE_TTL, ...exists.args],
      },
      // Families minted under the old id stay revocable by logout: re-bind CONSUMED codes only (a pending code must not become live again).
      { sql: "UPDATE oauth_codes SET session_id_hash = ? WHERE session_id_hash = ? AND consumed_at IS NOT NULL AND EXISTS (SELECT 1 FROM sessions WHERE id_hash = ?)", args: [idHash, oldHash, idHash] },
    ],
    "write",
  );
  // The account vanished between the lookup and the insert: nothing was issued (caller forces re-auth).
  if ((res[1]?.rowsAffected ?? 0) !== 1) return null;
  return { rawId, csrf, idHash };
}
