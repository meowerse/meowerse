import { test, expect } from "bun:test";
import { b64urlEncode, LIFECYCLE_TYP, EVT } from "@meowerse/auth-shared";
import { createAuthClient, createJwksSource, verifyLogoutToken, verifySecurityEvent, LifecycleTokenError, IdTokenError, type JwksSource } from "../src/index";

const enc = new TextEncoder();
const ISS = "https://iss";
const CID = "mw_recv";
const NOW = 1_000_000;
const SUB = "acct_abcdef1234567890";
const JTI = "evt_" + "a".repeat(32);
const STATE = "s".repeat(43);

async function makeKey(kid = "k1") {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey("jwk", kp.publicKey);
  return { kp, jwk: { ...pub, kid, alg: "ES256", use: "sig" } as JsonWebKey };
}
async function sign(kp: CryptoKeyPair, header: Record<string, unknown>, payload: Record<string, unknown>, sigTransform?: (s: Uint8Array) => Uint8Array) {
  const input = `${b64urlEncode(enc.encode(JSON.stringify(header)))}.${b64urlEncode(enc.encode(JSON.stringify(payload)))}`;
  let sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, enc.encode(input)));
  if (sigTransform) sig = sigTransform(sig);
  return `${input}.${b64urlEncode(sig)}`;
}
const logoutPayload = (over: Record<string, unknown> = {}) => ({ iss: ISS, aud: CID, iat: NOW, exp: NOW + 120, jti: JTI, sub: SUB, toe: NOW, events: { [EVT.BCL]: {} }, ...over });
const purgePayload = (over: Record<string, unknown> = {}) => ({
  iss: ISS, aud: CID, iat: NOW, exp: NOW + 120, jti: JTI, toe: NOW,
  sub_id: { format: "iss_sub", iss: ISS, sub: SUB }, events: { [EVT.PURGED]: {} }, ...over,
});
const verifyPayload = (over: Record<string, unknown> = {}) => ({
  iss: ISS, aud: CID, iat: NOW, exp: NOW + 120, jti: JTI, toe: NOW,
  sub_id: { format: "opaque", id: CID }, events: { [EVT.VERIFY]: { state: STATE } }, ...over,
});
const LH = (over: Record<string, unknown> = {}) => ({ alg: "ES256", kid: "k1", typ: LIFECYCLE_TYP.LOGOUT, ...over });
const SH = (over: Record<string, unknown> = {}) => ({ alg: "ES256", kid: "k1", typ: LIFECYCLE_TYP.SET, ...over });

async function setup() {
  const { kp, jwk } = await makeKey();
  const jwks: JwksSource = { get: async (kid) => (kid === "k1" ? jwk : null) };
  const o = { issuer: ISS, clientId: CID, jwks, now: NOW };
  return { kp, jwk, o };
}
const rejects = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(LifecycleTokenError);
  expect((e as LifecycleTokenError).code).toBe(code);
};

test("confusion matrix: each validator accepts exactly one token class", async () => {
  const { kp, o } = await setup();
  const logout = await sign(kp, LH(), logoutPayload());
  const purge = await sign(kp, SH(), purgePayload());
  const idTok = await sign(kp, { alg: "ES256", kid: "k1", typ: "JWT" }, { iss: ISS, sub: SUB, aud: CID, azp: CID, token_use: "id", iat: NOW, exp: NOW + 300, nonce: "n" });
  const access = await sign(kp, { alg: "ES256", kid: "k1", typ: "at+jwt" }, { iss: ISS, sub: SUB, aud: CID, token_use: "access", iat: NOW, exp: NOW + 300 });

  expect((await verifyLogoutToken(logout, o)).sub).toBe(SUB);
  expect(await verifySecurityEvent(purge, o)).toEqual({ kind: "purge", sub: SUB, jti: JTI, toe: NOW });
  await rejects(verifySecurityEvent(logout, o), "invalid_request"); // typ
  await rejects(verifyLogoutToken(purge, o), "invalid_request"); // typ (and no top-level sub)
  for (const t of [idTok, access]) {
    await rejects(verifyLogoutToken(t, o), "invalid_request");
    await rejects(verifySecurityEvent(t, o), "invalid_request");
  }
  // Same claims, other class's typ: only the typ separates these (a planted "no typ check" must turn this red).
  await rejects(verifyLogoutToken(await sign(kp, SH(), logoutPayload()), o), "invalid_request");
  await rejects(verifySecurityEvent(await sign(kp, LH(), purgePayload()), o), "invalid_request");
  await rejects(verifyLogoutToken(await sign(kp, { alg: "ES256", kid: "k1", typ: "JWT" }, logoutPayload()), o), "invalid_request");
  // lifecycle tokens are never ID tokens, even for a client that supplies a nonce (the SDK id_token path)
  const client = createAuthClient({ issuer: ISS, clientId: CID, redirectUri: "https://a/cb", fetch: (async () => new Response(JSON.stringify({ keys: [o.jwks && (await o.jwks.get("k1"))] }))) as unknown as typeof fetch });
  for (const t of [logout, purge]) {
    const e = await client.verifyIdToken(t, { nonce: "n", now: NOW }).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(IdTokenError);
    expect((e as IdTokenError).code).toBe("wrong-token-type");
  }
  // the same, with a forged typ:"JWT" header but the lifecycle `events` claim
  const disguised = await sign(kp, { alg: "ES256", kid: "k1", typ: "JWT" }, { ...logoutPayload({ token_use: "id", aud: CID, azp: CID }), nonce: "n" });
  const e2 = await client.verifyIdToken(disguised, { nonce: "n", now: NOW }).then(() => null, (x) => x);
  expect((e2 as IdTokenError).code).toBe("wrong-token-type");
});

