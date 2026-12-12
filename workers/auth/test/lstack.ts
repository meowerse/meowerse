import { createClient } from "@libsql/client";
import { expect } from "vitest";
import { SCHEMA, SEED, type Deps } from "../src/db";
import { handle } from "../src/index";
import { hashPassword, sha256Hex } from "../src/crypto";
import { mintSessionIds } from "../src/session";
import { buildJwks } from "../src/keys";
import type { DbClient } from "../src/types";
import { genSigningKeys, cookieValue } from "./helpers";
import { verifyLogoutToken, verifySecurityEvent, type JwksSource } from "../../../packages/auth-sdk/src/lifecycle";

/**
 * Real-libSQL stack for the account-lifecycle tests: the production `handle` router, the production schema (SCHEMA + SEED) on an
 * in-memory libSQL (the engine Turso runs), a controllable clock/fetch/random, and a fault-injecting DbClient wrapper.
 * Accounts and sessions are seeded with SQL (no 600k PBKDF2) but every behaviour under test runs through the real code paths.
 */
export const T0 = 1_000_000;
export const ISS = "https://iss";
export const REDIRECT = "https://meowsenger.alxnko.dev/auth/callback";
export const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
export const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
export const RECIPIENT = "mw_3r2h7kHnfV_tOLGTTND4Yw";
export const SECRET = "mws_recv_secret";
export const LOGOUT_URI = "https://meowsenger.alxnko.dev/oidc/backchannel-logout";
export const EVENTS_URI = "https://meowsenger.alxnko.dev/oidc/security-events";

/** mulberry32: the seeded PRNG the fault suite injects as deps.random. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type FetchHandler = (url: string, init: RequestInit) => Promise<Response> | Response;

export interface StackOpts {
  lifecycle?: boolean;
  seed?: number;
  /** Extra env (e.g. OPS_ALERT_CHAT_ID). */
  env?: Record<string, string>;
  fetch?: FetchHandler;
  /** Called before every execute/batch; throw to inject a failure. `kind` is "execute" or "batch". */
  fault?: (kind: "execute" | "batch", stmts: { sql: string; args: unknown[] }[]) => void | Promise<void>;
  /** Called after a batch COMMITTED, before its result is returned; throw to simulate a lost response. */
  afterBatch?: (stmts: { sql: string; args: unknown[] }[]) => void | Promise<void>;
}

