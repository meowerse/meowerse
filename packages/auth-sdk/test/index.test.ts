import { test, expect } from "bun:test";
import { b64urlEncode, verifyPkceS256 } from "@meowerse/auth-shared";
import { createAuthClient, defineAuthClient, provision, IdTokenError } from "../src/index";

const enc = new TextEncoder();

async function makeKey() {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey("jwk", kp.publicKey);
  return { kp, jwks: { keys: [{ ...pub, kid: "k1", alg: "ES256", use: "sig" }] } };
}

async function signIdToken(kp: CryptoKeyPair, payload: Record<string, unknown>, alg = "ES256", kid = "k1") {
  const header = b64urlEncode(enc.encode(JSON.stringify({ alg, kid, typ: "JWT" })));
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const input = `${header}.${body}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, enc.encode(input)));
  return `${input}.${b64urlEncode(sig)}`;
}

function jwksFetch(jwks: unknown): typeof fetch {
  return (async (url: string) => {
    if (String(url).endsWith("/jwks")) return new Response(JSON.stringify(jwks));
    return new Response("{}");
  }) as unknown as typeof fetch;
}

test("buildAuthorizationUrl issues PKCE + state + nonce; challenge matches verifier", async () => {
  const client = createAuthClient({ issuer: "https://iss/", clientId: "mw_demo", redirectUri: "https://app/cb" });
  const txn = await client.buildAuthorizationUrl({ scope: "openid profile telegram", prompt: "consent" });
  const u = new URL(txn.url);
  expect(u.origin + u.pathname).toBe("https://iss/authorize");
  expect(u.searchParams.get("client_id")).toBe("mw_demo");
  expect(u.searchParams.get("code_challenge_method")).toBe("S256");
  expect(u.searchParams.get("state")).toBe(txn.state);
  expect(u.searchParams.get("prompt")).toBe("consent");
  expect(await verifyPkceS256(txn.codeVerifier, u.searchParams.get("code_challenge")!)).toBe(true);
});

test("exchangeCode + refresh POST form bodies; client_secret only when confidential", async () => {
  let captured: { url: string; init: RequestInit } | null = null;
  const f = (async (url: string, init: RequestInit) => {
    captured = { url, init };
    return new Response(JSON.stringify({ access_token: "at", id_token: "id", token_type: "Bearer", refresh_token: "rt" }));
  }) as unknown as typeof fetch;

  const pub = createAuthClient({ issuer: "https://iss", clientId: "mw_demo", redirectUri: "https://app/cb", fetch: f });
  await pub.exchangeCode({ code: "c", codeVerifier: "v" });
  expect(captured!.url).toBe("https://iss/token");
  expect(String(captured!.init.body)).toContain("grant_type=authorization_code");
  expect(String(captured!.init.body)).not.toContain("client_secret");

  const conf = createAuthClient({ issuer: "https://iss", clientId: "mw_demo", clientSecret: "mws_s", redirectUri: "https://app/cb", fetch: f });
  const r = await conf.refresh("rt1");
  expect(r.refresh_token).toBe("rt");
  expect(String(captured!.init.body)).toContain("grant_type=refresh_token");
  expect(String(captured!.init.body)).toContain("client_secret=mws_s");
});

const ISS = "https://iss";
const NOW = 1_000_000;
const base = (over: Record<string, unknown> = {}) => ({
  iss: ISS, sub: "u1", aud: "mw_demo", azp: "mw_demo", token_use: "id", iat: NOW, exp: NOW + 300, nonce: "n1", ...over,
});
const mk = (f: typeof fetch, extra: Record<string, unknown> = {}) =>
  createAuthClient({ issuer: ISS, clientId: "mw_demo", redirectUri: "https://app/cb", fetch: f, ...extra });
const fails = (p: Promise<unknown>, code: string) =>
  p.then(
    () => { throw new Error(`expected ${code}`); },
    (e) => { expect(e).toBeInstanceOf(IdTokenError); expect(e.code).toBe(code); expect(e.message).toBe(code); },
  );
// Signs with a custom header (typ etc.) so tests can vary it.
async function signWith(kp: CryptoKeyPair, header: Record<string, unknown>, payload: Record<string, unknown>) {
  const input = `${b64urlEncode(enc.encode(JSON.stringify(header)))}.${b64urlEncode(enc.encode(JSON.stringify(payload)))}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, enc.encode(input)));
  return `${input}.${b64urlEncode(sig)}`;
}