test("verify SET: state is returned; foreign opaque id, short state and unknown events are handled", async () => {
  const { kp, o } = await setup();
  expect(await verifySecurityEvent(await sign(kp, SH(), verifyPayload()), o)).toEqual({ kind: "verify", state: STATE, jti: JTI });
  await rejects(verifySecurityEvent(await sign(kp, SH(), verifyPayload({ events: { [EVT.VERIFY]: { state: "short" } } })), o), "invalid_request");
  await rejects(verifySecurityEvent(await sign(kp, SH(), verifyPayload({ sub_id: { format: "opaque", id: "other" } })), o), "invalid_request");
  const unknown = await sign(kp, SH(), purgePayload({ events: { "https://example/other": {} } }));
  expect(await verifySecurityEvent(unknown, o)).toEqual({ kind: "unknown", jti: JTI });
});

test("header rejections", async () => {
  const { kp, o } = await setup();
  const L = (h: Record<string, unknown>) => sign(kp, h, logoutPayload()).then((t) => verifyLogoutToken(t, o));
  for (const alg of ["none", "HS256", "RS256"]) await rejects(L(LH({ alg })), "invalid_request");
  await rejects(L(LH({ typ: "application/logout+jwt" })), "invalid_request");
  await rejects(L(LH({ typ: "Logout+JWT" })), "invalid_request");
  await rejects(L(LH({ kid: undefined })), "invalid_request");
  await rejects(L(LH({ kid: "" })), "invalid_request");
  await rejects(L(LH({ kid: "unknown" })), "invalid_key");
  for (const k of ["jku", "crit", "jwk", "x5u", "x5c", "b64"]) await rejects(L(LH({ [k]: k === "crit" ? ["b64"] : k === "b64" ? false : "x" })), "invalid_request");
});

