import { test, expect, vi } from "vitest";
import { stack, type Stack } from "./lstack";

vi.setConfig({ testTimeout: 30_000 });

async function world() {
  const s = await stack();
  await s.recipient();
  await s.account("acct_alice0001", { username: "alice" });
  const sessA = await s.session("acct_alice0001");
  const sessB = await s.session("acct_alice0001");
  const tokA = await s.tokens(sessA.raw);
  const tokB = await s.tokens(sessB.raw);
  return { s, sessA, sessB, tokA, tokB };
}
const err = async (r: Response) => ((await r.json()) as { error?: string }).error;
const active = (s: Stack) => s.n("refresh_tokens WHERE revoked_at IS NULL AND used_at IS NULL");

// ---- single-device logout ---------------------------------------------------------------------------------------------------

test("single-device logout: ends THAT session and its token families only", async () => {
  const { s, sessA, sessB, tokA, tokB } = await world();
  expect((await s.call("/api/account", { sess: sessA.raw })).status).toBe(200);
  const lo = await s.call("/logout", { sess: sessA.raw });
  expect(lo.status).toBe(302);
  expect((await s.call("/api/account", { sess: sessA.raw })).status).toBe(401);
  // A's families: refresh is a plain invalid_grant (no reuse alert), access token inactive
  const r = await s.refresh(tokA.refresh_token);
  expect(r.status).toBe(400);
  expect(await err(r)).toBe("invalid_grant");
  expect(await s.auditCount("token.reuse_detected")).toBe(0);
  expect((await s.introspect(tokA.access_token)).active).toBe(false);
  expect(await s.n("refresh_tokens WHERE revoked_at IS NOT NULL")).toBe(1);
  // B is untouched
  expect((await s.call("/api/account", { sess: sessB.raw })).status).toBe(200);
  expect((await s.introspect(tokB.access_token)).active).toBe(true);
  expect((await s.refresh(tokB.refresh_token)).status).toBe(200);
  // plain /logout does not enqueue a lifecycle event (spec §10.10)
  expect(await s.n("lifecycle_outbox")).toBe(0);
});

test("logout after the family rotated: the successor refresh token dies too", async () => {
  const { s, sessA, tokA } = await world();
  const rr = await s.refresh(tokA.refresh_token);
  expect(rr.status).toBe(200);
  const next = (await rr.json()) as { refresh_token: string; access_token: string; id_token: string };
  await s.call("/logout", { sess: sessA.raw });
  expect(await err(await s.refresh(next.refresh_token))).toBe("invalid_grant");
  expect((await s.introspect(next.access_token)).active).toBe(false);
  // the rotated-away predecessor is also just dead: a late client retry is not token theft
  expect(await err(await s.refresh(tokA.refresh_token))).toBe("invalid_grant");
  expect(await s.auditCount("token.reuse_detected")).toBe(0);
});

// ---- refresh vs logout race ----------------------------------------------------------------------------------------------------

test("refresh racing a logout cannot mint a usable replacement (logout commits between the read and the issuing batch)", async () => {
  const { s, sessA, tokA } = await world();
  let armed = true;
  s.ctl.fault = async (kind, stmts) => {
    if (armed && kind === "batch" && stmts.some((x) => /INSERT INTO access_tokens/.test(x.sql))) {
      armed = false;
      s.ctl.fault = undefined; // the logout below must not recurse into this hook
      expect((await s.call("/logout", { sess: sessA.raw })).status).toBe(302);
    }
  };
  const r = await s.refresh(tokA.refresh_token);
  expect(r.status).toBe(400);
  expect(await err(r)).toBe("invalid_grant");
  expect(await s.n("access_tokens WHERE revoked_at IS NULL AND family_id IN (SELECT jti_family FROM oauth_codes WHERE session_id_hash = ?)", [sessA.hash])).toBe(0);
  expect(await s.n("refresh_tokens WHERE account_id = 'acct_alice0001' AND family_id IN (SELECT jti_family FROM oauth_codes WHERE session_id_hash = ?) AND revoked_at IS NULL", [sessA.hash])).toBe(0);
  expect(await s.auditCount("token.reuse_detected")).toBe(0); // a dead grant is not theft
});

test("refresh racing a revoke-all cannot mint a usable replacement either", async () => {
  const { s, sessA, sessB, tokA } = await world();
  const csrf = await s.accountCsrf(sessB.raw);
  let armed = true;
  s.ctl.fault = async (kind, stmts) => {
    if (armed && kind === "batch" && stmts.some((x) => /INSERT INTO access_tokens/.test(x.sql))) {
      armed = false;
      s.ctl.fault = undefined;
      expect((await s.call("/api/account/sessions/revoke-all", { sess: sessB.raw, body: { csrf } })).status).toBe(200);
    }
  };
  const r = await s.refresh(tokA.refresh_token);
  expect(r.status).toBe(400);
  expect(await err(r)).toBe("invalid_grant");
  expect(await s.n("refresh_tokens WHERE account_id = 'acct_alice0001'")).toBe(0);
  expect(await s.n("access_tokens WHERE account_id = 'acct_alice0001' AND revoked_at IS NULL")).toBe(0);
  expect(await s.auditCount("token.reuse_detected")).toBe(0);
});

test("a refresh that COMMITS before the logout is revoked by it (same family)", async () => {
  const { s, sessA, tokA } = await world();
  const rr = await s.refresh(tokA.refresh_token);
  expect(rr.status).toBe(200);
  const fresh = (await rr.json()) as { refresh_token: string; access_token: string };
  await s.call("/logout", { sess: sessA.raw });
  expect((await s.introspect(fresh.access_token)).active).toBe(false);
  expect(await err(await s.refresh(fresh.refresh_token))).toBe("invalid_grant");
});

