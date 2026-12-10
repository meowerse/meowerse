import type { DbClient } from "./types";

export const SESSION_COOKIE = "__Host-mw_session";
export const TXN_COOKIE = "__Host-mw_txn";
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface Session {
  /** Stored row id: sha256hex(cookie value), never the cookie itself. */
  id: string;
  userId: string;
  accessExp: number;
  createdAt: number;
  expiresAt: number;
}

/** Lowercase hex SHA-256 of the UTF-8 cookie value; what is stored as `sessions.id`. */
export async function sha256hex(v: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Raw cookies are base64url of 32 bytes (43 chars) and can never look like a
// 64-char hex digest, so a hash-shaped cookie is never tried as a legacy raw id
// (otherwise a leaked stored hash could be replayed as a cookie).
const HASH_SHAPE = /^[0-9a-f]{64}$/;

const SELECT_SESSION = `SELECT id, user_id, access_exp, created_at, expires_at FROM sessions WHERE id = ?`;

/** Thrown when the account was erased (lifecycle purge): no session may ever be created for it (spec I6). */
export class AccountDeletedError extends Error {
  constructor() { super("account_deleted"); this.name = "AccountDeletedError"; }
}

/** `i.id` is the raw cookie value; only its hash is stored. OAuth tokens are never persisted. */
export async function createSession(
  db: DbClient,
  i: { id: string; userId: string; accessExp: number; now: number },
): Promise<Session> {
  const hash = await sha256hex(i.id);
  const s: Session = {
    id: hash, userId: i.userId, accessExp: i.accessExp, createdAt: i.now, expiresAt: i.now + SESSION_TTL_MS,
  };
  // Opportunistic prune of expired rows (idx_sessions_expires); no cron needed.
  await db.run("DELETE FROM sessions WHERE expires_at < ?", [i.now]);
  const cols = [s.id, s.userId, s.accessExp, s.createdAt, s.expiresAt];
  // Unconditional (lifecycle I6). D1 serialises writes, so a purge landing between the login's check and this insert still wins: 0 rows.
  const n = await db.run(
    `INSERT INTO sessions (id, user_id, access_token, refresh_token, access_exp, created_at, expires_at)
     SELECT ?, ?, '', NULL, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub = ?)`,
    [...cols, s.userId],
  );
  if (n === 0) throw new AccountDeletedError();
  return s;
}

export function toSession(row: Record<string, unknown>): Session {
  return {
    id: String(row.id), userId: String(row.user_id),
    accessExp: Number(row.access_exp), createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
  };
}

export async function getSession(db: DbClient, cookie: string, now: number): Promise<Session | null> {
  if (!cookie) return null;
  const hash = await sha256hex(cookie);
  let row = await db.first(SELECT_SESSION, [hash]);
  if (!row && !HASH_SHAPE.test(cookie)) {
    const legacy = await db.first(SELECT_SESSION, [cookie]);
    if (legacy) {
      if (Number(legacy.expires_at) < now) {
        await db.run("DELETE FROM sessions WHERE id = ?", [cookie]);
        return null;
      }
      // Migrate in place: hash the id and blank any stored tokens. A concurrent
      // first use matches 0 rows here; the re-read by hash covers that.
      await db.run(
        "UPDATE sessions SET id = ?, access_token = '', refresh_token = NULL WHERE id = ?",
        [hash, cookie],
      );
      row = await db.first(SELECT_SESSION, [hash]);
    } else {
      // A concurrent first use may have migrated the row between our two lookups.
      row = await db.first(SELECT_SESSION, [hash]);
    }
  }
  if (!row) return null;
  if (Number(row.expires_at) < now) {
    await db.run("DELETE FROM sessions WHERE id = ?", [hash]);
    return null;
  }
  return toSession(row);
}

/** Deletes the hashed row and any legacy raw-id row for this cookie. */
export async function deleteSession(db: DbClient, cookie: string): Promise<void> {
  if (!cookie) return;
  const hash = await sha256hex(cookie);
  await db.run("DELETE FROM sessions WHERE id = ?", [hash]);
  if (!HASH_SHAPE.test(cookie)) await db.run("DELETE FROM sessions WHERE id = ?", [cookie]);
}

/**
 * Local sign-out of ONE device, always (lifecycle 4.1): the session delete and the report to Auth's session
 * revocation list are ONE batch. The outbox row is written only when a session row exists, so unauthenticated
 * cookie spam cannot grow the table. Auth never sees a plain local logout otherwise (F3).
 */
export async function localLogout(db: DbClient, cookie: string, now: number): Promise<boolean> {
  if (!cookie) return false;
  const hash = await sha256hex(cookie);
  const legacy = HASH_SHAPE.test(cookie) ? hash : cookie;
  const stmts = [
    { sql: "INSERT OR IGNORE INTO rp_logout_outbox (session_id, revoked_at) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id IN (?, ?))", params: [hash, now, hash, legacy] },
    { sql: "DELETE FROM sessions WHERE id IN (?, ?)", params: [hash, legacy] },
  ];
  // True only when this call wrote an outbox row (a live session existed): the caller sends the report inline then, never for a forged cookie.
  if (db.batch) return ((await db.batch(stmts))[0] ?? 0) > 0;
  const wrote = await db.run(stmts[0]!.sql, stmts[0]!.params);
  await db.run(stmts[1]!.sql, stmts[1]!.params);
  return Number(wrote ?? 0) > 0;
}

/** __Host- cookie: httpOnly, Secure, SameSite=Lax, Path=/, no Domain (host-scoped). */
export function sessionCookie(id: string): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${id}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function clearCookie(name: string): string {
  return `${name}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
