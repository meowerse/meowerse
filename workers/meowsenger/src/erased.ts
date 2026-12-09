import type { DbClient } from "./types";

/**
 * Erased-subject guards (lifecycle design 4.1). UNCONDITIONAL: no flag. D1 serialises writes, so a purge Phase A that
 * lands between a request's read and its write still wins, because the guard is part of the write itself.
 */
export type Stmt = { sql: string; params: unknown[] };

const MEMBER_COLS = "chat_id, user_id, role, unread_count, last_read_at, joined_at";

/** Leading statement of a multi-row batch: aborts the whole batch (NOT NULL violation) when any of `subs` is erased. */
export function erasedGuard(subs: string[]): Stmt[] {
  const out: Stmt[] = [];
  for (let i = 0; i < subs.length; i += 99) { // D1: at most 100 bound parameters per statement
    const chunk = subs.slice(i, i + 99);
    out.push({ sql: `INSERT INTO lifecycle_state (k, v) SELECT 'erased_guard', NULL WHERE EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (${chunk.map(() => "?").join(", ")}))`, params: chunk });
  }
  return out;
}

/** Leading statement of the empty-room decision batch: aborts when any member other than `sub` exists now. */
export function othersGuard(chatId: string, sub: string): Stmt {
  return {
    sql: "INSERT INTO lifecycle_state (k, v) SELECT 'wipe_guard', NULL WHERE EXISTS (SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id <> ?)",
    params: [chatId, sub],
  };
}

/** True when `e` is the abort raised by `erasedGuard` / `othersGuard` (the batch rolled back). */
export const isGuardAbort = (e: unknown): boolean => {
  const m = String((e as Error)?.message ?? e);
  return /NOT NULL/i.test(m) && m.includes("lifecycle_state");
};

/** Thrown by createOrGetDirect when either party is erased; the route maps it to 404 user_not_found. */
export class UserErasedError extends Error { constructor() { super("user_not_found"); this.name = "UserErasedError"; } }

export async function isErased(db: DbClient, sub: string): Promise<boolean> {
  return (await db.first("SELECT 1 AS ok FROM erased_subjects WHERE sub = ?", [sub])) !== undefined;
}

/**
 * Insert a plain membership unless the user is erased or the chat is gone, in ONE statement.
 * "exists" = the row was already there (INSERT OR IGNORE kept it): the caller's existing behaviour.
 */
export async function insertGuardedMember(db: DbClient, chatId: string, userId: string, now: number): Promise<"inserted" | "exists" | "erased" | "no_chat"> {
  const n = await db.run(
    `INSERT OR IGNORE INTO chat_members (${MEMBER_COLS})
     SELECT ?, ?, 'member', 0, NULL, ? WHERE NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub = ?) AND EXISTS (SELECT 1 FROM chats WHERE id = ?)`,
    [chatId, userId, now, userId, chatId],
  );
  if (typeof n !== "number" || n > 0) return "inserted"; // a client that cannot report changes (test fakes) is trusted
  if (await isErased(db, userId)) return "erased";
  if (!(await db.first("SELECT 1 AS ok FROM chats WHERE id = ?", [chatId]))) return "no_chat";
  return "exists";
}
