import { afterEach, describe, expect, test } from "vitest";
import { makeWorld, type World, AUTH, MW } from "../src/world";

const ALICE = "acct_alice0000001";
const CAROL = "acct_carol0000003";
let w: World;
afterEach(async () => { await w?.close(); });

// H1: the whole OIDC login through BOTH real handlers (no AuthMock, no stubbed token/JWKS/userinfo).
describe("H1 OIDC login through the real Auth and Meowsenger handlers", () => {
  test("login -> authorize -> code -> callback -> token + JWKS + userinfo -> Meowsenger session", async () => {
    w = await makeWorld();
    await w.account(ALICE, "alice", "alice-password-1");
    const a = await w.authSession(ALICE);
    const r = await w.signIn(a.raw);
    expect(r.authorize.status).toBe(302);
    expect(new URL(r.authorize.headers.get("Location")!).origin).toBe(MW);
    expect(r.res.status).toBe(302);
    expect(r.res.headers.get("Location")).toBe(`${MW}/app`);
    expect(r.cookie).toMatch(/^__Host-mw_session=/);
    // Meowsenger really fetched Auth (token endpoint, JWKS, userinfo) over the bridge and nowhere else.
    expect(new Set(w.w.hosts)).toEqual(new Set(["auth.test"]));
    expect(w.nM("users WHERE id = ?", ALICE)).toBe(1);
    expect(w.nM("sessions WHERE user_id = ?", ALICE)).toBe(1);
    const me = await w.mwCall("/api/session", { cookie: r.cookie! });
    expect(me.status).toBe(200);
    expect(JSON.stringify(await me.json())).toContain(ALICE);
    // The Auth side recorded a real code exchange for the Meowsenger client.
    expect(await w.nA("oauth_codes WHERE client_id = ? AND consumed_at IS NOT NULL", ["mw_meowsenger"])).toBe(1);
  });

  test("an erased sub is refused at the callback: no user row, no session, no cookie (receiver flag off: unconditional)", async () => {
    w = await makeWorld();
    await w.account(CAROL, "carol", "carol-password-1");
    w.sql.prepare("INSERT INTO erased_subjects (sub, erased_at, source) VALUES (?, ?, 'event')").run(CAROL, w.w.now);
    const r = await w.signIn((await w.authSession(CAROL)).raw);
    expect(r.res.status).toBe(400);
    expect(await r.res.json()).toEqual({ error: "account_deleted" });
    expect(r.cookie).toBeNull();
    expect(w.nM("users WHERE id = ?", CAROL)).toBe(0);
    expect(w.nM("sessions WHERE user_id = ?", CAROL)).toBe(0);
  });

  test("a tampered state is refused and no session is created", async () => {
    w = await makeWorld();
    await w.account(ALICE, "alice", "alice-password-1");
    const login = await w.mwCall("/auth/login");
    const txn = /__Host-mw_txn=([^;]+)/.exec(login.headers.get("Set-Cookie")!)![1]!;
    const res = await w.mwCall("/auth/callback?code=x&state=forged", { cookie: `__Host-mw_txn=${txn}`, headers: { Accept: "application/json" } });
    expect(res.status).toBe(400);
    expect(w.nM("sessions")).toBe(0);
    expect(AUTH).toBe("https://auth.test");
  });
});