// ---- deliberate revocation never alerts; genuine reuse still does --------------------------------------------------------------

test("RFC 7009 revoke of a refresh token: later use is a plain invalid_grant with NO reuse alert", async () => {
  const { s, tokA, tokB } = await world();
  expect((await s.revoke(tokA.refresh_token, "refresh_token")).status).toBe(200);
  expect(await err(await s.refresh(tokA.refresh_token))).toBe("invalid_grant");
  expect(await s.auditCount("token.reuse_detected")).toBe(0);
  expect(await s.auditCount("token.revoke")).toBe(1);
  expect((await s.introspect(tokA.access_token)).active).toBe(false); // the family's access token is revoked with it
  expect((await s.refresh(tokB.refresh_token)).status).toBe(200); // another family is untouched
});

test("genuine reuse (a rotated-away token replayed) still raises the alert and kills the family", async () => {
  const { s, tokA } = await world();
  const rr = await s.refresh(tokA.refresh_token);
  const next = (await rr.json()) as { refresh_token: string };
  const replay = await s.refresh(tokA.refresh_token);
  expect(await err(replay)).toBe("invalid_grant");
  expect(await s.auditCount("token.reuse_detected")).toBe(1);
  expect(await err(await s.refresh(next.refresh_token))).toBe("invalid_grant"); // family dead
});

test("revoking a family that was already rotated: the stale token presented afterwards is not 'reuse'", async () => {
  const { s, tokA } = await world();
  const next = (await (await s.refresh(tokA.refresh_token)).json()) as { refresh_token: string };
  expect((await s.revoke(next.refresh_token)).status).toBe(200); // rt_ prefix, no hint
  expect(await err(await s.refresh(tokA.refresh_token))).toBe("invalid_grant");
  expect(await s.auditCount("token.reuse_detected")).toBe(0);
});

// ---- DB unavailable => 503, durable retry, never a false 200 ------------------------------------------------------------------------

test("revoke of a refresh token while the DB is down: 503 + Retry-After, then the background retry persists the revocation", async () => {
  const { s, tokA } = await world();
  let failing = 3; // the three in-request attempts
  s.ctl.fault = (kind) => { if (kind === "batch" && failing > 0) { failing--; throw Object.assign(new Error("fetch failed"), { code: "FETCH_FAILED" }); } };
  vi.spyOn(console, "error").mockImplementation(() => {});
  const r = await s.call("/token/revoke", { basic: ["mw_recv", "mws_recv_secret"], ctx: true, body: { token: tokA.refresh_token, token_type_hint: "refresh_token" } });
  expect(r.status).toBe(503);
  expect(r.headers.get("Retry-After")).toBe("5");
  expect(await err(r)).toBe("temporarily_unavailable");
  expect(await s.n("refresh_tokens WHERE revoked_at IS NOT NULL")).toBe(0); // nothing persisted yet
  expect(s.waited.length).toBe(1); // background retry scheduled
  await Promise.all(s.waited); // the outage is over: first background attempt (after 1 s) succeeds
  expect(await s.n("refresh_tokens WHERE revoked_at IS NOT NULL")).toBe(1);
  expect(await err(await s.refresh(tokA.refresh_token))).toBe("invalid_grant");
  expect(await s.auditCount("token.reuse_detected")).toBe(0);
});

test("revoke of an access token while the DB is down: 503, background retry; introspect also answers 503, never 'inactive'", async () => {
  const { s, tokA } = await world();
  let failing = 1;
  s.ctl.fault = (kind) => { if (kind === "execute" && failing > 0) { failing--; throw Object.assign(new Error("fetch failed"), { code: "FETCH_FAILED" }); } };
  vi.spyOn(console, "error").mockImplementation(() => {});
  // the first execute of the request is the confidential-client auth read, which fails with a plain 500 (never a success)
  await expect(s.call("/token/revoke", { basic: ["mw_recv", "mws_recv_secret"], ctx: true, body: { token: tokA.access_token } })).rejects.toThrow();
  s.ctl.fault = (kind, stmts) => { if (kind === "execute" && stmts.some((x) => /UPDATE access_tokens SET revoked_at/.test(x.sql))) throw new Error("outage"); };
  const r = await s.call("/token/revoke", { basic: ["mw_recv", "mws_recv_secret"], ctx: true, body: { token: tokA.access_token } });
  expect(r.status).toBe(503);
  expect(s.waited.length).toBe(1);
  s.ctl.fault = (kind, stmts) => { if (kind === "execute" && stmts.some((x) => /FROM access_tokens WHERE jti/.test(x.sql))) throw new Error("outage"); };
  const i = await s.call("/token/introspect", { basic: ["mw_recv", "mws_recv_secret"], body: { token: tokA.access_token } });
  expect(i.status).toBe(503);
  s.ctl.fault = undefined;
  await Promise.all(s.waited);
  expect((await s.introspect(tokA.access_token)).active).toBe(false);
});

test("revoke with an unknown / foreign / malformed token stays 200 {} (RFC 7009), and a raw jti is not accepted", async () => {
  const { s, tokA } = await world();
  for (const token of ["rt_nope", "garbage", "a.b.c", "at_xxxx"]) {
    const r = await s.call("/token/revoke", { basic: ["mw_recv", "mws_recv_secret"], body: { token } });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("{}");
  }
  expect((await s.introspect(tokA.access_token)).active).toBe(true);
});