export async function stack(opts: StackOpts = {}) {
  const raw = createClient({ url: ":memory:" }) as unknown as DbClient;
  for (const s of [...SCHEMA, ...SEED]) await raw.execute(s);
  await raw.execute("PRAGMA foreign_keys = OFF");
  const ctl = { fault: opts.fault, afterBatch: opts.afterBatch };
  const db: DbClient = {
    execute: async (stmt) => {
      await ctl.fault?.("execute", [typeof stmt === "string" ? { sql: stmt, args: [] } : stmt]);
      return raw.execute(stmt);
    },
    batch: async (stmts, mode) => {
      const list = stmts.map((s) => (typeof s === "string" ? { sql: s, args: [] } : s));
      await ctl.fault?.("batch", list);
      const r = await raw.batch(stmts, mode);
      await ctl.afterBatch?.(list);
      return r;
    },
  };
  const keys = await genSigningKeys();
  const env: Record<string, string> = {
    AUTH_SIGNING_KEYS: JSON.stringify(keys), STATE_SECRET: "s", ISSUER: ISS, WEB_ORIGIN: "https://web", CORS_ORIGINS: "https://web",
    RESOURCE_AUD: "https://api", SKIP_MIGRATIONS: "1", ACCOUNT_DELETE_ENABLED: "1",
    LIFECYCLE_EVENTS: opts.lifecycle === false ? "0" : "1", LIFECYCLE_RECIPIENT_HOSTS: "meowsenger.alxnko.dev",
    ...opts.env,
  };
  let clock = T0;
  const sent: { url: string; init: RequestInit }[] = [];
  const state = { fetch: opts.fetch ?? ((): Response => new Response("{}", { status: 200 })) };
  const fakeFetch = (async (url: unknown, init: RequestInit = {}) => {
    sent.push({ url: String(url), init });
    return state.fetch(String(url), init);
  }) as unknown as typeof fetch;
  const rand = mulberry32(opts.seed ?? 1);
  const deps: Deps = { getDb: () => db, clock: () => clock, fetch: fakeFetch, random: rand };
  const waited: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waited.push(p), passThroughOnException() {} } as unknown as ExecutionContext;

  const call = (path: string, init: { sess?: string; cookie?: string; body?: Record<string, string>; basic?: [string, string]; method?: string; ctx?: boolean; rawBody?: string; contentType?: string } = {}) =>
    handle(
      new Request(`${ISS}${path}`, {
        method: init.method ?? (init.body || init.rawBody ? "POST" : "GET"),
        headers: {
          "Content-Type": init.contentType ?? "application/json", "CF-Connecting-IP": "203.0.113.9", "User-Agent": "lstack",
          ...(init.basic ? { Authorization: "Basic " + btoa(`${init.basic[0]}:${init.basic[1]}`) } : {}),
          Cookie: [init.sess ? `__Host-mw_sess=${init.sess}` : "", init.cookie ?? ""].filter(Boolean).join("; "),
        },
        body: init.rawBody ?? (init.body ? JSON.stringify(init.body) : undefined),
      }),
      env as never,
      deps,
      init.ctx ? ctx : undefined,
    );
  const q = async (sql: string, args: unknown[] = []) => (await raw.execute({ sql, args })).rows as Record<string, unknown>[];
  const n = async (from: string, args: unknown[] = []) => Number((await q(`SELECT count(*) AS n FROM ${from}`, args))[0]!.n);

  async function account(id: string, o: { username?: string; password?: string; telegram?: boolean } = {}) {
    await raw.execute({ sql: "INSERT INTO accounts (id, username, display_name) VALUES (?, ?, ?)", args: [id, o.username ?? id, o.username ?? id] });
    if (o.password) await raw.execute({ sql: "INSERT INTO password_credentials (account_id, phc) VALUES (?, ?)", args: [id, await hashPassword(o.password, { rounds: 1, iter: 1000 })] });
    return id;
  }
  /** A live session row; returns the raw cookie value. */
  async function session(accountId: string, o: { authTime?: number; amr?: string } = {}) {
    const s = await mintSessionIds();
    await raw.execute({
      sql: "INSERT INTO sessions (id_hash, account_id, auth_time, amr, csrf_token, idle_expires_at, absolute_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [s.idHash, accountId, o.authTime ?? clock, o.amr ?? "pwd", s.csrf, clock + 14 * 86400, clock + 30 * 86400],
    });
    return { raw: s.rawId, hash: s.idHash, csrf: s.csrf };
  }
  /** The official confidential client that is both an RP (offline_access) and the lifecycle recipient. */
  async function recipient(o: { status?: "pending" | "verified" | "disabled"; logout?: string | null; events?: string | null; verifyState?: string | null } = {}) {
    await raw.execute({
      sql: `INSERT OR REPLACE INTO oauth_clients (client_id, name, owner_account_id, client_type, display_name, allowed_scopes, allow_offline_access, first_party, status)
            VALUES (?, 'recv', 'acct_system', 'confidential', 'Recv', '["openid","profile","offline_access"]', 1, 0, 'active')`,
      args: [RECIPIENT],
    });
    await raw.execute({ sql: "INSERT OR REPLACE INTO oauth_client_redirect_uris (client_id, redirect_uri) VALUES (?, ?)", args: [RECIPIENT, REDIRECT] });
    if ((await n("oauth_client_secrets WHERE client_id = ?", [RECIPIENT])) === 0) {
      await raw.execute({ sql: "INSERT INTO oauth_client_secrets (client_id, secret_phc) VALUES (?, ?)", args: [RECIPIENT, await hashPassword(SECRET, { rounds: 1, iter: 1000 })] });
    }
    await raw.execute({
      sql: "INSERT OR REPLACE INTO lifecycle_recipients (client_id, logout_uri, events_uri, status, verify_state, verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [RECIPIENT, o.logout === undefined ? LOGOUT_URI : o.logout, o.events === undefined ? EVENTS_URI : o.events, o.status ?? "verified", o.verifyState === undefined ? null : o.verifyState, null, clock],
    });
  }
  function authorizeUrl() {
    return "/authorize?" + new URLSearchParams({
      client_id: RECIPIENT, redirect_uri: REDIRECT, response_type: "code", scope: "openid profile offline_access",
      state: "st", code_challenge: CHALLENGE, code_challenge_method: "S256", nonce: "nonce-1",
    }).toString();
  }
  /** Authorize through the real router, granting initial consent -> a fresh code bound to this session. */
  async function getCode(sessRaw: string): Promise<string> {
    const a = await call(authorizeUrl(), { sess: sessRaw });
    expect(a.status).toBe(302);
    let location = a.headers.get("Location")!;
    if (location === "https://web/consent") {
      const ticket = cookieValue(a.headers.get("Set-Cookie"), "__Host-mw_tkt");
      const approved = await call("/consent", { sess: sessRaw, cookie: `__Host-mw_tkt=${ticket}`, body: { decision: "allow", csrf: await accountCsrf(sessRaw) } });
      expect(approved.status).toBe(200);
      location = ((await approved.json()) as { redirect: string }).redirect;
    }
    const code = new URL(location).searchParams.get("code");
    expect(code).toBeTruthy();
    return code!;
  }
  /** Full code exchange through /token (real mint + persistence). */
  async function tokens(sessRaw: string) {
    const code = await getCode(sessRaw);
    const r = await call("/token", { body: { grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: RECIPIENT, redirect_uri: REDIRECT, client_secret: SECRET } });
    expect(r.status).toBe(200);
    return (await r.json()) as { access_token: string; id_token: string; refresh_token: string };
  }
  const refresh = (rt: string) => call("/token", { body: { grant_type: "refresh_token", refresh_token: rt, client_id: RECIPIENT, client_secret: SECRET } });
  const revoke = (token: string, hint?: string) => call("/token/revoke", { basic: [RECIPIENT, SECRET], body: { token, ...(hint ? { token_type_hint: hint } : {}) } });
  const introspect = async (token: string) => ((await call("/token/introspect", { basic: [RECIPIENT, SECRET], body: { token } })).json() as Promise<{ active: boolean }>);
  const accountCsrf = async (sessRaw: string) => ((await (await call("/api/account", { sess: sessRaw })).json()) as { csrf: string }).csrf;
  const auditCount = (event: string) => n("audit_log WHERE event = ?", [event]);
  const outbox = () => q("SELECT * FROM lifecycle_outbox ORDER BY created_at, event_id");

  /** The public JWKS a receiver would fetch. */
  const jwks: JwksSource = {
    get: async (kid) => (buildJwks(keys).keys.find((k) => (k as { kid?: string }).kid === kid) as JsonWebKey | undefined) ?? null,
  };
  const verifyOpts = () => ({ issuer: ISS, clientId: RECIPIENT, jwks, now: clock });

  return {
    raw, db, env, deps, keys, call, q, n, account, session, recipient, authorizeUrl, getCode, tokens, refresh, revoke, introspect, accountCsrf, auditCount, outbox,
    sent, state, ctl, waited, ctx, jwks, verifyOpts, rand,
    advance: (s: number) => { clock += s; },
    setClock: (t: number) => { clock = t; },
    now: () => clock,
    cookieOf: (r: Response) => cookieValue(r.headers.get("Set-Cookie"), "__Host-mw_sess"),
  };
}
export type Stack = Awaited<ReturnType<typeof stack>>;