async function signRaw(kp: CryptoKeyPair, payloadJson: string) {
  const input = `${b64urlEncode(enc.encode(JSON.stringify({ alg: "ES256", kid: "k1", typ: "JWT" })))}.${b64urlEncode(enc.encode(payloadJson))}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, enc.encode(input)));
  return `${input}.${b64urlEncode(sig)}`;
}

test("verifyIdToken accepts a well-formed token and rejects bad signature/alg/shape", async () => {
  const { kp, jwks } = await makeKey();
  const c = mk(jwksFetch(jwks));
  const good = await signIdToken(kp, base());
  expect((await c.verifyIdToken(good, { nonce: "n1", now: NOW })).sub).toBe("u1");
  await fails(c.verifyIdToken(await signIdToken(kp, base({ iss: "evil" })), { nonce: "n1", now: NOW }), "iss-mismatch");
  await fails(c.verifyIdToken(await signIdToken(kp, base({ iss: "https://iss/" })), { nonce: "n1", now: NOW }), "iss-mismatch");
  await fails(c.verifyIdToken(await signIdToken(kp, base({ aud: "other" })), { nonce: "n1", now: NOW }), "aud-mismatch");
  const none = `${b64urlEncode(enc.encode(JSON.stringify({ alg: "none", kid: "k1" })))}.${b64urlEncode(enc.encode("{}"))}.`;
  await fails(c.verifyIdToken(none, { nonce: "n1", now: NOW }), "alg-not-allowed");
  const [h, p, s] = good.split(".");
  await fails(c.verifyIdToken("a.b", { nonce: "n1", now: NOW }), "malformed");
  await fails(c.verifyIdToken(`${h}.${p}.${s}.x`, { nonce: "n1", now: NOW }), "malformed");
  await fails(c.verifyIdToken(`!!!.${p}.${s}`, { nonce: "n1", now: NOW }), "malformed-header");
  await fails(c.verifyIdToken(`${h}.${p}.${s![0] === "A" ? "B" : "A"}${s!.slice(1)}`, { nonce: "n1", now: NOW }), "bad-signature");
  await fails(c.verifyIdToken(`${h}.${p}.@@@`, { nonce: "n1", now: NOW }), "bad-signature");
  // payload swapped, original signature kept
  const forged = b64urlEncode(enc.encode(JSON.stringify(base({ sub: "admin" }))));
  await fails(c.verifyIdToken(`${h}.${forged}.${s}`, { nonce: "n1", now: NOW }), "bad-signature");
});

test("verifyIdToken enforces exp (required, 60s skew), nbf and iat", async () => {
  const { kp, jwks } = await makeKey();
  const c = mk(jwksFetch(jwks));
  const v = async (over: Record<string, unknown>, now = NOW) => c.verifyIdToken(await signIdToken(kp, base(over)), { nonce: "n1", now });
  for (const exp of [undefined, null, "9999999999", { a: 1 }]) await fails(v({ exp }), "exp-missing");
  // JSON.stringify would turn Infinity into null, so craft the raw payload: 1e400 parses to Infinity
  const inf = await signRaw(kp, JSON.stringify(base({ exp: 0 })).replace('"exp":0', '"exp":1e400'));
  expect(JSON.parse(`{"e":1e400}`).e).toBe(Infinity);
  await fails(c.verifyIdToken(inf, { nonce: "n1", now: NOW }), "exp-missing");
  expect((await v({ exp: NOW - 60 })).sub).toBe("u1"); // now == exp + 60
  await fails(v({ exp: NOW - 61 }), "expired");
  expect((await v({ nbf: NOW + 60 })).sub).toBe("u1");
  await fails(v({ nbf: NOW + 61 }), "not-yet-valid");
  await fails(v({ nbf: "soon" }), "not-yet-valid");
  expect((await v({ iat: NOW + 60 })).sub).toBe("u1");
  await fails(v({ iat: NOW + 61 }), "iat-in-future");
});

test("verifyIdToken binds token purpose, aud/azp and kid", async () => {
  const { kp, jwks } = await makeKey();
  const c = mk(jwksFetch(jwks));
  const v = (over: Record<string, unknown>) => signIdToken(kp, base(over)).then((t) => c.verifyIdToken(t, { nonce: "n1", now: NOW }));
  const hdr = { alg: "ES256", kid: "k1" };
  expect((await c.verifyIdToken(await signWith(kp, { ...hdr, typ: "JWT" }, base()), { nonce: "n1", now: NOW })).sub).toBe("u1");
  await fails(c.verifyIdToken(await signWith(kp, { ...hdr, typ: "at+jwt" }, base()), { nonce: "n1", now: NOW }), "wrong-token-type");
  await fails(v({ token_use: "access" }), "wrong-token-type");
  await fails(v({ token_use: undefined }), "wrong-token-type");
  for (const typ of ["application/at+jwt", "AT+JWT", "jwt", undefined]) {
    await fails(c.verifyIdToken(await signWith(kp, { ...hdr, typ }, base()), { nonce: "n1", now: NOW }), "wrong-token-type");
  }
  expect((await v({ aud: ["mw_demo"], azp: undefined })).sub).toBe("u1");
  expect((await v({ aud: ["other", "mw_demo"], azp: "mw_demo" })).sub).toBe("u1");
  await fails(v({ aud: ["other"] }), "aud-mismatch");
  await fails(v({ aud: ["other", "mw_demo"], azp: undefined }), "azp-mismatch");
  await fails(v({ aud: ["other", "mw_demo"], azp: "other" }), "azp-mismatch");
  await fails(v({ azp: "other" }), "azp-mismatch");
  await fails(c.verifyIdToken(await signWith(kp, { alg: "ES256" }, base()), { nonce: "n1", now: NOW }), "kid-missing");
  await fails(c.verifyIdToken(await signWith(kp, { alg: "ES256", kid: 7 }, base()), { nonce: "n1", now: NOW }), "kid-missing");
});

test("verifyIdToken requires a matching nonce", async () => {
  const { kp, jwks } = await makeKey();
  let calls = 0;
  const c = mk(((u: string) => (calls++, jwksFetch(jwks)(u))) as unknown as typeof fetch);
  const tok = await signIdToken(kp, base());
  await fails(c.verifyIdToken(tok, undefined as never), "nonce-required");
  await fails(c.verifyIdToken(tok, {} as never), "nonce-required");
  await fails(c.verifyIdToken(tok, { nonce: "" }), "nonce-required");
  await fails(c.verifyIdToken(tok, { nonce: 5 as never }), "nonce-required");
  expect(calls).toBe(0); // rejected before any network
  await fails(c.verifyIdToken(tok, { nonce: "WRONG", now: NOW }), "nonce-mismatch");
  await fails(c.verifyIdToken(await signIdToken(kp, base({ nonce: undefined })), { nonce: "n1", now: NOW }), "nonce-mismatch");
});

test("JWKS: unknown kid refetches once, concurrent verifies share it, forced refetch is rate-limited", async () => {
  const a = await makeKey();
  const b = await makeKey();
  const jwksB = { keys: [{ ...b.jwks.keys[0], kid: "k2" }] };
  let served: unknown = a.jwks;
  let fetches = 0;
  let clock = 1_000_000_000;
  const f = (async () => (fetches++, await Promise.resolve(), new Response(JSON.stringify(served)))) as unknown as typeof fetch;
  const c = mk(f, { nowMs: () => clock });
  const old = await signIdToken(a.kp, base());
  await c.verifyIdToken(old, { nonce: "n1", now: NOW });
  expect(fetches).toBe(1);
  served = { keys: [...a.jwks.keys, ...jwksB.keys] };
  const rotated = await signIdToken(b.kp, base(), "ES256", "k2");
  const [r1, r2] = await Promise.all([c.verifyIdToken(rotated, { nonce: "n1", now: NOW }), c.verifyIdToken(rotated, { nonce: "n1", now: NOW })]);
  expect(r1.sub).toBe("u1");
  expect(r2.sub).toBe("u1");
  expect(fetches).toBe(2); // exactly one shared refetch
  // the rotation refetch used the 30s budget: a junk kid right after must not refetch
  await fails(c.verifyIdToken(await signIdToken(a.kp, base(), "ES256", "x0"), { nonce: "n1", now: NOW }), "unknown-kid");
  expect(fetches).toBe(2);
  clock += 31_000;
  // garbage kids: first forces a refetch, second within 30s does not
  const junk = (kid: string) => signIdToken(a.kp, base(), "ES256", kid);
  await fails(c.verifyIdToken(await junk("x1"), { nonce: "n1", now: NOW }), "unknown-kid");
  expect(fetches).toBe(3);
  await fails(c.verifyIdToken(await junk("x2"), { nonce: "n1", now: NOW }), "unknown-kid");
  expect(fetches).toBe(3);
  clock += 31_000;
  await fails(c.verifyIdToken(await junk("x3"), { nonce: "n1", now: NOW }), "unknown-kid");
  expect(fetches).toBe(4);
});

test("JWKS: TTL expiry refetches (injected clock)", async () => {
  const { kp, jwks } = await makeKey();
  let fetches = 0;
  let clock = 5_000_000;
  const f = (async () => (fetches++, new Response(JSON.stringify(jwks)))) as unknown as typeof fetch;
  const c = mk(f, { nowMs: () => clock, jwksTtlSeconds: 100 });
  const tok = await signIdToken(kp, base());
  await c.verifyIdToken(tok, { nonce: "n1", now: NOW });
  clock += 99_000;
  await c.verifyIdToken(tok, { nonce: "n1", now: NOW });
  expect(fetches).toBe(1);
  clock += 2_000;
  await c.verifyIdToken(tok, { nonce: "n1", now: NOW });
  expect(fetches).toBe(2);
});

test("JWKS: 500 / non-JSON / missing keys fail closed and do not poison a good cache", async () => {
  const { kp, jwks } = await makeKey();
  const bads: Array<() => Response> = [
    () => new Response("boom", { status: 500 }),
    () => new Response("<html>", { status: 200 }),
    () => new Response("{}"),
    () => new Response(JSON.stringify({ keys: "no" })),
  ];
  for (const bad of bads) {
    // cold cache: unavailable
    const cold = mk((async () => bad()) as unknown as typeof fetch);
    await fails(cold.verifyIdToken(await signIdToken(kp, base()), { nonce: "n1", now: NOW }), "jwks-unavailable");
  }
  // warm cache survives a bad refetch (TTL expiry and unknown-kid both)
  let mode: "good" | number = "good";
  let clock = 0;
  const f = (async () => (mode === "good" ? new Response(JSON.stringify(jwks)) : bads[mode]!())) as unknown as typeof fetch;
  const c = mk(f, { nowMs: () => clock, jwksTtlSeconds: 10 });
  const tok = await signIdToken(kp, base());
  await c.verifyIdToken(tok, { nonce: "n1", now: NOW });
  mode = 2;
  clock = 100_000; // TTL expired -> refetch fails closed
  await fails(c.verifyIdToken(tok, { nonce: "n1", now: NOW }), "jwks-unavailable");
  mode = "good"; // recovers; the failure was not cached
  expect((await c.verifyIdToken(tok, { nonce: "n1", now: NOW })).sub).toBe("u1");
  mode = 0;
  await fails(c.verifyIdToken(await signIdToken(kp, base(), "ES256", "nope"), { nonce: "n1", now: NOW }), "jwks-unavailable");
  expect((await c.verifyIdToken(tok, { nonce: "n1", now: NOW })).sub).toBe("u1"); // good cache kept
});

test("buildLogoutUrl carries id_token_hint + post_logout_redirect_uri", () => {
  const client = createAuthClient({ issuer: "https://iss", clientId: "mw_demo", redirectUri: "https://app/cb" });
  expect(client.buildLogoutUrl()).toBe("https://iss/logout");
  const u = new URL(client.buildLogoutUrl({ idTokenHint: "idt", postLogoutRedirectUri: "https://app/bye" }));
  expect(u.searchParams.get("id_token_hint")).toBe("idt");
  expect(u.searchParams.get("post_logout_redirect_uri")).toBe("https://app/bye");
});

test("config-as-code: defineAuthClient + provision PUTs to the management API", async () => {
  let captured: { url: string; init: RequestInit } | null = null;
  const f = (async (url: string, init: RequestInit) => {
    captured = { url, init };
    return new Response(JSON.stringify({ created: true, clientId: "mw_x" }));
  }) as unknown as typeof fetch;
  const manifest = defineAuthClient({ name: "my-app", displayName: "My App", redirectUris: ["https://app/cb"], scopes: ["openid", "profile"], verifiedOnly: true });
  const r = await provision(manifest, { issuer: "https://iss/", managementToken: "mgmt_t", fetch: f });
  expect(r.created).toBe(true);
  expect(captured!.url).toBe("https://iss/mgmt/v1/clients");
  expect((captured!.init.headers as Record<string, string>).Authorization).toBe("Bearer mgmt_t");
  const body = JSON.parse(String(captured!.init.body));
  expect(body).toMatchObject({ name: "my-app", redirect_uris: "https://app/cb", scopes: "openid profile", verified_only: "true" });
});

test("JWKS: junk entries are dropped, unusable bodies never replace a good cache", async () => {
  const { kp, jwks } = await makeKey();
  const good = jwks.keys[0];
  let body: unknown = { keys: [null, good, 5, "x", { kid: 1, kty: "EC" }, { kid: "nokty" }] };
  let clock = 0;
  const f = (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
  const c = mk(f, { nowMs: () => clock, jwksTtlSeconds: 10 });
  const tok = await signIdToken(kp, base());
  expect((await c.verifyIdToken(tok, { nonce: "n1", now: NOW })).sub).toBe("u1"); // [null, good] mixed
  for (const bad of [{ keys: [] }, { keys: [null] }, { keys: [null, 1] }]) {
    body = bad;
    clock += 100_000; // TTL expired -> refetch gets the bad body
    await fails(c.verifyIdToken(tok, { nonce: "n1", now: NOW }), "jwks-unavailable");
  }
  body = { keys: [null, good] };
  expect((await c.verifyIdToken(tok, { nonce: "n1", now: NOW })).sub).toBe("u1");
  const cold = mk((async () => new Response(JSON.stringify({ keys: [null] }))) as unknown as typeof fetch);
  await fails(cold.verifyIdToken(tok, { nonce: "n1", now: NOW }), "jwks-unavailable");
});

test("verifyIdToken rejects a non-finite clock before comparing times", async () => {
  const { kp, jwks } = await makeKey();
  const tok = await signIdToken(kp, base());
  await fails(mk(jwksFetch(jwks)).verifyIdToken(tok, { nonce: "n1", now: Number.NaN }), "bad-clock");
  await fails(mk(jwksFetch(jwks), { nowMs: () => Number.NaN }).verifyIdToken(tok, { nonce: "n1" }), "bad-clock");
});

test("jwksTtlSeconds must be finite and > 0, else default 3600 (Infinity is not forever)", async () => {
  const { kp, jwks } = await makeKey();
  const tok = await signIdToken(kp, base());
  for (const ttl of [Number.POSITIVE_INFINITY, Number.NaN, 0, -5]) {
    let fetches = 0;
    let clock = 0;
    const f = (async () => (fetches++, new Response(JSON.stringify(jwks)))) as unknown as typeof fetch;
    const c = mk(f, { nowMs: () => clock, jwksTtlSeconds: ttl });
    await c.verifyIdToken(tok, { nonce: "n1", now: NOW });
    clock = 3_599_000;
    await c.verifyIdToken(tok, { nonce: "n1", now: NOW });
    expect(fetches).toBe(1);
    clock = 3_601_000;
    await c.verifyIdToken(tok, { nonce: "n1", now: NOW });
    expect(fetches).toBe(2);
  }
});

test("JWKS: unknown kid on a cold start costs exactly one fetch; cached-then-unknown costs one forced refetch", async () => {
  const { kp, jwks } = await makeKey();
  let fetches = 0;
  const f = (async () => (fetches++, new Response(JSON.stringify(jwks)))) as unknown as typeof fetch;
  const c = mk(f, { nowMs: () => 0 });
  await fails(c.verifyIdToken(await signIdToken(kp, base(), "ES256", "nope"), { nonce: "n1", now: NOW }), "unknown-kid");
  expect(fetches).toBe(1);
  await fails(c.verifyIdToken(await signIdToken(kp, base(), "ES256", "nope2"), { nonce: "n1", now: NOW }), "unknown-kid");
  expect(fetches).toBe(2); // cached keys + unknown kid -> one forced refetch
});

test("JWKS: a failed in-flight fetch is shared by concurrent callers and not cached", async () => {
  const { kp, jwks } = await makeKey();
  let fetches = 0;
  let ok = false;
  const f = (async () => (fetches++, await Promise.resolve(), ok ? new Response(JSON.stringify(jwks)) : new Response("x", { status: 503 }))) as unknown as typeof fetch;
  const c = mk(f);
  const tok = await signIdToken(kp, base());
  const rs = await Promise.allSettled([c.verifyIdToken(tok, { nonce: "n1", now: NOW }), c.verifyIdToken(tok, { nonce: "n1", now: NOW })]);
  for (const r of rs) expect((r as PromiseRejectedResult).reason.code).toBe("jwks-unavailable");
  expect(fetches).toBe(1);
  ok = true;
  expect((await c.verifyIdToken(tok, { nonce: "n1", now: NOW })).sub).toBe("u1");
  expect(fetches).toBe(2);
});
