import { describe, it, expect } from "vitest";
import { handleSession, handleLogout } from "./api";
import type { DbClient, Row } from "./types";
import { SESSION_COOKIE, sha256hex } from "./session";

function memDb(session?: Row, user?: Row) {
  const del: string[] = [];
  const stmts: string[] = [];
  const db: DbClient = {
    async batch(st) { for (const s of st) { stmts.push(s.sql); if (s.sql.startsWith("DELETE FROM sessions")) del.push(...(s.params ?? []).map(String)); } return st.map(() => 0); },
    async all() { return []; },
    async first(sql, p = []) {
      if (sql.includes("FROM sessions")) return session;
      if (sql.includes("FROM users")) return user;
      return undefined;
    },
    async run(sql, p = []) { if (sql.startsWith("DELETE FROM sessions")) del.push(String(p[0])); },
  };
  return { db, del, stmts };
}
const cors = {};
const now = 5_000;
const cookieReq = (v?: string) =>
  new Request("https://x/api/session", { headers: v ? { Cookie: `${SESSION_COOKIE}=${v}` } : {} });

describe("handleSession", () => {
  it("returns authenticated:false with no cookie", async () => {
    const { db } = memDb();
    const res = await handleSession(cookieReq(), db, now, cors);
    expect(await res.json()).toEqual({ authenticated: false });
  });
  it("returns the user for a valid session", async () => {
    const session = { id: "s1", user_id: "u1", access_token: "a", refresh_token: null, access_exp: now, created_at: now, expires_at: now + 1e9 };
    const user = { id: "u1", username: "alex", display_name: "Alex", avatar_url: null, verified: 1 };
    const { db } = memDb(session, user);
    const res = await handleSession(cookieReq("s1"), db, now, cors);
    expect(await res.json()).toEqual({ authenticated: true, user: { id: "u1", username: "alex", displayName: "Alex", avatarUrl: null, verified: true } });
  });
  it("returns authenticated:false when the cookie's session is gone", async () => {
    // cookie present but no session row → getSession returns null (if (!s) branch)
    const { db } = memDb();
    const res = await handleSession(cookieReq("stale"), db, now, cors);
    expect(await res.json()).toEqual({ authenticated: false });
  });
  it("returns authenticated:false when the session's user is gone", async () => {
    // valid session but the user row was deleted → getUser returns null (if (!user) branch)
    const session = { id: "s1", user_id: "u1", access_token: "a", refresh_token: null, access_exp: now, created_at: now, expires_at: now + 1e9 };
    const { db } = memDb(session, undefined);
    const res = await handleSession(cookieReq("s1"), db, now, cors);
    expect(await res.json()).toEqual({ authenticated: false });
  });
});

describe("handleLogout", () => {
  it("deletes the session and clears the cookie", async () => {
    const session = { id: "s1", user_id: "u1", access_token: "a", refresh_token: null, access_exp: now, created_at: now, expires_at: now + 1e9 };
    const { db, del, stmts } = memDb(session);
    const res = await handleLogout(new Request("https://x/auth/logout", { method: "POST", headers: { Cookie: `${SESSION_COOKIE}=s1` } }), db, now, cors);
    expect(res.status).toBe(200);
    expect(del).toContain("s1");
    expect(del).toContain(await sha256hex("s1"));
    // always reported to Auth: the outbox row rides in the SAME batch, before the delete, and only for a live session
    expect(stmts[0]).toContain("INSERT OR IGNORE INTO rp_logout_outbox");
    expect(stmts[0]).toContain("WHERE EXISTS (SELECT 1 FROM sessions");
    expect(stmts[1]).toContain("DELETE FROM sessions");
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
  it("is a no-op 200 with no cookie", async () => {
    const { db } = memDb();
    const res = await handleLogout(new Request("https://x/auth/logout", { method: "POST" }), db, now, cors);
    expect(res.status).toBe(200);
  });
});
