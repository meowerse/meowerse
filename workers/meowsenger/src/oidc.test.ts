import { describe, it, expect, vi } from "vitest";
import { handleLogin, handleCallback } from "./oidc";
import { sha256hex } from "./session";
import type { AuthClient } from "@meowerse/auth";
import type { DbClient, Row } from "./types";

const fakeAuth = (): AuthClient => ({
  async buildAuthorizationUrl() {
    return { url: "https://auth-api.alxnko.eu.org/authorize?x=1", state: "st", nonce: "no", codeVerifier: "cv" };
  },
  async exchangeCode() { return {}; },
  async refresh() { return {}; },
  async verifyIdToken() { return {}; },
  async verifyRefreshedIdToken() { return {}; },
  buildLogoutUrl() { return ""; },
});

describe("handleLogin", () => {
  it("302s to the authorize URL and sets the txn cookie", async () => {
    const res = await handleLogin(fakeAuth());
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain("/authorize");
    const cookie = res.headers.get("Set-Cookie") ?? "";
    expect(cookie).toContain("__Host-mw_txn=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });
});

function memDb() {
  const s = new Map<string, Row>(); const u = new Map<string, Row>();
  const db: DbClient = {
    async all() { return []; },
    async first() { return undefined; },
    async run(sql, p = []) {
      if (sql.startsWith("INSERT INTO sessions")) { expect(p).not.toContain("AT"); expect(p).not.toContain("RT"); s.set(String(p[0]), { id: p[0], params: p }); }
      if (sql.startsWith("INSERT INTO users")) u.set(String(p[0]), { id: p[0] });
    },
    async batch(stmts) {
      for (const st of stmts) if (st.sql.startsWith("INSERT INTO users")) u.set(String(st.params?.[0]), { id: st.params?.[0] });
      return stmts.map(() => 0);
    },
  };
  return { db, s, u };
}

const authOk = (): AuthClient => ({
  async buildAuthorizationUrl() { return { url: "", state: "st", nonce: "no", codeVerifier: "cv" }; },
  async exchangeCode() { return { access_token: "AT", id_token: "ID", refresh_token: "RT", expires_in: 3600 }; },
  async refresh() { return {}; },
  async verifyIdToken() { return { sub: "u1", verified: true }; },
  async verifyRefreshedIdToken() { return {}; },
  buildLogoutUrl() { return ""; },
});

const txnCookie = "__Host-mw_txn=" + encodeURIComponent(JSON.stringify({ state: "st", nonce: "no", codeVerifier: "cv" }));
const cbReq = (qs: string, cookie = txnCookie) =>
  new Request(`https://meowsenger-api.alxnko.eu.org/auth/callback?${qs}`, { headers: { Cookie: cookie } });

const deps = (db: DbClient, auth: AuthClient, userinfo: Row = { sub: "u1", preferred_username: "alex", verified: true }) => ({
  getDb: () => db,
  auth: () => auth,
  fetchFn: (async () => new Response(JSON.stringify(userinfo), { status: 200 })) as unknown as typeof fetch,
  now: () => 1000,
  newId: () => "sess1",
});
const env = { OIDC_ISSUER: "https://auth-api.alxnko.eu.org", WEB_ORIGIN: "https://meowsenger.alxnko.eu.org" } as never;

describe("handleCallback", () => {
  it("exchanges, upserts, creates session, 302s to WEB_ORIGIN/app with session cookie", async () => {
    const { db, s, u } = memDb();
    const res = await handleCallback(cbReq("code=abc&state=st"), env, deps(db, authOk()));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://meowsenger.alxnko.eu.org/app");
    const setCookie = res.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("__Host-mw_session=sess1");
    expect(s.has(await sha256hex("sess1"))).toBe(true);
    expect(s.has("sess1")).toBe(false);
    expect(u.has("u1")).toBe(true);
  });
  it("rejects a state mismatch with 400", async () => {
    const { db } = memDb();
    const res = await handleCallback(cbReq("code=abc&state=WRONG"), env, deps(db, authOk()));
    expect(res.status).toBe(400);
  });
  it("rejects a missing txn cookie with 400", async () => {
    const { db } = memDb();
    const res = await handleCallback(cbReq("code=abc&state=st", ""), env, deps(db, authOk()));
    expect(res.status).toBe(400);
  });
  it("returns 400 when the token exchange errors", async () => {
    const { db } = memDb();
    const badAuth = { ...authOk(), async exchangeCode() { return { error: "invalid_grant" }; } } as AuthClient;
    const res = await handleCallback(cbReq("code=abc&state=st"), env, deps(db, badAuth));
    expect(res.status).toBe(400);
  });
  it("returns 400 when the id_token fails verification", async () => {
    const { db } = memDb();
    const badAuth = { ...authOk(), async verifyIdToken() { throw new Error("nonce-mismatch"); } } as AuthClient;
    const res = await handleCallback(cbReq("code=abc&state=st"), env, deps(db, badAuth));
    expect(res.status).toBe(400);
  });
  it("returns 400 on a corrupt txn cookie (bad JSON)", async () => {
    const { db } = memDb();
    const res = await handleCallback(cbReq("code=abc&state=st", "__Host-mw_txn=%7Bnot-json"), env, deps(db, authOk()));
    expect(res.status).toBe(400);
  });
  it("returns 400 when /userinfo is not ok", async () => {
    const { db } = memDb();
    const d = {
      ...deps(db, authOk()),
      fetchFn: (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
    };
    const res = await handleCallback(cbReq("code=abc&state=st"), env, d);
    expect(res.status).toBe(400);
  });
  it("falls back to claims.verified and null refresh/0 expiry when token+userinfo omit them", async () => {
    const { db, s, u } = memDb();
    // token without refresh_token / expires_in → `?? null` and `?? 0` branches;
    // userinfo without `verified` → `info.verified ?? claims.verified === true`.
    const leanAuth = {
      ...authOk(),
      async exchangeCode() { return { access_token: "AT", id_token: "ID" }; },
    } as AuthClient;
    const d = deps(db, leanAuth, { sub: "u1", preferred_username: "alex" });
    const res = await handleCallback(cbReq("code=abc&state=st"), env, d);
    expect(res.status).toBe(302);
    expect(s.has(await sha256hex("sess1"))).toBe(true);
    expect(s.has("sess1")).toBe(false);
    expect(u.has("u1")).toBe(true);
  });
  it("redirects browser to /auth/login?retry=1 when txn cookie is missing", async () => {
    const { db } = memDb();
    const req = new Request("https://meowsenger.alxnko.dev/auth/callback?code=abc&state=st", {
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    const res = await handleCallback(req, env, deps(db, authOk()));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://meowsenger.alxnko.eu.org/auth/login?retry=1");
  });
  it("callback failure logs only a safe error tag and keeps the step error response", async () => {
    const { db } = memDb();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = Object.assign(new Error("secret-code state=leak"), { code: "E_EXCHANGE" });
    err.stack = "Error: access_token=secret-token\n at exchange";
    const badAuth = { ...authOk(), async exchangeCode() { throw err; } } as AuthClient;
    try {
      const res = await handleCallback(cbReq("code=abc&state=st"), env, deps(db, badAuth));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "callback_error@exchange" });
      expect(spy).toHaveBeenCalledWith("callback_error@exchange", "E_EXCHANGE");
      expect(JSON.stringify(spy.mock.calls)).not.toMatch(/secret|leak|access_token/i);
    } finally {
      spy.mockRestore();
    }
  });
  it("renders friendly HTML error page when retry already failed", async () => {
    const { db } = memDb();
    const req = new Request("https://meowsenger.alxnko.dev/auth/callback?code=abc&state=st&retry=1", {
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    const res = await handleCallback(req, env, deps(db, authOk()));
    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const body = await res.text();
    expect(body).toContain("Login session expired");
  });
});
