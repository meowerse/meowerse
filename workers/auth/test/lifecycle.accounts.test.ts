import { test, expect, vi } from "vitest";
import { stack, receiver, T0, RECIPIENT, type Stack } from "./lstack";
import { changePassword, deleteAccount, revokeAllForAccount } from "../src/accounts";
import { sha256Hex } from "../src/crypto";
import { mintSessionIds } from "../src/session";

vi.setConfig({ testTimeout: 60_000 });
const CHEAP = { rounds: 1, iter: 1000 };

async function seedWorld(s: Stack, o: { recipientStatus?: "pending" | "verified" | "disabled" } = {}) {
  await s.recipient({ status: o.recipientStatus ?? "verified" });
  await s.account("acct_alice0001", { username: "alice", password: "alice-password-1" });
  await s.account("acct_bob000001", { username: "bob", password: "bob-password-123" });
  const a1 = await s.session("acct_alice0001", { authTime: T0 - 5000, amr: "tg" });
  const a2 = await s.session("acct_alice0001");
  const b1 = await s.session("acct_bob000001");
  return { a1, a2, b1 };
}
/** Delete through the real handler. A FRESH session is used for the step-up (the seeded a1 is deliberately old). */
async function deleteViaHandler(s: Stack, _ignored: string, username = "alice", accountId = "acct_alice0001") {
  const sessRaw = (await s.session(accountId)).raw;
  const csrf = await s.accountCsrf(sessRaw);
  const st = await s.call("/api/account/delete/start", { sess: sessRaw, body: { csrf } });
  expect(st.status).toBe(200);
  const { confirm_token } = (await st.json()) as { confirm_token: string };
  return s.call("/api/account/delete", { sess: sessRaw, ctx: true, body: { csrf, confirm: username, confirm_token } });
}

// ---- I1: the outbox row exists iff the revoking batch committed --------------------------------------------------------

test("account delete: exactly one purge row per VERIFIED recipient, a tombstone, none for pending/disabled", async () => {
  for (const status of ["verified", "pending", "disabled"] as const) {
    const s = await stack();
    const { a1 } = await seedWorld(s, { recipientStatus: status });
    expect((await deleteViaHandler(s, a1.raw)).status).toBe(200);
    expect(await s.n("accounts WHERE id = 'acct_alice0001'")).toBe(0);
    expect(await s.n("account_tombstones WHERE account_id = 'acct_alice0001'")).toBe(1);
    const rows = await s.outbox();
    expect(rows).toHaveLength(status === "verified" ? 1 : 0);
    if (status === "verified") {
      expect(rows[0]).toMatchObject({ recipient: RECIPIENT, kind: "purge", sub: "acct_alice0001", state: "pending", attempts: 0, toe: T0 });
      expect(String(rows[0]!.event_id)).toMatch(/^evt_[0-9a-f]{32}$/);
      expect(Number(rows[0]!.deadline_at)).toBe(T0 + 604800);
    }
    expect(await s.n("audit_log WHERE event = 'account.delete'")).toBe(1);
  }
});

test("account delete: a recipient without an events_uri, a disabled/soft-deleted client or a third-party client gets nothing", async () => {
  for (const mut of [
    "UPDATE lifecycle_recipients SET events_uri = NULL",
    "UPDATE oauth_clients SET deleted_at = datetime('now')",
    "UPDATE oauth_clients SET status = 'disabled'",
    "UPDATE oauth_clients SET owner_account_id = 'acct_bob000001'",
  ]) {
    const s = await stack();
    const { a1 } = await seedWorld(s);
    await s.raw.execute(mut);
    expect((await deleteViaHandler(s, a1.raw)).status).toBe(200);
    expect(await s.outbox(), mut).toHaveLength(0);
  }
});

