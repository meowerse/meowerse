import { createClient } from "@libsql/client";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthClient } from "@meowerse/auth";
import { SCHEMA, SEED, type Deps as AuthDeps } from "../../auth/src/db";
import { handle as authHandle } from "../../auth/src/index";
import { eligibleClient } from "../../auth/src/lifecycle-policy";
import { scheduledLifecycle as authCron } from "../../auth/src/lifecycle";
import { scheduledHousekeeping as authHousekeeping } from "../../auth/src/housekeeping";
import { hashPassword } from "../../auth/src/crypto";
import { mintSessionIds } from "../../auth/src/session";
import type { DbClient as AuthDb } from "../../auth/src/types";
import { genSigningKeys } from "../../auth/test/helpers";
import { d1Fake } from "../../auth/test/journalD1";
import { b64u } from "../../auth/src/journalCrypto";
import { flushJournal, scheduledJournal } from "../../auth/src/journal";
import { sha256hex } from "../../meowsenger/src/session";
import { handle as mwHandle } from "../../meowsenger/src/index";
import { scheduledLifecycle as mwCron } from "../../meowsenger/src/lifecycle";
import type { Deps as MwDeps } from "../../meowsenger/src/deps";
import type { DbClient as MwDb, Env as MwEnv, Row } from "../../meowsenger/src/types";

/**
 * Real-handlers world: Auth's production `handle` on a libSQL FILE (the Turso engine, disposable temp dir) and Meowsenger's
 * production `handle` on node:sqlite (the D1 engine) seeded from the shipped schema.sql, both on ONE injected clock (ms),
 * joined by a single host-routed `fetch`. Only Durable Objects and Telegram/Turnstile are faked (see README in the PR body).
 */
export const AUTH = "https://auth.test";
export const MW = "https://meowsenger.alxnko.dev";
export const CID = "mw_3r2h7kHnfV_tOLGTTND4Yw";
export const SECRET = "mws_harness_secret";
export const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
export const DAY = 86_400_000;
export const CHEAP = { rounds: 1, iter: 1000 };
/** D1 rejects a statement with more than 100 bound parameters; the shim throws like D1 so prod-only failures show here. */
export const D1_MAX_PARAMS = 100;

const here = (rel: string) => new URL(rel, import.meta.url);
const sqlText = (rel: string) => readFileSync(here(rel), "utf8");
/** Statements of a shipped .sql file (comments stripped, split on `;`). */
export const statements = (text: string): string[] => text.replace(/--[^\n]*/g, "").split(";").map((s) => s.trim()).filter(Boolean);
export const MW_SCHEMA = () => sqlText("../../meowsenger/schema.sql");

export interface WorldOpts {
  authFlags?: Record<string, string>;
  mwFlags?: Partial<MwEnv>;
  /** Recipient registration status at Auth ("none" = no lifecycle_recipients row). */
  recipient?: "pending" | "verified" | "disabled" | "none";
  /** Build a pre-activation Meowsenger D1 (no shipped lifecycle-2 tables / column) instead of schema.sql. */
  mwPre?: boolean;
  /** Build a pre-activation Auth DB (no checkpoint tables) instead of SCHEMA. */
  authPre?: boolean;
  /** Security journal on: a local D1 stand-in (journal-d1.sql) + JOURNAL_KEY on Auth's env. */
  journal?: boolean;
}

export const JOURNAL_K1 = "k1:" + b64u(new Uint8Array(32).fill(7));
export const JOURNAL_K2 = "k2:" + b64u(new Uint8Array(32).fill(9));

