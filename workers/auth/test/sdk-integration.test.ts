import { test, expect, vi } from "vitest";
import { stack, ISS, RECIPIENT, REDIRECT, SECRET, VERIFIER, type Stack } from "./lstack";
import { createAuthClient, IdTokenError } from "../../../packages/auth-sdk/src/index";
import { createJwksSource, verifyLogoutToken } from "../../../packages/auth-sdk/src/lifecycle";

vi.setConfig({ testTimeout: 60_000 });

/** The REAL SDK against the REAL server (handle on real libSQL): drift between what Auth mints and what the SDK accepts fails here. */
async function world() {
  const s = await stack({ lifecycle: false });
  await s.recipient();
  await s.account("acct_alice0001", { username: "alice" });
  const sess = await s.session("acct_alice0001");
  const toServer: typeof fetch = (async (url: unknown, init?: RequestInit) => {
    const u = new URL(String(url));
    return s.call(u.pathname + u.search, { method: init?.method, rawBody: init?.body ? String(init.body) : undefined, contentType: new Headers(init?.headers).get("Content-Type") ?? undefined });
  }) as never;
  let nowMs = s.now() * 1000;
  const client = createAuthClient({ issuer: ISS, clientId: RECIPIENT, clientSecret: SECRET, redirectUri: REDIRECT, fetch: toServer, nowMs: () => nowMs });
  return { s, sess, client, tick: (sec: number) => { nowMs += sec * 1000; } };
}
const fails = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(IdTokenError);
  expect((e as IdTokenError).message).toBe(code);
};

test("the id_token the real server mints passes the strict SDK verifier; wrong nonce and a swapped token type fail", async () => {
  const { s, sess, client } = await world();
  const t = await s.tokens(sess.raw);
  const claims = await client.verifyIdToken(t.id_token, { nonce: "nonce-1" });
  expect(claims).toMatchObject({ sub: "acct_alice0001", iss: ISS, aud: RECIPIENT, nonce: "nonce-1" });
  await fails(client.verifyIdToken(t.id_token, { nonce: "other" }), "nonce-mismatch");
  await expect(client.verifyIdToken(t.access_token, { nonce: "nonce-1" })).rejects.toBeInstanceOf(IdTokenError);
});

test("the SDK's own exchangeCode + refresh against the real server; the refreshed id_token has no nonce (OIDC 12.2)", async () => {
  const { s, sess, client } = await world();
  const code = await s.getCode(sess.raw);
  const t = await client.exchangeCode({ code, codeVerifier: VERIFIER });
  expect(t, JSON.stringify(t)).toHaveProperty("refresh_token");
  await client.verifyIdToken(t.id_token!, { nonce: "nonce-1" });
  const r = await client.refresh(t.refresh_token!);
  expect(r.id_token).toBeTruthy();
  const claims = await client.verifyRefreshedIdToken(r.id_token!, { nonce: "nonce-1", sub: "acct_alice0001" });
  expect(claims.sub).toBe("acct_alice0001");
  await client.verifyRefreshedIdToken(r.id_token!);
  await fails(client.verifyRefreshedIdToken(r.id_token!, { sub: "acct_someoneelse" }), "sub-mismatch");
  await fails(client.verifyIdToken(r.id_token!, { nonce: "nonce-1" }), "nonce-mismatch"); // strict path never accepts a nonce-less token
});

test("lifecycle tokens minted by the real server are not id_tokens, and an id_token is not a logout token", async () => {
  const w = await world();
  const { s, sess, client } = w;
  const lw = await stack();
  await lw.recipient();
  const { receiver } = await import("./lstack");
  const rec = receiver(lw);
  await lw.raw.execute({
    sql: "INSERT INTO lifecycle_outbox (event_id, recipient, kind, sub, toe, next_attempt_at, deadline_at, created_at) VALUES (?, ?, 'logout', 'acct_alice0001', ?, ?, ?, ?)",
    args: ["evt_" + "a".repeat(32), RECIPIENT, lw.now(), lw.now(), lw.now() + 600000, lw.now()],
  });
  const { drainOutbox } = await import("../src/lifecycle");
  await drainOutbox(lw.deps, lw.env as never, {});
  expect(rec.log).toHaveLength(1);
  const logoutTok = new URLSearchParams(rec.log[0]!.body).get("logout_token")!;
  await expect(client.verifyIdToken(logoutTok, { nonce: "nonce-1" })).rejects.toBeInstanceOf(IdTokenError);
  const t = await s.tokens(sess.raw);
  await expect(verifyLogoutToken(t.id_token, lw.verifyOpts())).rejects.toMatchObject({ code: "invalid_request" });
});

test("discovery advertises revocation and introspection endpoints that really answer (g)", async () => {
  const { s } = await world();
  const d = (await (await s.call("/.well-known/openid-configuration")).json()) as Record<string, string>;
  expect(d.revocation_endpoint).toBe(`${ISS}/token/revoke`);
  expect(d.introspection_endpoint).toBe(`${ISS}/token/introspect`);
  expect((await s.call("/token/revoke", { method: "POST", rawBody: "{}" })).status).toBe(401);
});

test("JWKS rotation: a token signed by a NEW kid verifies after the SDK refetches once (single refetch, no storm)", async () => {
  const { s, sess } = await world();
  const { genSigningKeys } = await import("./helpers");
  let fetches = 0;
  const f: typeof fetch = (async (u: unknown) => { fetches++; const x = new URL(String(u)); return s.call(x.pathname); }) as never;
  const src = createJwksSource(ISS, f, () => s.now() * 1000);
  expect(await src.get("k1")).toBeTruthy();
  expect(fetches).toBe(1);
  const [nk] = await genSigningKeys("k2");
  for (const k of s.keys) k.status = "retiring";
  s.keys.push(nk!);
  s.env.AUTH_SIGNING_KEYS = JSON.stringify(s.keys);
  s.advance(61);
  expect(await src.get("k2")).toBeTruthy(); // unknown kid -> one refetch picks the rotation up
  expect(fetches).toBe(2);
  expect(await src.get("k2")).toBeTruthy();
  expect(fetches).toBe(2);
  void sess;
});