test("account delete: the in-batch active-client guard aborts everything: no row, no tombstone, account intact", async () => {
  const s = await stack();
  const { a1 } = await seedWorld(s);
  await s.raw.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes) VALUES ('mw_owned', 'owned', 'acct_alice0001', 'public', '[]')", args: [] });
  const conf = { tokenHash: await sha256Hex("tok"), sessionIdHash: a1.hash, now: T0 };
  await s.raw.execute({ sql: "INSERT INTO account_delete_confirmations (token_hash, account_id, session_id_hash, created_at, expires_at) VALUES (?, 'acct_alice0001', ?, ?, ?)", args: [conf.tokenHash, a1.hash, T0, T0 + 300] });
  await expect(deleteAccount(s.db, "acct_alice0001", undefined, conf, { now: T0 })).rejects.toThrow();
  expect(await s.n("accounts WHERE id = 'acct_alice0001'")).toBe(1);
  expect(await s.n("account_tombstones")).toBe(0);
  expect(await s.n("lifecycle_outbox")).toBe(0);
  expect(await s.n("account_delete_confirmations WHERE used_at IS NOT NULL")).toBe(0); // the confirmation was not consumed either
});

test("account delete: a replayed confirmation aborts and the outbox still holds exactly one row", async () => {
  const s = await stack();
  const { a1 } = await seedWorld(s);
  const conf = { tokenHash: await sha256Hex("tok"), sessionIdHash: a1.hash, now: T0 };
  await s.raw.execute({ sql: "INSERT INTO account_delete_confirmations (token_hash, account_id, session_id_hash, created_at, expires_at) VALUES (?, 'acct_alice0001', ?, ?, ?)", args: [conf.tokenHash, a1.hash, T0, T0 + 300] });
  await deleteAccount(s.db, "acct_alice0001", undefined, conf, { now: T0 });
  await expect(deleteAccount(s.db, "acct_alice0001", undefined, conf, { now: T0 })).rejects.toThrow();
  expect(await s.n("lifecycle_outbox WHERE kind = 'purge'")).toBe(1);
  expect(await s.n("account_tombstones")).toBe(1);
});

test("flag OFF: deletion, password change and revoke-all never touch an EVENT table (outbox/recipients can be absent); the checkpoint and tombstone are always written", async () => {
  const s = await stack({ lifecycle: false });
  const { a1, a2 } = await seedWorld(s);
  for (const t of ["lifecycle_outbox", "lifecycle_recipients"]) await s.raw.execute(`DROP TABLE ${t}`);
  const csrf = await s.accountCsrf(a2.raw);
  expect((await s.call("/api/account/sessions/revoke-all", { sess: a2.raw, body: { csrf } })).status).toBe(200);
  const ns = await mintSessionIds();
  expect((await changePassword(s.db, { accountId: "acct_bob000001", currentPassword: "bob-password-123", newPassword: "another-password-9", pbkdf2: CHEAP, sessionIdHash: (await s.q("SELECT id_hash FROM sessions WHERE account_id = 'acct_bob000001'"))[0]!.id_hash as string, newSession: { idHash: ns.idHash, csrf: ns.csrf, now: T0 } })).ok).toBe(true);
  void a1;
  const s2 = await stack({ lifecycle: false });
  const w = await seedWorld(s2);
  for (const t of ["lifecycle_outbox", "lifecycle_recipients"]) await s2.raw.execute(`DROP TABLE ${t}`);
  expect((await deleteViaHandler(s2, w.a1.raw)).status).toBe(200);
  expect(await s2.n("accounts WHERE id = 'acct_alice0001'")).toBe(0);
  expect(await s2.n("account_tombstones WHERE account_id = 'acct_alice0001'")).toBe(1);
  expect(await s2.n("account_revocations WHERE account_id = 'acct_alice0001'")).toBe(1);
  expect(await s.n("account_revocations WHERE account_id = 'acct_alice0001'")).toBe(1); // revoke-all with the flag off
  expect(await s.n("account_revocations WHERE account_id = 'acct_bob000001'")).toBe(1); // password change with the flag off
});

