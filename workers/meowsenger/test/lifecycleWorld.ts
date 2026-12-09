import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { AuthClient } from "@meowerse/auth";
import { handle } from "../src/index";
import type { Deps } from "../src/deps";
import type { DbClient, Env, Row } from "../src/types";
import { sha256hex } from "../src/session";
import { ISS, CID } from "./lifecycleHarness";
import { AuthMock } from "./authMock";

export const SUB = "acct_alice0000001";
export const BOB = "acct_bob000000002";
export const CAROL = "acct_carol0000003";
export const T0 = 1_700_000_000_000;
export const DAY = 86_400_000;

type Issuer = { jwks: unknown; logout: (sub: string, nowS: number, o?: { jti?: string; toe?: number }) => Promise<string>; purge: (sub: string, nowS: number, o?: { jti?: string; toe?: number }) => Promise<string> };

/**
 * REAL SQLite behind the DbClient (the engine under D1), seeded from the shipped schema.sql, plus fake Durable Object
 * namespaces (fault injectable) and an in-process double of Auth's lifecycle endpoints (test/authMock.ts).
 */
export function makeWorld(issuer: Issuer, flags: Partial<Env> = {}) {
  const sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const w = {
    now: T0, failBatchAt: 0, batches: 0, doCalls: [] as string[], doFailAt: 0, doSeen: 0,
    /** Throw for any DO call whose label (`kind.method:id`) matches. */
    doFail: undefined as undefined | ((label: string) => boolean),
    /** Overrides the Auth mock's subject-status answer (legacy tests). null = use the mock. */
    statusBody: null as unknown, statusHttp: 200, statusCalls: 0,
  };
  const db: DbClient = {
    async all(q, p = []) { return sql.prepare(q).all(...(p as never[])) as Row[]; },
    async first(q, p = []) { return (sql.prepare(q).get(...(p as never[])) as Row | undefined) ?? undefined; },
    async run(q, p = []) { return Number(sql.prepare(q).run(...(p as never[])).changes); },
    async batch(stmts) {
      if (++w.batches === w.failBatchAt) throw new Error("d1 down");
      sql.exec("BEGIN");
      try {
        const out = stmts.map((s) => Number(sql.prepare(s.sql).run(...((s.params ?? []) as never[])).changes));
        sql.exec("COMMIT");
        return out;
      } catch (e) { sql.exec("ROLLBACK"); throw e; }
    },
  };
  const ns = (kind: string) => ({
    idFromName: (n: string) => n,
    get: (id: string) => new Proxy({}, { get: (_t, m: string) => async (...a: unknown[]) => {
      const label = `${kind}.${m}:${id}${m === "eraseUser" ? ":" + JSON.stringify(a[1]) : ""}`;
      if (++w.doSeen === w.doFailAt || w.doFail?.(label)) throw new Error("do_down");
      w.doCalls.push(label);
      return m === "eraseUser" ? { messages: 0, reactions: 0, dedupe: 0 } : 0;
    } }),
  });
  const env = { OIDC_ISSUER: ISS, OIDC_CLIENT_ID: CID, OIDC_CLIENT_SECRET: "sec", WEB_ORIGIN: "https://meowsenger.test", LIFECYCLE_RECEIVER: "1", CONVERSATION: ns("conv"), USER_INBOX: ns("inbox"), ...flags } as unknown as Env;
  const auth = new AuthMock(CID, "sec", () => Math.floor(w.now / 1000));
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u === `${ISS}/jwks`) return new Response(JSON.stringify(issuer.jwks));
    if (u.startsWith(`${ISS}/lifecycle/`)) {
      const path = u.slice(ISS.length);
      if (path === "/lifecycle/subject-status" && (w.statusBody !== null || w.statusHttp !== 200)) {
        w.statusCalls++;
        return new Response(JSON.stringify(w.statusBody ?? { gone: [] }), { status: w.statusHttp });
      }
      const res = auth.handle(path, init);
      if (path === "/lifecycle/subject-status" && res.ok && !JSON.parse(String(init?.body)).purpose) w.statusCalls++;
      return res;
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  let n = 0;
  const deps = { getDb: () => db, fetchFn, now: () => w.now, newId: () => `sess${++n}`, auth: () => ({}) as AuthClient } as Deps;
  const rows = (q: string, ...p: unknown[]) => sql.prepare(q).all(...(p as never[])) as Row[];
  const seedSession = (id: string, user: string, createdAt: number) =>
    sql.prepare("INSERT INTO sessions (id, user_id, access_token, access_exp, created_at, expires_at) VALUES (?, ?, '', 0, ?, ?)").run(id, user, createdAt, createdAt + 7 * DAY);
  const seedUser = (id: string) => sql.prepare("INSERT INTO users (id, username, updated_at) VALUES (?, ?, 1)").run(id, "n_" + id);
  const seedChat = (id: string, type: string, members: Array<[string, string, number]>, createdBy = "x", lastSender: string | null = null) => {
    sql.prepare("INSERT INTO chats (id, type, name, created_by, created_at, last_activity, last_sender_id) VALUES (?, ?, 'n', ?, 1, 1, ?)").run(id, type, createdBy, lastSender);
    for (const [u, role, joined] of members) sql.prepare("INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)").run(id, u, role, joined);
  };
  const snapshot = () => JSON.stringify(["users", "sessions", "push_subscriptions", "join_requests", "chat_members", "chats", "erased_subjects"].map((t) => rows(`SELECT * FROM ${t} ORDER BY 1, 2`).map((r) => ({ ...r, erased_at: undefined, last_activity: undefined }))));
  const send = (req: Request) => handle(req, env, deps);
  const token = (fn: "logout" | "purge", sub: string, o: { toe?: number; jti?: string } = {}) => issuer[fn](sub, Math.floor(w.now / 1000), o);
  /** A signed-in browser request: seeds a session for `user` and returns the cookie header. */
  const login = async (user: string, id: string, createdAt = w.now): Promise<string> => { seedSession(await sha256hex(id), user, createdAt); return `__Host-mw_session=${id}`; };
  const api = (path: string, cookie: string, init: RequestInit = {}) =>
    send(new Request("https://meowsenger.test" + path, { ...init, headers: { Cookie: cookie, Origin: "https://meowsenger.test", "Content-Type": "application/json", ...(init.headers as object) } }));
  /** D1 Time Travel stand-in: capture every table, and later restore them IN PLACE (rows written since vanish). */
  const tables = () => (sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Row[]).map((r) => String(r.name));
  const dump = () => Object.fromEntries(tables().map((t) => [t, sql.prepare(`SELECT * FROM ${t}`).all() as Row[]]));
  const restore = (d: ReturnType<typeof dump>) => {
    for (const t of tables()) {
      sql.exec(`DELETE FROM ${t}`);
      for (const r of d[t] ?? []) sql.prepare(`INSERT INTO ${t} (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`).run(...(Object.values(r) as never[]));
    }
  };
  return { sql, db, env, deps, w, auth, dump, restore, rows, seedSession, seedUser, seedChat, snapshot, send, token, login, api };
}
export type World = ReturnType<typeof makeWorld>;
