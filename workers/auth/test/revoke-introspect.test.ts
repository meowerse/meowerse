import { test, expect } from "vitest";
import { handle } from "../src/index";
import { hashPassword } from "../src/crypto";
import { signJwt } from "../src/jwt";
import { mintTokens, recordAccessToken } from "../src/token";
import { createRefreshToken } from "../src/refresh";
import { genSigningKeys, memStore } from "./helpers";

const NOW = 1000;
const AUD = "https://api.meow";

async function fixture() {
  const store = memStore();
  const keys = await genSigningKeys("k1", "active");
  const env = { AUTH_SIGNING_KEYS: JSON.stringify(keys), ISSUER: "https://iss", WEB_ORIGIN: "https://web", RESOURCE_AUD: AUD, STATE_SECRET: "s", CORS_ORIGINS: "https://web" };
  const deps = { getDb: () => store.db, clock: () => NOW };
  const signingKey = await crypto.subtle.importKey("jwk", keys[0]!.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const phc = await hashPassword("mws_sec", { rounds: 1, iter: 500 });
  for (const id of ["mw_a", "mw_b"]) {
    store.tables.oauth_clients.push({ client_id: id, status: "active", client_type: "confidential", display_name: id, logo_url: null, allowed_scopes: '["openid"]', allow_offline_access: 1, verified_only: 0, first_party: 0 });
    store.tables.oauth_client_secrets.push({ client_id: id, secret_phc: phc });
  }
  store.tables.oauth_clients.push({ client_id: "mw_pub", status: "active", client_type: "public", display_name: "p", logo_url: null, allowed_scopes: '["openid"]', allow_offline_access: 0, verified_only: 0, first_party: 0 });
  store.tables.accounts.push({ id: "acct_1", username: "neko", display_name: "N", avatar_url: null });
  async function mint(clientId: string, family = "fam_" + clientId) {
    const m = await mintTokens({ accountId: "acct_1", clientId, scope: ["openid", "profile"], nonce: null, authTime: NOW, verified: false, issuer: "https://iss", resourceAud: AUD, signingKey, kid: "k1", family, now: NOW });
    await recordAccessToken(store.db, { jti: m.jti, accountId: "acct_1", clientId, scope: ["openid", "profile"], family, now: NOW });
    return m;
  }
  const post = (path: string, clientId: string | null, body: Record<string, string>) =>
    handle(
      new Request(`https://iss${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(clientId ? { Authorization: "Basic " + btoa(`${clientId}:mws_sec`) } : {}) },
        body: JSON.stringify(body),
      }),
      env as never,
      deps as never,
    );
  const intro = async (clientId: string, token: string) => ((await post("/token/introspect", clientId, { token })).json() as Promise<Record<string, unknown>>);
  const userinfo = (at: string) => handle(new Request("https://iss/userinfo", { headers: { Authorization: `Bearer ${at}` } }), env as never, deps as never);
  return { store, env, deps, signingKey, mint, post, intro, userinfo };
}

test("revoke 401s for unauthenticated and public clients, introspect too", async () => {
  const f = await fixture();
  const m = await f.mint("mw_a");
  expect((await f.post("/token/revoke", null, { token: m.access_token })).status).toBe(401);
  expect((await f.post("/token/introspect", null, { token: m.access_token })).status).toBe(401);
  const pub = await f.post("/token/revoke", "mw_pub", { token: m.access_token });
  expect(pub.status).toBe(401);
  expect((await f.intro("mw_a", m.access_token)).active).toBe(true); // nothing was revoked
});

test("introspect of a live access JWT returns the RFC 7662 body", async () => {
  const f = await fixture();
  const m = await f.mint("mw_a");
  expect(await f.intro("mw_a", m.access_token)).toEqual({ active: true, scope: "openid profile", client_id: "mw_a", sub: "acct_1", exp: NOW + 900, iat: NOW, token_type: "Bearer", jti: m.jti });
});

test("revoking an access JWT kills introspect AND userinfo", async () => {
  const f = await fixture();
  const m = await f.mint("mw_a");
  expect((await f.userinfo(m.access_token)).status).toBe(200);
  const r = await f.post("/token/revoke", "mw_a", { token: m.access_token });
  expect(r.status).toBe(200);
  expect(await r.text()).toBe("{}");
  expect((await f.intro("mw_a", m.access_token)).active).toBe(false);
  expect((await f.userinfo(m.access_token)).status).toBe(401);
});

test("the pre-#140 raw-jti form is not accepted: introspect is inactive and revoke is a no-op (the JWT still works)", async () => {
  // Audit (WP3): nothing sends a bare jti (the only credential a client holds is the JWT; SDK/Meowsenger/docs never do), and
  // a jti is readable by every holder of the token, so the compatibility path was removed.
  const f = await fixture();
  const m = await f.mint("mw_a");
  expect((await f.intro("mw_a", m.jti)).active).toBe(false);
  expect((await f.post("/token/revoke", "mw_a", { token: m.jti })).status).toBe(200);
  expect((await f.intro("mw_a", m.access_token)).active).toBe(true);
  expect((await f.post("/token/revoke", "mw_a", { token: m.access_token })).status).toBe(200);
  expect((await f.intro("mw_a", m.access_token)).active).toBe(false);
});

test("another client's token: revoke is a no-op, introspect is inactive (JWT and raw jti)", async () => {
  const f = await fixture();
  const m = await f.mint("mw_a");
  for (const tok of [m.access_token, m.jti]) {
    expect((await f.intro("mw_b", tok)).active).toBe(false);
    const r = await f.post("/token/revoke", "mw_b", { token: tok });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("{}");
  }
  expect((await f.intro("mw_a", m.access_token)).active).toBe(true);
  expect((await f.userinfo(m.access_token)).status).toBe(200);
});

test("a JWT whose client_id claim differs from its DB row owner is not honoured for the claimed client", async () => {
  const f = await fixture();
  const m = await f.mint("mw_a");
  // mw_b forges nothing it can sign; but a validly signed token naming mw_b whose jti belongs to mw_a must not revoke mw_a's row.
  const forged = await signJwt({ kid: "k1", typ: "at+jwt" }, { iss: "https://iss", sub: "acct_1", aud: AUD, client_id: "mw_b", token_use: "access", jti: m.jti, iat: NOW, exp: NOW + 900 }, f.signingKey);
  await f.post("/token/revoke", "mw_b", { token: forged });
  expect((await f.intro("mw_a", m.access_token)).active).toBe(true);
});

test("garbage, id_token, foreign-key and expired tokens: revoke 200 {} identical to unknown; introspect inactive", async () => {
  const f = await fixture();
  const m = await f.mint("mw_a");
  const other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const foreign = await signJwt({ kid: "k1", typ: "at+jwt" }, { iss: "https://iss", aud: AUD, client_id: "mw_a", token_use: "access", jti: m.jti, exp: NOW + 900 }, other.privateKey);
  const expired = await signJwt({ kid: "k1", typ: "at+jwt" }, { iss: "https://iss", aud: AUD, client_id: "mw_a", token_use: "access", jti: m.jti, exp: 5 }, f.signingKey);
  for (const tok of ["", "garbage", "a.b.c", m.id_token, foreign, expired, "at_unknown"]) {
    const r = await f.post("/token/revoke", "mw_a", { token: tok });
    expect([r.status, await r.text()], tok).toEqual([200, "{}"]);
    expect(await f.intro("mw_a", tok), tok).toEqual({ active: false });
  }
  expect((await f.intro("mw_a", m.access_token)).active).toBe(true); // none of that touched the real token
});

test("revoking a refresh token revokes the whole family; next refresh fails; wrong client no-op", async () => {
  const f = await fixture();
  const m = await f.mint("mw_a", "fam_r");
  const rt = await createRefreshToken(f.store.db, { accountId: "acct_1", clientId: "mw_a", scope: ["openid", "offline_access"], family: "fam_r", now: NOW });
  const refresh = (c: string, t: string) => f.post("/token", c, { grant_type: "refresh_token", refresh_token: t });

  // another client: no-op
  expect((await f.post("/token/revoke", "mw_b", { token: rt, token_type_hint: "refresh_token" })).status).toBe(200);
  expect((await f.intro("mw_a", m.access_token)).active).toBe(true);

  // owner, with hint
  const r = await f.post("/token/revoke", "mw_a", { token: rt, token_type_hint: "refresh_token" });
  expect([r.status, await r.text()]).toEqual([200, "{}"]);
  expect((await f.intro("mw_a", m.access_token)).active).toBe(false); // family access token revoked too
  expect((await refresh("mw_a", rt)).status).toBe(400);
});

test("revoking a refresh token without a hint (rt_ prefix) works; a fresh family is unaffected", async () => {
  const f = await fixture();
  const keep = await f.mint("mw_a", "fam_keep");
  const m = await f.mint("mw_a", "fam_r");
  const rt = await createRefreshToken(f.store.db, { accountId: "acct_1", clientId: "mw_a", scope: ["openid"], family: "fam_r", now: NOW });
  await f.post("/token/revoke", "mw_a", { token: rt });
  expect((await f.intro("mw_a", m.access_token)).active).toBe(false);
  expect((await f.intro("mw_a", keep.access_token)).active).toBe(true);
});

test("refresh reuse detection still revokes the family", async () => {
  const f = await fixture();
  const m = await f.mint("mw_a", "fam_u");
  const rt = await createRefreshToken(f.store.db, { accountId: "acct_1", clientId: "mw_a", scope: ["openid", "offline_access"], family: "fam_u", now: NOW });
  const refresh = () => f.post("/token", "mw_a", { grant_type: "refresh_token", refresh_token: rt });
  expect((await refresh()).status).toBe(200);
  expect((await refresh()).status).toBe(400); // reuse
  expect((await f.intro("mw_a", m.access_token)).active).toBe(false);
});

test("id_token_hint: an access token is rejected, a real id token accepted", async () => {
  const f = await fixture();
  f.store.tables.oauth_client_redirect_uris.push({ client_id: "mw_a", redirect_uri: "https://app/cb" });
  const m = await f.mint("mw_a");
  const go = async (hint: string) =>
    (await handle(new Request(`https://iss/logout?${new URLSearchParams({ id_token_hint: hint, post_logout_redirect_uri: "https://app/cb" })}`), f.env as never, f.deps as never)).headers.get("Location");
  expect(await go(m.id_token)).toBe("https://app/cb");
  // access token carrying a client aud (typ at+jwt) must not select the allowlist
  const at = await signJwt({ kid: "k1", typ: "at+jwt" }, { iss: "https://iss", aud: "mw_a", token_use: "access", jti: "x", exp: NOW + 900 }, f.signingKey);
  expect(await go(at)).toBe("https://web");
  expect(await go(m.access_token)).toBe("https://web");
});