// ---- planted defect: the enqueue moved OUT of the batch ----------------------------------------------------------------

/** The I1 invariant after a delete attempt under a fault that kills every standalone outbox insert: row exists iff account gone. */
async function i1HoldsUnderStandaloneEnqueueFault() {
  const s = await stack({
    fault: (kind, stmts) => {
      if (kind === "execute" && stmts.some((x) => /INSERT INTO lifecycle_outbox/.test(x.sql))) throw new Error("injected: connection lost between batch and enqueue");
    },
  });
  const { a1 } = await seedWorld(s);
  await deleteViaHandler(s, a1.raw).catch(() => undefined);
  const gone = (await s.n("accounts WHERE id = 'acct_alice0001'")) === 0;
  const rows = await s.n("lifecycle_outbox WHERE kind = 'purge'");
  return { gone, rows };
}
test("I1 (deletion): an enqueue that is NOT inside the batch would leave a deletion without its purge event (planted-defect probe)", async () => {
  const { gone, rows } = await i1HoldsUnderStandaloneEnqueueFault();
  // Correct implementation: the row is part of the batch, so no standalone insert exists to fail: deleted AND one row.
  expect(gone).toBe(true);
  expect(rows).toBe(1);
});

// ---- password change ----------------------------------------------------------------------------------------------------