/** A scripted lifecycle receiver: records deliveries after VALIDATING them with the real SDK validators (the PR1 contract). */
export function receiver(s: Stack, o: { mode?: () => "ok" | "fail503" | "throw" | "redirect" | "bad400"; echoState?: boolean; processedTwice?: boolean } = {}) {
  const log: { kind: "logout" | "set"; jti: string; sub?: string; ct: string | null; body: string; eventKind?: string; at: number }[] = [];
  const effects = new Map<string, number>(); // jti -> times the EFFECT ran (receiver dedupes by jti)
  const handler: FetchHandler = async (url, init) => {
    const ct = new Headers(init.headers).get("Content-Type");
    const body = String(init.body);
    const m = o.mode?.() ?? "ok";
    if (m === "throw") throw Object.assign(new Error("down"), { name: "TypeError" });
    if (m === "fail503") return new Response("busy", { status: 503 });
    if (m === "redirect") return new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });
    if (m === "bad400") return new Response(JSON.stringify({ err: "invalid_key", description: "x" }), { status: 400 });
    const opts = { ...s.verifyOpts(), now: s.now() };
    if (url === LOGOUT_URI) {
      const tok = new URLSearchParams(body).get("logout_token")!;
      const v = await verifyLogoutToken(tok, opts);
      log.push({ kind: "logout", jti: v.jti, sub: v.sub, ct, body, at: s.now() });
      if (!effects.has(v.jti)) effects.set(v.jti, 0);
      effects.set(v.jti, effects.get(v.jti)! + 1);
      return new Response(null, { status: 200 });
    }
    const ev = await verifySecurityEvent(body, opts);
    log.push({ kind: "set", jti: ev.jti, sub: ev.kind === "purge" ? ev.sub : undefined, ct, body, eventKind: ev.kind, at: s.now() });
    effects.set(ev.jti, (effects.get(ev.jti) ?? 0) + 1);
    if (ev.kind === "verify") return new Response(JSON.stringify({ state: o.echoState === false ? "wrong" : ev.state }), { status: 202 });
    return new Response("{}", { status: 202 });
  };
  s.state.fetch = handler;
  return { log, effects };
}

export const sha = sha256Hex;