test("shape and signature rejections", async () => {
  const { kp, o } = await setup();
  const good = await sign(kp, LH(), logoutPayload());
  await rejects(verifyLogoutToken(42 as unknown as string, o), "invalid_request");
  await rejects(verifyLogoutToken("a.b", o), "invalid_request");
  await rejects(verifyLogoutToken(good + ".x", o), "invalid_request");
  await rejects(verifyLogoutToken(good + "=", o), "invalid_request");
  await rejects(verifyLogoutToken("x".repeat(4097), o), "invalid_request");
  const [h, p] = good.split(".");
  await rejects(verifyLogoutToken(`${h}.${p}.`, o), "invalid_request"); // empty segment
  // header / payload that decode but are not JSON objects
  await rejects(verifyLogoutToken(`${b64urlEncode(enc.encode("[1]"))}.${p}.AAAA`, o), "invalid_request");
  await rejects(verifyLogoutToken(`${b64urlEncode(enc.encode("not json"))}.${p}.AAAA`, o), "invalid_request");
  // 65-byte signature; flipped signature; swapped payload
  await rejects(verifyLogoutToken(await sign(kp, LH(), logoutPayload(), (s) => new Uint8Array([...s, 0])), o), "invalid_key");
  await rejects(verifyLogoutToken(await sign(kp, LH(), logoutPayload(), (s) => { const c = s.slice(); c[0] = c[0]! ^ 1; return c; }), o), "invalid_key");
  const forged = b64urlEncode(enc.encode(JSON.stringify(logoutPayload({ sub: "acct_zzzzzzzzzz" }))));
  await rejects(verifyLogoutToken(`${h}.${forged}.${good.split(".")[2]}`, o), "invalid_key");
  // a key that is not an EC key makes import fail: still invalid_key
  const broken: JwksSource = { get: async () => ({ kty: "oct", k: "AAAA" }) };
  await rejects(verifyLogoutToken(good, { ...o, jwks: broken }), "invalid_key");
  // signed by a different key under the same kid
  const other = await makeKey();
  await rejects(verifyLogoutToken(await sign(other.kp, LH(), logoutPayload()), o), "invalid_key");
  // payload that is not an object
  const arrPayload = b64urlEncode(enc.encode("[]"));
  const input = `${h}.${arrPayload}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, enc.encode(input)));
  await rejects(verifyLogoutToken(`${input}.${b64urlEncode(sig)}`, o), "invalid_request");
});

test("claim rejections (iss, aud, time, jti, sub, events, forbidden claims)", async () => {
  const { kp, o } = await setup();
  const L = (over: Record<string, unknown>, now = NOW) => sign(kp, LH(), logoutPayload(over)).then((t) => verifyLogoutToken(t, { ...o, now }));
  await rejects(L({ iss: "https://evil" }), "invalid_issuer");
  await rejects(L({ aud: "other" }), "invalid_audience");
  await rejects(L({ aud: [CID] }), "invalid_audience");
  await rejects(L({ exp: undefined }), "invalid_request"); // missing exp
  await rejects(L({ exp: NOW + 1.5 }), "invalid_request");
  await rejects(L({ iat: undefined }), "invalid_request");
  await rejects(L({ exp: NOW + 301 }), "invalid_request"); // exp - iat = 301
  expect((await L({ exp: NOW + 300 })).sub).toBe(SUB);
  await rejects(L({ exp: NOW }), "invalid_request"); // exp must be > iat
  await rejects(L({ iat: NOW + 61, exp: NOW + 100 }), "invalid_request");
  expect((await L({ iat: NOW + 60, exp: NOW + 100, toe: NOW })).sub).toBe(SUB);
  await rejects(L({ nbf: NOW + 61 }), "invalid_request");
  await rejects(L({ nbf: "x" }), "invalid_request");
  expect((await L({ nbf: NOW + 60 })).sub).toBe(SUB);
  // boundary: accepted at exp + 60, rejected at exp + 61
  expect((await L({}, NOW + 120 + 60)).sub).toBe(SUB);
  await rejects(L({}, NOW + 120 + 61), "invalid_request");
  for (const jti of [undefined, "evt_short", "EVT_" + "a".repeat(32), "evt_" + "A".repeat(32), JTI + "0"]) await rejects(L({ jti }), "invalid_request");
  for (const sub of [undefined, "acct_x", "user_abcdef1234", "acct_" + "a".repeat(65), "acct_ab cdef"]) await rejects(L({ sub }), "invalid_request");
  await rejects(L({ toe: undefined }), "invalid_request");
  await rejects(L({ toe: NOW + 61 }), "invalid_request");
  await rejects(L({ events: {} }), "invalid_request");
  await rejects(L({ events: { [EVT.BCL]: {}, "https://x": {} } }), "invalid_request"); // two keys
  await rejects(L({ events: { [EVT.BCL]: "x" } }), "invalid_request"); // non-object value
  await rejects(L({ events: { [EVT.BCL]: { a: 1 } } }), "invalid_request"); // BCL value must be {}
  await rejects(L({ events: { [EVT.PURGED]: {} } }), "invalid_request"); // wrong event class for a logout token
  await rejects(L({ events: [] }), "invalid_request");
  for (const k of ["nonce", "token_use", "sid", "azp", "at_hash"]) await rejects(L({ [k]: "x" }), "invalid_request");
  await rejects(L({ sub_id: { format: "iss_sub", iss: ISS, sub: SUB } }), "invalid_request"); // sub + sub_id
});

test("SET claim rejections", async () => {
  const { kp, o } = await setup();
  const S = (over: Record<string, unknown>) => sign(kp, SH(), purgePayload(over)).then((t) => verifySecurityEvent(t, o));
  await rejects(S({ sub: SUB }), "invalid_request"); // top-level sub
  await rejects(S({ sub_id: { format: "iss_sub", iss: "https://evil", sub: SUB } }), "invalid_request"); // foreign iss
  await rejects(S({ sub_id: { format: "iss_sub", iss: ISS, sub: "acct_x" } }), "invalid_request");
  await rejects(S({ sub_id: { format: "email", email: "a@b" } }), "invalid_request");
  await rejects(S({ sub_id: undefined }), "invalid_request");
  await rejects(S({ events: { [EVT.PURGED]: { reason: "x" } } }), "invalid_request");
  await rejects(S({ events: { [EVT.PURGED]: {}, [EVT.VERIFY]: { state: STATE } } }), "invalid_request");
  for (const k of ["nonce", "token_use", "sid", "azp", "at_hash"]) await rejects(S({ [k]: "x" }), "invalid_request");
});

test("createJwksSource: refetch on unknown kid once per 60 s, TTL 600 s, failure keeps old keys", async () => {
  const a = await makeKey("k1");
  const b = await makeKey("k2");
  let clock = 0;
  let calls = 0;
  let keys: JsonWebKey[] = [a.jwk];
  let fail = false;
  const f = (async () => {
    calls++;
    if (fail) throw new Error("down");
    return new Response(JSON.stringify({ keys: [...keys, { junk: true }] }));
  }) as unknown as typeof fetch;
  const src = createJwksSource(ISS + "/", f, () => clock);
  expect((await src.get("k1"))?.kid).toBe("k1");
  expect(calls).toBe(1);
  expect((await src.get("k1"))?.kid).toBe("k1");
  expect(calls).toBe(1); // cached
  clock += 61_000;
  expect(await src.get("k2")).toBeNull(); // unknown kid: ONE refetch...
  expect(calls).toBe(2);
  keys = [a.jwk, b.jwk];
  clock += 30_000;
  expect(await src.get("k2")).toBeNull(); // ...but not again within 60 s (rotation not visible yet)
  expect(calls).toBe(2);
  clock += 31_000;
  expect((await src.get("k2"))?.kid).toBe("k2"); // after the cooldown the rotated key is found
  expect(calls).toBe(3);
  clock += 601_000; // stale: refetch even for a known kid
  fail = true;
  expect((await src.get("k1"))?.kid).toBe("k1"); // failure keeps the old keys
  expect(calls).toBe(4);
  expect(await src.get("zz")).toBeNull();
  expect(calls).toBe(4); // cooldown also bounds failing refetches
  // non-OK answer and bad body both keep the cache
  fail = false;
  let mode: "http" | "shape" = "http";
  const g = (async () => (mode === "http" ? new Response("x", { status: 500 }) : new Response(JSON.stringify({ nope: 1 })))) as unknown as typeof fetch;
  const s2 = createJwksSource(ISS, g, () => clock);
  expect(await s2.get("k1")).toBeNull();
  clock += 61_000;
  mode = "shape";
  expect(await s2.get("k1")).toBeNull();
});

test("verifyRefreshedIdToken: nonce absent or equal to the original; strict verifyIdToken still requires it", async () => {
  const { kp, jwk } = await makeKey();
  const f = (async () => new Response(JSON.stringify({ keys: [jwk] }))) as unknown as typeof fetch;
  const c = createAuthClient({ issuer: ISS, clientId: CID, redirectUri: "https://a/cb", fetch: f });
  const idp = (over: Record<string, unknown> = {}) => ({ iss: ISS, sub: SUB, aud: CID, azp: CID, token_use: "id", iat: NOW, exp: NOW + 300, ...over });
  const tok = (over: Record<string, unknown> = {}) => sign(kp, { alg: "ES256", kid: "k1", typ: "JWT" }, idp(over));
  const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as IdTokenError).code);
  // what the real server mints on refresh: no nonce
  expect(await code(c.verifyRefreshedIdToken(await tok(), { nonce: "orig", now: NOW }))).toBe("ok");
  expect(await code(c.verifyRefreshedIdToken(await tok(), { now: NOW }))).toBe("ok");
  expect(await code(c.verifyRefreshedIdToken(await tok({ nonce: "orig" }), { nonce: "orig", now: NOW }))).toBe("ok");
  expect(await code(c.verifyRefreshedIdToken(await tok({ nonce: "fresh" }), { nonce: "orig", now: NOW }))).toBe("nonce-mismatch");
  expect(await code(c.verifyRefreshedIdToken(await tok({ nonce: "x" }), { now: NOW }))).toBe("nonce-mismatch"); // no original known
  expect(await code(c.verifyRefreshedIdToken(await tok({ nonce: "x" }), { nonce: "", now: NOW }))).toBe("nonce-mismatch");
  expect(await code(c.verifyRefreshedIdToken(await tok(), { sub: "acct_other", now: NOW }))).toBe("sub-mismatch");
  expect(await code(c.verifyRefreshedIdToken(await tok(), { sub: SUB, now: NOW }))).toBe("ok");
  expect(await code(c.verifyRefreshedIdToken(await tok({ aud: "other" }), { now: NOW }))).toBe("aud-mismatch");
  expect(await code(c.verifyRefreshedIdToken(await tok({ exp: NOW - 100 }), { now: NOW }))).toBe("expired");
  // the authorization-callback path stays strict
  expect(await code(c.verifyIdToken(await tok(), { nonce: "orig", now: NOW }))).toBe("nonce-mismatch");
  expect(await code(c.verifyIdToken(await tok(), { nonce: "", now: NOW }))).toBe("nonce-required");
  // a refreshed token still must be an id token: a lifecycle token with typ JWT is refused
  expect(await code(c.verifyRefreshedIdToken(await sign(kp, { alg: "ES256", kid: "k1", typ: "JWT" }, idp({ events: { [EVT.BCL]: {} } })), { now: NOW }))).toBe("wrong-token-type");
});
