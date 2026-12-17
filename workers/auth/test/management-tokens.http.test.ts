import { test, expect } from "vitest";
import { handle } from "../src/index";
import { sha256Hex } from "../src/crypto";
import { stack, T0, type Stack } from "./lstack";

const OWNER = "acct_mgmtowner01";
const OTHER = "acct_mgmtother01";
const CLIENT_BODY = { name: "iac-app", client_type: "public", redirect_uris: "https://rp.example/cb", scopes: "openid" };

async function fixture() {
  const s = await stack();
  await s.account(OWNER, { username: "owner" });
  await s.account(OTHER, { username: "other" });
  const sess = await s.session(OWNER);
  return { s, sess };
}

function mgmtPut(s: Stack, token: string | null, body: Record<string, string>) {
  return handle(
    new Request("https://iss/mgmt/v1/clients", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.9",
        "User-Agent": "mgmt-test",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
    s.env as never,
    s.deps as never,
  );
}

async function createToken(s: Stack, sess: { raw: string; csrf: string }, body: Record<string, string> = {}) {
  const r = await s.call("/api/dev/tokens", { sess: sess.raw, body: { csrf: sess.csrf, name: "CI deploy", expires_in_days: "90", scopes: "clients:write", ...body } });
  expect(r.status).toBe(200);
  return (await r.json()) as { token: string; tokenInfo: { id: string; name: string; expiresAt: number; scopes: string[]; legacy: boolean } };
}

test("dev token API: session + CSRF, create once, hash-only storage, active list without secret/hash, headers", async () => {
  const { s, sess } = await fixture();

  const noSess = await s.call("/api/dev/tokens");
  expect([noSess.status, await noSess.json()]).toEqual([401, { error: "no_session" }]);
  const badCsrf = await s.call("/api/dev/tokens", { sess: sess.raw, body: { csrf: "wrong", name: "CI" } });
  expect(badCsrf.status).toBe(403);
  for (const denied of [noSess, badCsrf]) {
    expect(denied.headers.get("Cache-Control")).toContain("no-store");
    expect(denied.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(denied.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(denied.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  }

  const createRes = await s.call("/api/dev/tokens", { sess: sess.raw, body: { csrf: sess.csrf, name: " CI deploy ", expires_in_days: "90", scopes: "clients:write" } });
  expect(createRes.status).toBe(200);
  expect(createRes.headers.get("Cache-Control")).toContain("no-store");
  expect(createRes.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(createRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(createRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  const created = (await createRes.json()) as { token: string; tokenInfo: { id: string; name: string; expiresAt: number; scopes: string[]; legacy: boolean } };
  expect(created.token).toMatch(/^mgmt_/);
  expect(created.tokenInfo).toMatchObject({ name: "CI deploy", expiresAt: T0 + 90 * 86400, scopes: ["clients:write"], legacy: false });
  expect(created.tokenInfo.id).toMatch(/^mt_/);

  const tokenHash = await sha256Hex(created.token);
  const row = (await s.q("SELECT * FROM management_tokens WHERE id = ?", [created.tokenInfo.id]))[0]!;
  expect(row.token_hash).toBe(tokenHash);
  expect(row.label).toBe("CI deploy");
  expect(row.expires_at).toBe(T0 + 90 * 86400);
  expect(row.scopes).toBe('["clients:write"]');
  expect(row.last_used_at).toBeNull();
  expect(row.revoked_at).toBeNull();
  expect(JSON.stringify(row)).not.toContain(created.token);

  const list = await s.call("/api/dev/tokens", { sess: sess.raw });
  expect(list.status).toBe(200);
  expect(list.headers.get("Cache-Control")).toContain("no-store");
  const lb = (await list.json()) as { tokens: Record<string, unknown>[]; scopes: string[]; expiryOptions: number[]; csrf: string };
  expect(lb.scopes).toEqual(["clients:write"]);
  expect(lb.expiryOptions).toEqual([30, 90, 180, 365]);
  expect(lb.csrf).toBe(sess.csrf);
  expect(lb.tokens).toHaveLength(1);
  expect(lb.tokens[0]).toMatchObject({ id: created.tokenInfo.id, name: "CI deploy", legacy: false, expiresAt: T0 + 90 * 86400, scopes: ["clients:write"], lastUsedAt: null });
  const listText = JSON.stringify(lb);
  expect(listText).not.toContain(created.token);
  expect(listText).not.toContain(tokenHash);
  expect(listText).not.toContain("token_hash");
  expect(listText).not.toContain("tokenHash");
});

test("dev token API: label-only compatibility, validation errors, and no secret echo in errors", async () => {
  const { s, sess } = await fixture();
  const r = await s.call("/api/dev/tokens", { sess: sess.raw, body: { csrf: sess.csrf, label: "old caller" } });
  expect(r.status).toBe(200);
  const b = (await r.json()) as { token: string; tokenInfo: { name: string; expiresAt: number; legacy: boolean } };
  expect(b.tokenInfo).toMatchObject({ name: "old caller", expiresAt: T0 + 30 * 86400, legacy: false });

  const badBodies: Record<string, string>[] = [
    { name: "mgmt_" + "a".repeat(43) },
    { name: "x".repeat(40) },
    { name: "valid", expires_in_days: "7" },
    { name: "valid", scopes: "clients:read" },
    { name: "   " },
  ];
  for (const bad of badBodies) {
    const res = await s.call("/api/dev/tokens", { sess: sess.raw, body: { csrf: sess.csrf, ...bad } });
    expect(res.status, JSON.stringify(bad)).toBe(400);
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain("mgmt_");
    expect(body).not.toContain("x".repeat(40));
    expect(["invalid_name", "invalid_expiry", "invalid_scope"]).toContain((JSON.parse(body) as { error: string }).error);
  }
});

test("management API enforces bearer auth, scopes, expiry, owner scoping and throttled last-used metadata", async () => {
  const { s, sess } = await fixture();
  const created = await createToken(s, sess);

  const noTok = await mgmtPut(s, null, { ...CLIENT_BODY, name: "no-token" });
  expect(noTok.status).toBe(401);
  expect(noTok.headers.get("WWW-Authenticate")).toContain("Bearer");
  expect(noTok.headers.get("Cache-Control")).toContain("no-store");

  const ok = await mgmtPut(s, created.token, CLIENT_BODY);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ created: true });
  expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect((await s.q("SELECT owner_account_id FROM oauth_clients WHERE name = 'iac-app'"))[0]!.owner_account_id).toBe(OWNER);
  const hash = await sha256Hex(created.token);
  expect((await s.q("SELECT last_used_at FROM management_tokens WHERE token_hash = ?", [hash]))[0]!.last_used_at).toBe(T0);

  // Unchanged upsert inside the throttle interval performs no last-used write.
  s.advance(100);
  const same = await mgmtPut(s, created.token, CLIENT_BODY);
  expect(same.status).toBe(200);
  expect(await same.json()).toMatchObject({ unchanged: true });
  expect((await s.q("SELECT last_used_at FROM management_tokens WHERE token_hash = ?", [hash]))[0]!.last_used_at).toBe(T0);
  s.advance(200);
  await mgmtPut(s, created.token, CLIENT_BODY);
  expect((await s.q("SELECT last_used_at FROM management_tokens WHERE token_hash = ?", [hash]))[0]!.last_used_at).toBe(T0 + 300);

  // A stored token with no clients:write scope is authenticated but refused (least privilege).
  const noScope = "mgmt_noscope";
  await s.raw.execute({
    sql: "INSERT INTO management_tokens (id, token_hash, owner_account_id, label, scopes, expires_at) VALUES ('mt_noscope', ?, ?, 'read only', '[\"clients:read\"]', ?)",
    args: [await sha256Hex(noScope), OWNER, T0 + 3600],
  });
  const denied = await mgmtPut(s, noScope, { ...CLIENT_BODY, name: "scope-denied" });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ error: "insufficient_scope" });
  expect(denied.headers.get("WWW-Authenticate")).toContain("insufficient_scope");
  expect((await s.q("SELECT 1 FROM oauth_clients WHERE name = 'scope-denied'")).length).toBe(0);

  // Individual revocation: CSRF required, owner-scoped, immediate rejection, idempotent.
  const badRevoke = await s.call("/api/dev/tokens/revoke", { sess: sess.raw, body: { csrf: "wrong", token_id: created.tokenInfo.id } });
  expect(badRevoke.status).toBe(403);
  const rev = await s.call("/api/dev/tokens/revoke", { sess: sess.raw, body: { csrf: sess.csrf, token_id: created.tokenInfo.id } });
  expect(rev.status).toBe(200);
  expect(rev.headers.get("Cache-Control")).toContain("no-store");
  expect(await rev.json()).toEqual({ ok: true });
  expect((await mgmtPut(s, created.token, { ...CLIENT_BODY, name: "after-revoke" })).status).toBe(401);
  expect(await (await s.call("/api/dev/tokens/revoke", { sess: sess.raw, body: { csrf: sess.csrf, token_id: created.tokenInfo.id } })).json()).toEqual({ ok: false });
  const afterRevoke = await (await s.call("/api/dev/tokens", { sess: sess.raw })).json() as { tokens: { id: string }[] };
  expect(afterRevoke.tokens.map((t) => t.id)).not.toContain(created.tokenInfo.id);

  // Another owner cannot revoke this account's token, and the token keeps working for its owner.
  const otherSess = await s.session(OTHER);
  const other = await createToken(s, otherSess, { name: "other token" });
  const cross = await s.call("/api/dev/tokens/revoke", { sess: sess.raw, body: { csrf: sess.csrf, token_id: other.tokenInfo.id } });
  expect(await cross.json()).toEqual({ ok: false });
  expect((await mgmtPut(s, other.token, { ...CLIENT_BODY, name: "other-app" })).status).toBe(200);

  // Revoke-all clears only the caller's active tokens and confirms the rotation.
  const a = await createToken(s, sess, { name: "A" });
  const b = await createToken(s, sess, { name: "B" });
  const badAll = await s.call("/api/dev/tokens/revoke-all", { sess: sess.raw, body: { csrf: "wrong" } });
  expect(badAll.status).toBe(403);
  const all = await s.call("/api/dev/tokens/revoke-all", { sess: sess.raw, body: { csrf: sess.csrf } });
  expect(all.status).toBe(200);
  expect(await all.json()).toEqual({ ok: true, revoked: 3 });
  expect((await s.call("/api/dev/tokens", { sess: sess.raw })).ok).toBe(true);
  expect(((await (await s.call("/api/dev/tokens", { sess: sess.raw })).json()) as { tokens: unknown[] }).tokens).toEqual([]);
  expect((await mgmtPut(s, a.token, { ...CLIENT_BODY, name: "a-after" })).status).toBe(401);
  expect((await mgmtPut(s, b.token, { ...CLIENT_BODY, name: "b-after" })).status).toBe(401);
  expect((await mgmtPut(s, other.token, { ...CLIENT_BODY, name: "other-after" })).status).toBe(200);

  const audit = await s.q("SELECT event, account_id, client_id FROM audit_log WHERE event LIKE 'mgmt_token.%' ORDER BY id");
  expect(audit.map((x) => x.event)).toEqual(["mgmt_token.create", "mgmt_token.revoke", "mgmt_token.create", "mgmt_token.create", "mgmt_token.create", "mgmt_token.revoke_all"]);
  const auditText = JSON.stringify(await s.q("SELECT * FROM audit_log"));
  expect(auditText).not.toContain(created.token);
  expect(auditText).not.toContain(a.token);
  expect(auditText).not.toContain(b.token);
});

test("expired tokens are rejected; legacy non-expiring tokens keep working and are surfaced explicitly", async () => {
  const { s, sess } = await fixture();
  const short = await createToken(s, sess, { name: "short", expires_in_days: "30" });
  s.setClock(T0 + 30 * 86400 + 1);
  const expired = await mgmtPut(s, short.token, { ...CLIENT_BODY, name: "expired-app" });
  expect(expired.status).toBe(401);
  expect((await s.q("SELECT 1 FROM oauth_clients WHERE name = 'expired-app'")).length).toBe(0);

  // Legacy row (expires_at NULL, default clients:write) stays valid beyond any new-token expiry.
  const legacy = "mgmt_legacy_token";
  await s.raw.execute({
    sql: "INSERT INTO management_tokens (id, token_hash, owner_account_id, label, created_at) VALUES ('mt_legacy_http', ?, ?, 'old integration', datetime(?, 'unixepoch'))",
    args: [await sha256Hex(legacy), OWNER, T0 - 86400],
  });
  const legacySess = await s.session(OWNER);
  const listed = (await (await s.call("/api/dev/tokens", { sess: legacySess.raw })).json()) as { tokens: { id: string; legacy: boolean; expiresAt: number | null }[] };
  expect(listed.tokens).toEqual([expect.objectContaining({ id: "mt_legacy_http", legacy: true, expiresAt: null })]);
  expect((await mgmtPut(s, legacy, { ...CLIENT_BODY, name: "legacy-app" })).status).toBe(200);
  const revoke = await s.call("/api/dev/tokens/revoke", { sess: legacySess.raw, body: { csrf: legacySess.csrf, token_id: "mt_legacy_http" } });
  expect(await revoke.json()).toEqual({ ok: true });
  expect((await mgmtPut(s, legacy, { ...CLIENT_BODY, name: "legacy-after" })).status).toBe(401);
});

test("rate limits on token routes and management API return 429 with Retry-After and security headers", async () => {
  const { s, sess } = await fixture();
  const seed = (bucket: string, count: number) =>
    s.raw.execute({ sql: "INSERT OR REPLACE INTO rate_limits (bucket, count, window_start, last_at) VALUES (?, ?, ?, ?)", args: [bucket, count, T0, T0] });

  await seed(`mgmt-token-create:${OWNER}`, 20);
  const create = await s.call("/api/dev/tokens", { sess: sess.raw, body: { csrf: sess.csrf, name: "limited" } });
  expect(create.status).toBe(429);
  expect(create.headers.get("Retry-After")).toBe("3600");
  expect(create.headers.get("Cache-Control")).toContain("no-store");
  expect((await s.q("SELECT count(*) AS n FROM management_tokens"))[0]!.n).toBe(0);

  await seed(`mgmt-token-list:${OWNER}`, 120);
  const list = await s.call("/api/dev/tokens", { sess: sess.raw });
  expect(list.status).toBe(429);
  expect(list.headers.get("Retry-After")).toBe("60");
  expect(list.headers.get("X-Content-Type-Options")).toBe("nosniff");

  await seed(`mgmt-token-revoke:${OWNER}`, 60);
  const revoke = await s.call("/api/dev/tokens/revoke", { sess: sess.raw, body: { csrf: sess.csrf, token_id: "mt_x" } });
  expect(revoke.status).toBe(429);
  expect(revoke.headers.get("Retry-After")).toBe("3600");

  await seed(`mgmt-token-revoke-all:${OWNER}`, 10);
  const all = await s.call("/api/dev/tokens/revoke-all", { sess: sess.raw, body: { csrf: sess.csrf } });
  expect(all.status).toBe(429);
  expect(all.headers.get("Retry-After")).toBe("3600");

  const token = "mgmt_ratelimit_ok";
  await s.raw.execute({
    sql: "INSERT INTO management_tokens (id, token_hash, owner_account_id, label, expires_at) VALUES ('mt_rl', ?, ?, 'rl', ?)",
    args: [await sha256Hex(token), OWNER, T0 + 3600],
  });
  await seed(`mgmt-api:${OWNER}`, 120);
  const api = await mgmtPut(s, token, CLIENT_BODY);
  expect(api.status).toBe(429);
  expect(api.headers.get("Retry-After")).toBe("60");
  expect(api.headers.get("Cache-Control")).toContain("no-store");
  expect((await s.q("SELECT 1 FROM oauth_clients WHERE name = 'iac-app'")).length).toBe(0);
});