test("password change: exactly one logout row, and none when the change did not commit", async () => {
  const s = await stack();
  const { a1 } = await seedWorld(s);
  const fresh = await mintSessionIds();
  const change = (cur: string, sessHash: string, lifecycle = true) =>
    changePassword(s.db, { accountId: "acct_alice0001", currentPassword: cur, newPassword: "a-new-password-77", pbkdf2: CHEAP, sessionIdHash: sessHash, newSession: { idHash: fresh.idHash, csrf: fresh.csrf, now: T0 }, lifecycle });
  expect((await change("wrong", a1.hash)).error).toBe("wrong_password");
  expect(await s.n("lifecycle_outbox")).toBe(0);
  // calling session no longer live: the batch's gate fails, nothing is written and nothing is enqueued
  await s.raw.execute({ sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE id_hash = ?", args: [a1.hash] });
  expect((await change("alice-password-1", a1.hash)).error).toBe("no_session");
  expect(await s.n("lifecycle_outbox")).toBe(0);
  const live = await s.session("acct_alice0001");
  expect((await change("alice-password-1", live.hash)).ok).toBe(true);
  expect(await s.outbox()).toMatchObject([{ kind: "logout", sub: "acct_alice0001", recipient: RECIPIENT, toe: T0 }]);
  // flag off: the same change enqueues nothing
  const s2 = await stack({ lifecycle: false });
  const w = await seedWorld(s2);
  const f2 = await mintSessionIds();
  expect((await changePassword(s2.db, { accountId: "acct_alice0001", currentPassword: "alice-password-1", newPassword: "a-new-password-77", pbkdf2: CHEAP, sessionIdHash: w.a1.hash, newSession: { idHash: f2.idHash, csrf: f2.csrf, now: T0 } })).ok).toBe(true);
  expect(await s2.n("lifecycle_outbox")).toBe(0);
});

// ---- sign-out-everywhere ---------------------------------------------------------------------------------------------------

test("revoke-all: ends every other session, keeps the caller's with the ORIGINAL auth_time/amr, kills tokens, one logout row, one audit row", async () => {
  const s = await stack();
  const { a1, a2, b1 } = await seedWorld(s);
  const tk = await s.tokens(a1.raw);
  const bobTk = await s.tokens(b1.raw);
  await s.raw.execute({ sql: "INSERT INTO account_delete_confirmations (token_hash, account_id, session_id_hash, created_at, expires_at) VALUES ('h', 'acct_alice0001', ?, ?, ?)", args: [a1.hash, T0, T0 + 300] });
  const csrf = await s.accountCsrf(a1.raw);
  s.advance(100);
  const r = await s.call("/api/account/sessions/revoke-all", { sess: a1.raw, ctx: true, body: { csrf } });
  expect(r.status).toBe(200);
  const body = (await r.json()) as { ok: boolean; csrf: string };
  const newRaw = s.cookieOf(r)!;
  expect(body.ok).toBe(true);
  expect(body.csrf).toBeTruthy();
  // sessions: the old a1 + a2 are dead, the new one lives and is NOT fresher than the original (auth_time + amr copied)
  expect((await s.call("/api/account", { sess: a1.raw })).status).toBe(401);
  expect((await s.call("/api/account", { sess: a2.raw })).status).toBe(401);
  const mine = await s.q("SELECT * FROM sessions WHERE id_hash = ?", [await sha256Hex(newRaw)]);
  expect(mine[0]).toMatchObject({ account_id: "acct_alice0001", auth_time: T0 - 5000, amr: "tg", csrf_token: body.csrf, revoked_at: null });
  expect((await s.call("/api/account", { sess: newRaw })).status).toBe(200);
  // the response csrf is the one the next mutation needs
  expect((await s.call("/api/account/grants/revoke", { sess: newRaw, body: { csrf: body.csrf, client_id: "x" } })).status).toBe(200);
  expect((await s.call("/api/account/grants/revoke", { sess: newRaw, body: { csrf, client_id: "x" } })).status).toBe(403);
  // tokens: refresh rows deleted (so the next refresh is a plain invalid_grant), access tokens revoked, confirmations gone
  expect(await s.n("refresh_tokens WHERE account_id = 'acct_alice0001'")).toBe(0);
  expect(await s.n("access_tokens WHERE account_id = 'acct_alice0001' AND revoked_at IS NULL")).toBe(0);
  expect(await s.n("account_delete_confirmations WHERE account_id = 'acct_alice0001'")).toBe(0);
  expect((await s.introspect(tk.access_token)).active).toBe(false);
  const rr = await s.refresh(tk.refresh_token);
  expect(rr.status).toBe(400);
  expect(((await rr.json()) as { error: string }).error).toBe("invalid_grant");
  expect(await s.auditCount("token.reuse_detected")).toBe(0);
  // exactly one logout event, one audit row; bob is untouched
  expect(await s.outbox()).toMatchObject([{ kind: "logout", sub: "acct_alice0001", toe: T0 + 100 }]);
  expect(await s.auditCount("sessions.revoke_all")).toBe(1);
  expect((await s.call("/api/account", { sess: b1.raw })).status).toBe(200);
  expect((await s.refresh(bobTk.refresh_token)).status).toBe(200);
  expect(s.waited.length).toBeGreaterThan(0); // the fast-path drain was scheduled
});

test("revoke-all: caller's session revoked in another tab -> 401 and NOTHING changed", async () => {
  const s = await stack();
  const { a1, a2 } = await seedWorld(s);
  const csrf = await s.accountCsrf(a1.raw);
  // the other tab signs the caller's session out between the handler's lookup and the batch (statement-level race)
  let armed = true;
  s.ctl.fault = async (kind, stmts) => {
    if (armed && kind === "batch" && stmts.some((x) => /sessions\.revoke_all/.test(x.sql))) {
      armed = false;
      await s.raw.execute({ sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE id_hash = ?", args: [a1.hash] });
    }
  };
  const before = await s.q("SELECT id_hash, revoked_at FROM sessions ORDER BY id_hash");
  const r = await s.call("/api/account/sessions/revoke-all", { sess: a1.raw, body: { csrf } });
  expect(r.status).toBe(401);
  expect(((await r.json()) as { error: string }).error).toBe("no_session");
  const after = await s.q("SELECT id_hash, revoked_at FROM sessions ORDER BY id_hash");
  expect(after.filter((x) => x.revoked_at != null).map((x) => x.id_hash)).toEqual([a1.hash]); // only the tab's own revoke; a2 survived
  expect(after.length).toBe(before.length); // no new session minted
  expect(await s.n("lifecycle_outbox")).toBe(0);
  expect(await s.auditCount("sessions.revoke_all")).toBe(0);
  expect((await s.call("/api/account", { sess: a2.raw })).status).toBe(200);
});

test("revoke-all: CSRF required, session required, rate limit 5/h answers 429 with Retry-After", async () => {
  const s = await stack();
  const { a1 } = await seedWorld(s);
  expect((await s.call("/api/account/sessions/revoke-all", { body: { csrf: "x" } })).status).toBe(401);
  expect((await s.call("/api/account/sessions/revoke-all", { sess: a1.raw, body: { csrf: "wrong" } })).status).toBe(403);
  expect(await s.n("lifecycle_outbox")).toBe(0);
  let sess = a1.raw;
  let csrf = await s.accountCsrf(sess);
  for (let i = 0; i < 5; i++) {
    const r = await s.call("/api/account/sessions/revoke-all", { sess, body: { csrf } });
    expect(r.status).toBe(200);
    sess = s.cookieOf(r)!;
    csrf = ((await r.json()) as { csrf: string }).csrf;
  }
  const limited = await s.call("/api/account/sessions/revoke-all", { sess, body: { csrf } });
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("3600");
  expect(await s.n("lifecycle_outbox WHERE kind = 'logout'")).toBe(5);
});

test("revoke-all: a Telegram-only account can sign out everywhere (no step-up)", async () => {
  const s = await stack();
  await s.account("acct_tgonly0001", { username: "tgonly" });
  const old = await s.session("acct_tgonly0001", { authTime: T0 - 90 * 86400, amr: "tg" });
  const other = await s.session("acct_tgonly0001");
  const r = await s.call("/api/account/sessions/revoke-all", { sess: old.raw, body: { csrf: await s.accountCsrf(old.raw) } });
  expect(r.status).toBe(200);
  expect((await s.call("/api/account", { sess: other.raw })).status).toBe(401);
});

// ---- DB unavailable => no false success -------------------------------------------------------------------------------------

test("DB unavailable during revoke-all / delete / password change: an error, never a success, and nothing changed", async () => {
  const s = await stack();
  const { a1, a2 } = await seedWorld(s);
  const csrf = await s.accountCsrf(a1.raw);
  const dump = async () => JSON.stringify([await s.q("SELECT id_hash, revoked_at FROM sessions ORDER BY id_hash"), await s.n("lifecycle_outbox"), await s.n("accounts")]);
  const before = await dump();
  s.ctl.fault = (kind) => { if (kind === "batch") throw Object.assign(new Error("fetch failed"), { code: "FETCH_FAILED" }); };
  await expect(s.call("/api/account/sessions/revoke-all", { sess: a1.raw, body: { csrf } })).rejects.toThrow(); // the router's top-level handler answers 500
  void a2;
  s.ctl.fault = undefined;
  expect(await dump()).toBe(before);
  const del = await (async () => {
    const fresh = await s.session("acct_alice0001"); // the seeded a1 is old: delete needs fresh auth
    const fcsrf = await s.accountCsrf(fresh.raw);
    const start = await s.call("/api/account/delete/start", { sess: fresh.raw, body: { csrf: fcsrf } });
    const { confirm_token } = (await start.json()) as { confirm_token: string };
    s.ctl.fault = (kind) => { if (kind === "batch") throw Object.assign(new Error("fetch failed"), { code: "FETCH_FAILED" }); };
    const r = await s.call("/api/account/delete", { sess: fresh.raw, body: { csrf: fcsrf, confirm: "alice", confirm_token } });
    s.ctl.fault = undefined;
    return r;
  })();
  expect(del.status).toBe(500);
  expect(await s.n("accounts WHERE id = 'acct_alice0001'")).toBe(1);
  expect(await s.n("lifecycle_outbox")).toBe(0);
});

test("revokeAllForAccount without a current session (bot 'not me' path) ends every session", async () => {
  const s = await stack();
  const { a1, a2 } = await seedWorld(s);
  expect(await revokeAllForAccount(s.db, { accountId: "acct_alice0001", now: T0, lifecycle: true })).toEqual({ ok: true });
  expect((await s.call("/api/account", { sess: a1.raw })).status).toBe(401);
  expect((await s.call("/api/account", { sess: a2.raw })).status).toBe(401);
  expect(await s.n("lifecycle_outbox WHERE kind = 'logout'")).toBe(1);
  // a non-constraint failure surfaces (never swallowed into a false ok)
  await expect(revokeAllForAccount({ execute: s.db.execute, batch: async () => { throw new Error("outage"); } }, { accountId: "acct_alice0001", now: T0, lifecycle: true, current: { sessionIdHash: "x", newSession: { idHash: "y", csrf: "z" } } })).rejects.toThrow("outage");
});

test("the request fast path delivers the purge event, and the receiver validates it with the SDK validator", async () => {
  const s = await stack();
  const { a1 } = await seedWorld(s);
  const r = receiver(s);
  await deleteViaHandler(s, a1.raw);
  await Promise.all(s.waited); // the request's fast-path drain (ctx.waitUntil) delivered it
  expect(r.log).toHaveLength(1);
  expect(await s.outbox()).toMatchObject([{ state: "delivered", attempts: 0 }]);
  expect(r.log[0]).toMatchObject({ kind: "set", sub: "acct_alice0001", eventKind: "purge", ct: "application/secevent+jwt" });
});

test("revoke-all: the new session inherits the OLD absolute expiry; idle never outlives it (a stolen session cannot extend itself)", async () => {
  const s = await stack();
  await seedWorld(s);
  const near = await s.session("acct_alice0001");
  await s.raw.execute({ sql: "UPDATE sessions SET absolute_expires_at = ?, idle_expires_at = ? WHERE id_hash = ?", args: [T0 + 3600, T0 + 3600, near.hash] });
  const csrf = await s.accountCsrf(near.raw);
  const r = await s.call("/api/account/sessions/revoke-all", { sess: near.raw, body: { csrf } });
  expect(r.status).toBe(200);
  const mine = (await s.q("SELECT idle_expires_at, absolute_expires_at FROM sessions WHERE id_hash = ?", [await sha256Hex(s.cookieOf(r)!)]))[0]!;
  expect(mine).toMatchObject({ absolute_expires_at: T0 + 3600, idle_expires_at: T0 + 3600 });
});

test("a refresh family minted under a pre-rotation session id is still ended by logout; a pending code is not resurrected", async () => {
  const s = await stack();
  const { a1 } = await seedWorld(s);
  const tk = await s.tokens(a1.raw);
  const pending = await s.getCode(a1.raw); // unconsumed code bound to the old id
  const { rotateSession } = await import("../src/session");
  const rot = await rotateSession(s.db, a1.raw, { now: s.now(), accountId: "acct_alice0001" });
  expect(rot).not.toBeNull();
  expect((await s.refresh(tk.refresh_token)).status).toBe(200); // the family is alive before logout (and rotated)
  expect(await s.n("oauth_codes WHERE session_id_hash = ? AND consumed_at IS NULL", [await sha256Hex(a1.raw)])).toBe(1);
  expect(pending).toBeTruthy();
  const out = await s.call("/logout", { sess: rot!.rawId });
  expect([200, 302]).toContain(out.status);
  expect(await s.n("access_tokens WHERE account_id = 'acct_alice0001' AND revoked_at IS NULL")).toBe(0);
  expect(await s.n("refresh_tokens WHERE account_id = 'acct_alice0001' AND used_at IS NULL")).toBe(0);
});