export async function makeWorld(o: WorldOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lifecycle-int-"));
  const w = { now: T0, hosts: [] as string[], bridgeDown: null as null | ((url: string) => Response | undefined), secret: SECRET };
  const nowS = () => Math.floor(w.now / 1000);

  // ---- Auth: libSQL file ------------------------------------------------------------------------------------------
  const raw = createClient({ url: "file:" + join(dir, "auth.db") }) as unknown as AuthDb;
  const authSchema = o.authPre ? SCHEMA.filter((s) => !/account_revocations|rp_session_revocations|idx_acct_rev_at|idx_rp_sess_rev_at/.test(s)) : SCHEMA;
  for (const s of [...authSchema, ...SEED]) await raw.execute(s);
  await raw.execute("PRAGMA foreign_keys = OFF");
  await raw.execute("PRAGMA synchronous = OFF"); // disposable file: no durability needed
  const keys = await genSigningKeys();
  const authEnv: Record<string, string> = {
    AUTH_SIGNING_KEYS: JSON.stringify(keys), STATE_SECRET: "s", ISSUER: AUTH, WEB_ORIGIN: "https://web.test", CORS_ORIGINS: "https://web.test",
    RESOURCE_AUD: "https://api.test", SKIP_MIGRATIONS: "1", ACCOUNT_DELETE_ENABLED: "1", LIFECYCLE_EVENTS: "0", LIFECYCLE_RECIPIENT_HOSTS: "meowsenger.alxnko.dev",
    ...o.authFlags,
  };
  const journal = o.journal ? d1Fake() : undefined;
  if (journal) Object.assign(authEnv, { JOURNAL_DB: journal.d1, JOURNAL_KEY: JOURNAL_K1 });
  let authDb: AuthDb = raw; // the Auth database the bridge talks to; `cutOver` swaps it to a restored fork
  const waited: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waited.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const authDeps: AuthDeps = { getDb: () => authDb, clock: nowS, fetch: undefined as unknown as typeof fetch, random: () => 0.5 };

  // ---- Meowsenger: node:sqlite as the D1 engine -------------------------------------------------------------------
  const sql = new DatabaseSync(join(dir, "mw.db"));
  const stmts: string[] = o.mwPre ? statements(MW_SCHEMA()).filter((s) => !/erased_subjects|rp_logout_outbox|lifecycle_job_items|idx_rp_logout_due|idx_job_items_due/.test(s)).map((s) => s.replace(/,\s*parked_at INTEGER/, "")) : [MW_SCHEMA()];
  for (const s of stmts) sql.exec(s);
  const guard = (q: string, p: unknown[]) => { if (p.length > D1_MAX_PARAMS) throw new Error(`D1_ERROR: too many SQL variables (${p.length} > ${D1_MAX_PARAMS})`); return sql.prepare(q); };
  const mwState = { failBatchAt: 0, batches: 0, doCalls: [] as string[], doFail: undefined as undefined | ((label: string) => boolean) };
  const db: MwDb = {
    async all(q, p = []) { return guard(q, p).all(...(p as never[])) as Row[]; },
    async first(q, p = []) { return (guard(q, p).get(...(p as never[])) as Row | undefined) ?? undefined; },
    async run(q, p = []) { return Number(guard(q, p).run(...(p as never[])).changes); },
    async batch(list) {
      if (++mwState.batches === mwState.failBatchAt) throw new Error("d1 down");
      sql.exec("BEGIN");
      try {
        const out = list.map((s) => Number(guard(s.sql, s.params ?? []).run(...((s.params ?? []) as never[])).changes));
        sql.exec("COMMIT");
        return out;
      } catch (e) { sql.exec("ROLLBACK"); throw e; }
    },
  };
  const ns = (kind: string) => ({
    idFromName: (n: string) => n,
    get: (id: string) => new Proxy({}, { get: (_t, m: string) => async (...a: unknown[]) => {
      const label = `${kind}.${m}:${id}${m === "eraseUser" ? ":" + JSON.stringify(a[1]) : ""}`;
      if (mwState.doFail?.(label)) throw new Error("do_down");
      mwState.doCalls.push(label);
      return m === "eraseUser" ? { messages: 0, reactions: 0, dedupe: 0 } : 0;
    } }),
  });
  const mwEnv = {
    OIDC_ISSUER: AUTH, OIDC_CLIENT_ID: CID, OIDC_CLIENT_SECRET: SECRET, OIDC_REDIRECT_URI: `${MW}/auth/callback`, WEB_ORIGIN: MW,
    LIFECYCLE_RECEIVER: "0", CONVERSATION: ns("conv"), USER_INBOX: ns("inbox"), ...o.mwFlags,
  } as unknown as MwEnv;

  // ---- the one bridge: no other host is reachable -----------------------------------------------------------------------
  const bridge = (async (url: string | URL | Request, init?: RequestInit) => {
    const req = new Request(url instanceof Request ? url.url : String(url), init ?? (url instanceof Request ? url : undefined));
    const u = new URL(req.url);
    w.hosts.push(u.host);
    const injected = w.bridgeDown?.(req.url);
    if (injected) return injected;
    if (u.origin === AUTH) return authHandle(req, authEnv as never, authDeps, ctx);
    if (u.origin === MW) return mwHandle(req, mwEnv, mwDeps);
    throw new Error("harness: unexpected network call to " + u.origin);
  }) as unknown as typeof fetch;
  authDeps.fetch = bridge;
  let n = 0;
  const mwDeps: MwDeps = {
    getDb: () => db, fetchFn: bridge, now: () => w.now, newId: () => `sess${++n}`,
    auth: () => createAuthClient({ issuer: AUTH, clientId: CID, clientSecret: w.secret, redirectUri: `${MW}/auth/callback`, fetch: bridge, nowMs: () => w.now }),
  };

  // ---- seeding / probes -----------------------------------------------------------------------------------------------
  const q = async (s: string, a: unknown[] = []) => (await authDb.execute({ sql: s, args: a })).rows as Record<string, unknown>[];
  const nA = async (from: string, a: unknown[] = []) => Number((await q(`SELECT count(*) AS n FROM ${from}`, a))[0]!.n);
  const rows = (s: string, ...p: unknown[]) => sql.prepare(s).all(...(p as never[])) as Row[];
  const nM = (from: string, ...p: unknown[]) => Number(rows(`SELECT count(*) AS n FROM ${from}`, ...p)[0]!.n);

  async function account(id: string, username: string, password?: string) {
    await authDb.execute({ sql: "INSERT INTO accounts (id, username, display_name, verified) VALUES (?, ?, ?, 1)", args: [id, username, username] });
    if (password) await authDb.execute({ sql: "INSERT INTO password_credentials (account_id, phc) VALUES (?, ?)", args: [id, await hashPassword(password, CHEAP)] });
    return id;
  }
  async function authSession(accountId: string) {
    const s = await mintSessionIds();
    await authDb.execute({
      sql: "INSERT INTO sessions (id_hash, account_id, auth_time, amr, csrf_token, idle_expires_at, absolute_expires_at) VALUES (?, ?, ?, 'pwd', ?, ?, ?)",
      args: [s.idHash, accountId, nowS(), s.csrf, nowS() + 14 * 86400, nowS() + 30 * 86400],
    });
    return { raw: s.rawId, hash: s.idHash, csrf: s.csrf };
  }
  /** The Meowsenger confidential client (system owned, explicit consent) and, unless "none", its lifecycle_recipients row. */
  async function registerMeowsenger(status: NonNullable<WorldOpts["recipient"]> = o.recipient ?? "pending") {
    await authDb.execute({
      sql: `INSERT OR REPLACE INTO oauth_clients (client_id, name, owner_account_id, client_type, display_name, allowed_scopes, allow_offline_access, first_party, status)
            VALUES (?, 'meowsenger', 'acct_system', 'confidential', 'Meowsenger', '["openid","profile","verified","offline_access"]', 1, 0, 'active')`,
      args: [CID],
    });
    await authDb.execute({ sql: "INSERT OR REPLACE INTO oauth_client_redirect_uris (client_id, redirect_uri) VALUES (?, ?)", args: [CID, `${MW}/auth/callback`] });
    await authDb.execute({ sql: "INSERT OR REPLACE INTO oauth_client_secrets (client_id, secret_phc) VALUES (?, ?)", args: [CID, await hashPassword(SECRET, CHEAP)] });
    if (status !== "none") {
      // The runbook's guarded INSERT ... SELECT ("Register a recipient"), with a fresh verify_state.
      await authDb.execute({
        sql: `INSERT INTO lifecycle_recipients (client_id, logout_uri, events_uri, status, verify_state, verified_at, created_at)
              SELECT client_id, ?, ?, ?, ?, NULL, ? FROM oauth_clients c
              WHERE c.client_id = ? AND ${eligibleClient}`,
        args: [`${MW}/oidc/backchannel-logout`, `${MW}/oidc/security-events`, status, "v".repeat(43), nowS(), CID],
      });
    }
  }
  const mwSession = (id: string, user: string, createdAt = w.now) =>
    sql.prepare("INSERT INTO sessions (id, user_id, access_token, access_exp, created_at, expires_at) VALUES (?, ?, '', 0, ?, ?)").run(id, user, createdAt, createdAt + 7 * DAY);

  const authCall = async (path: string, i: { sess?: string; cookie?: string; body?: Record<string, string>; method?: string; ctx?: boolean } = {}) => {
    const r = await authHandle(new Request(AUTH + path, {
      method: i.method ?? (i.body ? "POST" : "GET"),
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9", "User-Agent": "lifecycle-int", Cookie: [i.sess ? `__Host-mw_sess=${i.sess}` : "", i.cookie ?? ""].filter(Boolean).join("; ") },
      body: i.body ? JSON.stringify(i.body) : undefined,
    }), authEnv as never, authDeps, i.ctx ? ctx : undefined);
    return r;
  };
  const mwCall = (path: string, i: { cookie?: string; method?: string; body?: unknown; headers?: Record<string, string>; ctx?: boolean } = {}) =>
    mwHandle(new Request(MW + path, {
      method: i.method ?? (i.body ? "POST" : "GET"),
      headers: { ...(i.cookie ? { Cookie: i.cookie } : {}), Origin: MW, "Content-Type": "application/json", ...i.headers },
      body: i.body === undefined ? undefined : JSON.stringify(i.body),
    }), mwEnv, mwDeps, i.ctx ? ctx : undefined);
  /** Whether Meowsenger accepts this cookie (GET /api/session answers 200 {authenticated} either way). */
  const authed = async (cookie: string) => ((await (await mwCall("/api/session", { cookie })).json()) as { authenticated: boolean }).authenticated;
  const flush = async () => { while (waited.length) await Promise.allSettled(waited.splice(0)); };

  /** Full browser sign-in to Meowsenger through BOTH real handlers: /auth/login -> Auth /authorize (given Auth session) -> /auth/callback. */
  async function signIn(authSess: string, o2: { expectOk?: boolean } = {}): Promise<{ res: Response; cookie: string | null; authorize: Response }> {
    const login = await mwCall("/auth/login");
    const txn = "__Host-mw_txn=" + /__Host-mw_txn=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")![1];
    const authorizeUrl = new URL(login.headers.get("Location")!);
    const authorize = await authCall(authorizeUrl.pathname + authorizeUrl.search, { sess: authSess });
    let loc = authorize.headers.get("Location")!;
    if (loc === "https://web.test/consent") {
      const cookie = /__Host-mw_tkt=[^;]+/.exec(authorize.headers.get("Set-Cookie") ?? "")![0];
      const { csrf } = await (await authCall("/api/account", { sess: authSess })).json() as { csrf: string };
      const granted = await authCall("/consent", { sess: authSess, cookie, body: { decision: "allow", csrf } });
      loc = ((await granted.json()) as { redirect: string }).redirect;
    }
    const cb = new URL(loc);
    const res = await mwHandle(new Request(MW + cb.pathname + cb.search, { headers: { Cookie: txn, Accept: "application/json" } }), mwEnv, mwDeps);
    void o2;
    const sc = res.headers.get("Set-Cookie") ?? "";
    const m = /(__Host-mw_session=[^;]+)/.exec(sc);
    return { res, cookie: m ? m[1]! : null, authorize };
  }

  /** The real delete flow: step-up start, then confirm. Runs the fast-path drain (ctx.waitUntil) like production. */
  async function deleteAccount(accountId: string, username: string): Promise<Response> {
    const sess = await authSession(accountId);
    const csrf = ((await (await authCall("/api/account", { sess: sess.raw })).json()) as { csrf: string }).csrf;
    const st = await authCall("/api/account/delete/start", { sess: sess.raw, body: { csrf } });
    if (st.status !== 200) throw new Error("delete/start " + st.status);
    const { confirm_token } = (await st.json()) as { confirm_token: string };
    const r = await authCall("/api/account/delete", { sess: sess.raw, ctx: true, body: { csrf, confirm: username, confirm_token } });
    await flush();
    return r;
  }
  const seedUser = (id: string) => sql.prepare("INSERT OR IGNORE INTO users (id, username, updated_at) VALUES (?, ?, 1)").run(id, "n_" + id);
  const seedChat = (id: string, type: string, members: Array<[string, string]>) => {
    sql.prepare("INSERT INTO chats (id, type, name, created_by, created_at, last_activity) VALUES (?, ?, 'n', ?, 1, 1)").run(id, type, members[0]![0]);
    for (const [u, role] of members) sql.prepare("INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, ?, 1)").run(id, u, role);
  };
  /** The Meowsenger-side session row id for a cookie (what Auth stores in rp_session_revocations). */
  const sessionHash = (cookie: string) => sha256hex(cookie.split("=")[1]!);

  /** Cron entry points on the shared clock. */
  const crons = {
    authLifecycle: () => authCron(authDeps, authEnv as never),
    /** Two Auth cron runs: the first enqueues the verification SET, the second delivers it (drain runs before verifyRecipients). */
    verifyRecipient: async () => { await authCron(authDeps, authEnv as never); await authCron(authDeps, authEnv as never); },
    authHousekeeping: () => authHousekeeping(authDeps, nowS()),
    mw: () => mwCron(mwEnv, mwDeps, w.now),
  };
  const advance = (ms: number) => { w.now += ms; };
  /** A disposable copy of the Auth DB as of now (the Turso restore point R); the live DB is untouched. */
  async function snapshotAuth(name: string): Promise<AuthDb> {
    const fork = createClient({ url: "file:" + join(dir, name) }) as unknown as AuthDb;
    for (const s of [...SCHEMA, ...SEED]) await fork.execute(s);
    await fork.execute("PRAGMA foreign_keys = OFF");
    for (const t of (await raw.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")).rows.map((r) => String(r.name))) {
      for (const r of (await raw.execute(`SELECT * FROM ${t}`)).rows) {
        const cols = Object.keys(r);
        await fork.execute({ sql: `INSERT OR REPLACE INTO ${t} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, args: cols.map((c) => r[c]) });
      }
    }
    return fork;
  }
  const cutOver = (db: AuthDb) => { authDb = db; };
  const journalCron = () => scheduledJournal(authDeps, authEnv as never);
  const journalFlush = () => flushJournal(authDb, authEnv as never);
  const close = async () => { try { sql.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); };

  await registerMeowsenger();
  return { w, dir, raw, journal, snapshotAuth, cutOver, journalCron, journalFlush, authEnv, authDeps, keys, sql, db, mwState, mwEnv, mwDeps, bridge, q, nA, rows, nM, account, authSession, registerMeowsenger, mwSession, authCall, mwCall, signIn, authed, deleteAccount, seedUser, seedChat, sessionHash, crons, advance, flush, close, nowS };
}
export type World = Awaited<ReturnType<typeof makeWorld>>;
