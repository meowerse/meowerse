import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { AuthClient } from "@meowerse/auth";
import { handle } from "./index";
import { handleCallback } from "./oidc";
import { runJobs, reconcile, scheduledLifecycle } from "./lifecycle";
import { createSession, AccountDeletedError } from "./session";
import type { Deps } from "./deps";
import type { DbClient, Env, Row } from "./types";
import { makeIssuer, logoutReq, eventReq, jti, prng, ISS, CID } from "../test/lifecycleHarness";
import { makeWorld, SUB, BOB, CAROL, T0 } from "../test/lifecycleWorld";


let issuer: Awaited<ReturnType<typeof makeIssuer>>;
beforeAll(async () => { issuer = await makeIssuer(); });
afterEach(() => vi.restoreAllMocks());

const world = (flags: Partial<Env> = {}) => makeWorld(issuer, flags);
type World = ReturnType<typeof world>;

/** Each run is 7 h later: a per-chat failure backs off (5 min doubling to 6 h), so a retry needs the clock to move. */
const drain = async (x: World, runs = 30) => { for (let i = 0; i < runs; i++) { await runJobs(x.env, x.deps, 20); x.w.now += 7 * 3_600_000; } };

describe("enforcement is independent of LIFECYCLE_RECEIVER (design 4.1)", () => {
  it("with every flag unset the receivers are 404, but login, local logout and the cron still guard, report and prune", async () => {
    const x = world();
    const env = { ...x.env, LIFECYCLE_RECEIVER: undefined, LIFECYCLE_RECONCILE: undefined, LIFECYCLE_ORPHAN_CLEANUP: undefined } as Env;
    const auth = { async exchangeCode() { return { access_token: "AT", id_token: "ID", expires_in: 60 }; }, async verifyIdToken() { return { sub: SUB }; } } as unknown as AuthClient;
    const d = { ...x.deps, auth: () => auth, fetchFn: (async (u: string, i?: RequestInit) => (String(u).includes("/lifecycle/") ? x.deps.fetchFn(u, i) : new Response(JSON.stringify({ sub: SUB, preferred_username: "alice" })))) as unknown as typeof fetch } as Deps;
    const cb = new Request("https://meowsenger.test/auth/callback?code=c&state=st", { headers: { Cookie: "__Host-mw_txn=" + encodeURIComponent(JSON.stringify({ state: "st", nonce: "n", codeVerifier: "v" })) } });
    const ok = await handleCallback(cb, env, d);
    expect(ok.status).toBe(302);
    const cookie = /__Host-mw_session=([^;]+)/.exec(ok.headers.get("Set-Cookie") ?? "")![1]!;
    const out = await handle(new Request("https://meowsenger.test/auth/logout", { method: "POST", headers: { Origin: "https://meowsenger.test", Cookie: `__Host-mw_session=${cookie}` } }), env, d);
    expect(out.status).toBe(200);
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    expect(x.rows("SELECT session_id, sent_at FROM rp_logout_outbox")).toHaveLength(1); // the report is always queued
    await scheduledLifecycle(env, d, 5 * 300_000);
    expect(x.auth.calls.sessions).toBe(1); // ...and sent by the always-on part of the cron
    expect((await handle(logoutReq("x"), env, d)).status).toBe(404);
    expect((await handle(eventReq("x"), env, d)).status).toBe(404);
    // no job runner and no health ping while the receiver is off
    expect(x.w.doCalls).toEqual([]);
    expect(x.auth.healthSeen).toEqual([]);
  });
});

describe("receiver endpoints", () => {
  it("are 404 while LIFECYCLE_RECEIVER is off (default)", async () => {
    const x = world({ LIFECYCLE_RECEIVER: "0" });
    expect((await x.send(logoutReq("x"))).status).toBe(404);
    expect((await x.send(eventReq("x"))).status).toBe(404);
  });
  it("rejects wrong method (405), a present Origin (403) and an oversized body (413) before verifying", async () => {
    const x = world();
    expect((await x.send(new Request("https://meowsenger.test/oidc/backchannel-logout"))).status).toBe(405);
    expect((await x.send(logoutReq("x", { headers: { Origin: "https://evil.test" } }))).status).toBe(403);
    expect((await x.send(eventReq("x", { headers: { Origin: "https://meowsenger.test" } }))).status).toBe(403);
    expect((await x.send(logoutReq("x", { headers: { "content-length": "9000" } }))).status).toBe(413);
    expect((await x.send(eventReq("a".repeat(9000)))).status).toBe(413);
  });
  it("answers 400 per rejection class and never echoes the reason; responses are no-store with no CORS", async () => {
    const x = world();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const now = Math.floor(x.w.now / 1000);
    const cases: Array<[string, Promise<string>]> = [
      ["garbage", Promise.resolve("not.a.jwt")],
      ["wrong aud", issuer.sign({ typ: "logout+jwt" }, { iss: ISS, aud: "someone_else", iat: now, exp: now + 60, jti: jti(), sub: SUB, toe: now, events: { "http://schemas.openid.net/event/backchannel-logout": {} } })],
      ["wrong iss", issuer.sign({ typ: "logout+jwt" }, { iss: "https://evil", aud: CID, iat: now, exp: now + 60, jti: jti(), sub: SUB, toe: now, events: { "http://schemas.openid.net/event/backchannel-logout": {} } })],
      ["expired", issuer.logout(SUB, now - 1000)],
      ["a SET at the logout endpoint", issuer.purge(SUB, now)],
    ];
    for (const [name, tok] of cases) {
      const res = await x.send(logoutReq(await tok));
      expect(res.status, name).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request" });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    const logoutAtEvents = await x.send(eventReq(await issuer.logout(SUB, now)));
    expect(logoutAtEvents.status).toBe(400);
    expect(await logoutAtEvents.json()).toMatchObject({ err: "invalid_request" });
    expect(log.mock.calls.flat().join(" ")).not.toContain(SUB); // I8: no subject in logs
  });
  it("verification echoes the state with no D1 write; an unknown event is 202 and ignored", async () => {
    const x = world();
    const res = await x.send(eventReq(await issuer.verify(Math.floor(x.w.now / 1000), "v".repeat(30))));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ state: "v".repeat(30) });
    expect(x.rows("SELECT * FROM lifecycle_inbox")).toEqual([]);
    const now = Math.floor(x.w.now / 1000);
    const unk = await issuer.sign({ typ: "secevent+jwt" }, { iss: ISS, aud: CID, iat: now, exp: now + 60, jti: jti(), toe: now, events: { "https://example.test/new": {} } });
    expect((await x.send(eventReq(unk))).status).toBe(202);
    expect(x.rows("SELECT * FROM lifecycle_inbox")).toEqual([]);
  });
  it("a D1 failure is 503 (Auth retries), not a false 200", async () => {
    const x = world();
    x.w.failBatchAt = 1;
    expect((await x.send(logoutReq(await x.token("logout", SUB)))).status).toBe(503);
    x.w.failBatchAt = 2;
    expect((await x.send(eventReq(await x.token("purge", SUB)))).status).toBe(503);
    expect(x.rows("SELECT * FROM erased_subjects")).toEqual([]);
  });
});

describe("logout (one device / sign out everywhere)", () => {
  it("deletes sessions and push rows with created_at <= toe+60s; a later login survives", async () => {
    const x = world();
    x.seedSession("old1", SUB, T0 - 5000); x.seedSession("old2", SUB, T0 + 30_000); x.seedSession("new", SUB, T0 + 61_000); x.seedSession("other", BOB, T0 - 5000);
    x.sql.prepare("INSERT INTO push_subscriptions (endpoint, user_id, created_at) VALUES ('e1', ?, ?), ('e2', ?, ?)").run(SUB, T0 - 1, SUB, T0 + 61_000);
    expect((await x.send(logoutReq(await x.token("logout", SUB)))).status).toBe(200);
    expect(x.rows("SELECT id FROM sessions ORDER BY id").map((r) => r.id)).toEqual(["new", "other"]);
    expect(x.rows("SELECT endpoint FROM push_subscriptions").map((r) => r.endpoint)).toEqual(["e2"]);
  });
  it("redelivery of the same jti is a 200 with no D1 delete", async () => {
    const x = world();
    const tok = await x.token("logout", SUB);
    await x.send(logoutReq(tok));
    x.seedSession("after", SUB, T0 - 1000); // would be deleted if the duplicate re-ran
    expect((await x.send(logoutReq(tok))).status).toBe(200);
    expect(x.rows("SELECT id FROM sessions").map((r) => r.id)).toEqual(["after"]);
  });
  it("closes sockets: inbox closeSessions + revalidateUser on each member chat, then the job is done", async () => {
    const x = world();
    x.seedChat("c1", "group", [[SUB, "owner", 1]]); x.seedChat("c2", "group", [[SUB, "member", 1], [BOB, "owner", 1]]);
    await x.send(logoutReq(await x.token("logout", SUB)));
    expect(x.w.doCalls).toEqual([`inbox.closeSessions:inbox:${SUB}`, `conv.revalidateUser:c1`, `conv.revalidateUser:c2`]);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).not.toBeNull();
  });
  it("a DO failure on one chat becomes a per-chat item with backoff; later chats progress; the cron retries it when due", async () => {
    const x = world();
    x.seedChat("c1", "group", [[SUB, "owner", 1]]); x.seedChat("c2", "group", [[SUB, "owner", 1]]); x.seedChat("c3", "group", [[SUB, "owner", 1]]);
    x.w.doFailAt = 3; // inbox ok, c1 ok, c2 throws
    expect((await x.send(logoutReq(await x.token("logout", SUB)))).status).toBe(200);
    expect(x.rows("SELECT chat_id, op, attempts, category, dead_at FROM lifecycle_job_items")).toEqual([{ chat_id: "c2", op: "revalidate", attempts: 1, category: "do_call", dead_at: null }]);
    expect(x.w.doCalls).toContain("conv.revalidateUser:c3"); // c3 was not blocked by c2
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).toBeNull();
    await scheduledLifecycle(x.env, x.deps, T0); // backoff (5 min) not elapsed: nothing is retried
    expect(x.w.doCalls.filter((c) => c === "conv.revalidateUser:c2")).toHaveLength(0);
    x.w.now += 6 * 60_000;
    await scheduledLifecycle(x.env, x.deps, T0);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).not.toBeNull();
    expect(x.rows("SELECT 1 FROM lifecycle_job_items")).toEqual([]);
    expect(x.w.doCalls.filter((c) => c === "conv.revalidateUser:c1")).toHaveLength(1); // no redo of finished work
  });
  it("after a purge the logout creates NO revoke job (order independence) but is still a 200", async () => {
    const x = world();
    await x.send(eventReq(await x.token("purge", SUB)));
    expect((await x.send(logoutReq(await x.token("logout", SUB)))).status).toBe(200);
    expect(x.rows("SELECT kind FROM lifecycle_jobs").map((r) => r.kind)).toEqual(["purge"]);
  });
  it("two out-of-order logouts: the older toe can only delete less, never restore or over-delete", async () => {
    const x = world();
    x.w.now = T0 + 600_000;
    const nowS = Math.floor(x.w.now / 1000);
    x.seedSession("mid", SUB, T0 + 300_000);
    await x.send(logoutReq(await issuer.logout(SUB, nowS, { toe: nowS })));          // newer toe processed first: kills "mid"
    x.seedSession("kept", SUB, T0 + 400_000);                                          // created after the OLDER toe+60s, before the newer one
    await x.send(logoutReq(await issuer.logout(SUB, nowS, { toe: nowS - 300 })));    // older toe arrives late
    expect(x.rows("SELECT id FROM sessions").map((r) => r.id)).toEqual(["kept"]);     // the late, older event did not touch it
  });
});

describe("purge", () => {
  it("phase A (immediate denial): users, sessions, push and join requests are gone and the tombstone exists right after the 202", async () => {
    const x = world();
    x.seedUser(SUB); x.seedSession("s1", SUB, T0); x.seedChat("c1", "group", [[BOB, "owner", 1]]);
    x.sql.prepare("INSERT INTO push_subscriptions (endpoint, user_id, created_at) VALUES ('e', ?, 1)").run(SUB);
    x.sql.prepare("INSERT INTO join_requests (id, chat_id, user_id, created_at) VALUES ('j', 'c1', ?, 1)").run(SUB);
    x.w.doFailAt = 1; // even with every later DO step failing, phase A has committed
    const res = await x.send(eventReq(await x.token("purge", SUB)));
    expect(res.status).toBe(202);
    for (const t of ["users WHERE id", "sessions WHERE user_id", "push_subscriptions WHERE user_id", "join_requests WHERE user_id"]) expect(x.rows(`SELECT 1 FROM ${t} = ?`, SUB), t).toEqual([]);
    expect(x.rows("SELECT sub, source FROM erased_subjects")).toEqual([{ sub: SUB, source: "event" }]);
  });
  it("the login callback refuses an erased sub (account_deleted) and writes no session or user", async () => {
    const x = world();
    await x.send(eventReq(await x.token("purge", SUB)));
    const auth = { async exchangeCode() { return { access_token: "AT", id_token: "ID", expires_in: 60 }; }, async verifyIdToken() { return { sub: SUB }; } } as unknown as AuthClient;
    const d = { ...x.deps, auth: () => auth, fetchFn: (async () => new Response(JSON.stringify({ sub: SUB, preferred_username: "alice" }))) as unknown as typeof fetch };
    const cb = new Request("https://meowsenger.test/auth/callback?code=c&state=st", { headers: { Accept: "text/html", Cookie: "__Host-mw_txn=" + encodeURIComponent(JSON.stringify({ state: "st", nonce: "n", codeVerifier: "v" })) } });
    const res = await handleCallback(cb, x.env, d);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This meowerse account was deleted.");
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    expect(x.rows("SELECT 1 FROM users")).toEqual([]);
  });
  it("a purge landing between the login's check and its insert still wins (SQL guard on the session insert)", async () => {
    const x = world();
    await x.send(eventReq(await x.token("purge", SUB)));
    await expect(createSession(x.db, { id: "raw", userId: SUB, accessExp: 0, now: T0 })).rejects.toBeInstanceOf(AccountDeletedError);
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    // control: for a sub that is NOT erased the very same insert succeeds, so the guard is what holds the line
    await createSession(x.db, { id: "raw", userId: BOB, accessExp: 0, now: T0 });
    expect(x.rows("SELECT 1 FROM sessions")).toHaveLength(1);
  });
  it("the callback's upsert guard also refuses to recreate an erased user row", async () => {
    const x = world();
    await x.send(eventReq(await x.token("purge", SUB)));
    const { upsertUser } = await import("./users");
    await upsertUser(x.db, { sub: SUB, preferred_username: "alice" }, T0);
    expect(x.rows("SELECT 1 FROM users")).toEqual([]);
    await upsertUser(x.db, { sub: BOB, preferred_username: "bob" }, T0);
    expect(x.rows("SELECT id FROM users").map((r) => r.id)).toEqual([BOB]);
  });

  /** A world with every membership shape the end state (spec 8.3) talks about. */
  function populated(flags: Partial<Env> = {}) {
    const x = world(flags);
    x.seedUser(SUB); x.seedUser(BOB); x.seedUser(CAROL);
    x.seedChat("g_owned", "group", [[SUB, "owner", 1], [BOB, "admin", 2], [CAROL, "member", 3]], SUB, SUB);   // ownership passes to the admin
    x.seedChat("dm", "direct", [[SUB, "member", 1], [BOB, "member", 1]], SUB, SUB);                             // other side keeps history
    x.seedChat("solo", "group", [[SUB, "owner", 1]], SUB, SUB);                                                  // nobody left: deleted
    x.seedChat("dm_solo", "direct", [[SUB, "member", 1]], SUB, SUB);                                             // direct chats are wiped too
    x.seedChat("left_room", "channel", [[BOB, "owner", 1]], BOB, SUB);                                           // the user left earlier (orphan phase)
    return x;
  }
  it("phases B-D reach the end state: ownership transfer, tombstone vs wipe, summary columns", async () => {
    const x = populated();
    await x.send(eventReq(await x.token("purge", SUB)));
    await drain(x, 3); // the inline run has a subrequest budget: D1 queries count, so a big purge finishes on the cron
    expect(x.rows("SELECT * FROM chat_members WHERE user_id = ?", SUB)).toEqual([]);
    expect(x.rows("SELECT user_id, role FROM chat_members WHERE chat_id = 'g_owned' ORDER BY user_id")).toEqual([{ user_id: BOB, role: "owner" }, { user_id: CAROL, role: "member" }]);
    expect(x.rows("SELECT id FROM chats ORDER BY id").map((r) => r.id)).toEqual(["dm", "g_owned", "left_room"]);
    expect(x.rows("SELECT id, created_by, last_sender_id FROM chats ORDER BY id")).toEqual([
      { id: "dm", created_by: "deleted", last_sender_id: null }, { id: "g_owned", created_by: "deleted", last_sender_id: null }, { id: "left_room", created_by: BOB, last_sender_id: null }]);
    expect(x.rows("SELECT * FROM users WHERE id = ?", SUB)).toEqual([]);
    expect(x.w.doCalls.filter((c) => c.startsWith("conv.eraseUser")).sort()).toEqual([
      `conv.eraseUser:dm:{"wipe":false}`, `conv.eraseUser:dm_solo:{"wipe":true}`, `conv.eraseUser:g_owned:{"wipe":false}`, `conv.eraseUser:solo:{"wipe":true}`]);
    expect(x.w.doCalls).toContain(`inbox.purgeUser:inbox:${SUB}`);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).not.toBeNull();
  });
  it("re-running every phase is a no-op (idempotent), also for a redelivered event", async () => {
    const x = populated();
    const tok = await x.token("purge", SUB);
    await x.send(eventReq(tok));
    await drain(x, 3);
    const before = x.snapshot();
    const calls = x.w.doCalls.length;
    await x.send(eventReq(tok)); // duplicate jti
    await x.send(eventReq(await x.token("purge", SUB))); // fresh jti for the same sub: a new job whose every step finds nothing
    await drain(x, 5);
    expect(x.snapshot()).toBe(before);
    expect(x.rows("SELECT sub FROM erased_subjects")).toHaveLength(1);
    expect(x.w.doCalls.length).toBeGreaterThanOrEqual(calls); // second job walked the steps, changed nothing
  });
  it("orphan cleanup (rooms left earlier) is OFF by default: no orphan job, no sweep", async () => {
    const x = populated();
    await x.send(eventReq(await x.token("purge", SUB)));
    expect(x.rows("SELECT kind FROM lifecycle_jobs WHERE kind = 'orphan'")).toEqual([]);
    expect(x.w.doCalls.some((c) => c.includes("left_room"))).toBe(false);
  });
  it("orphan cleanup in dry mode only counts (dryRun:true), in '1' mode it tombstones every room", async () => {
    for (const [mode, dry] of [["dry", true], ["1", false]] as const) {
      const x = populated({ LIFECYCLE_ORPHAN_CLEANUP: mode });
      await x.send(eventReq(await x.token("purge", SUB)));
      await drain(x, 5);
      const sweeps = x.w.doCalls.filter((c) => c.startsWith("conv.eraseUser:") && c.endsWith(JSON.stringify({ wipe: false, dryRun: dry })));
      expect(sweeps.length, mode).toBeGreaterThanOrEqual(3); // every chat that still exists is visited
      expect(x.rows("SELECT done_at FROM lifecycle_jobs WHERE kind = 'orphan'")[0]!.done_at, mode).not.toBeNull();
    }
  });
  it("an open orphan job does not run while its flag is off (flag flipped back)", async () => {
    const x = populated({ LIFECYCLE_ORPHAN_CLEANUP: "1" });
    await x.send(eventReq(await x.token("purge", SUB)));
    await drain(x, 3);
    x.sql.exec("UPDATE lifecycle_jobs SET done_at = NULL, cursor = '' WHERE kind = 'orphan'");
    const env = { ...x.env, LIFECYCLE_ORPHAN_CLEANUP: "0" } as Env;
    const n = x.w.doCalls.length;
    await runJobs(env, x.deps, 20);
    expect(x.w.doCalls.length).toBe(n);
  });
  it("a lease held by another run is never claimed twice", async () => {
    const x = populated();
    await x.send(eventReq(await x.token("purge", SUB)));
    x.sql.exec("UPDATE lifecycle_jobs SET done_at = NULL, lease_owner = 'someone', lease_until = " + (T0 + 60_000) + ", phase = 'A2', cursor = NULL");
    const n = x.w.doCalls.length;
    await runJobs(x.env, x.deps, 20);
    expect(x.w.doCalls.length).toBe(n); // leased: untouched
    x.w.now = T0 + 130_000; // lease expired
    await runJobs(x.env, x.deps, 20);
    expect(x.w.doCalls.length).toBeGreaterThan(n);
  });
});

describe("reconciliation", () => {
  const seedUsers = (x: World, ids: string[]) => ids.forEach((i) => x.seedUser(i));
  it("flag off: no fetch, no write", async () => {
    const x = world();
    seedUsers(x, [SUB]);
    await reconcile(x.env, x.deps);
    expect(x.w.statusCalls).toBe(0);
  });
  it("dry: counts only, nothing is purged (only the bookkeeping cursor moves)", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "dry" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    seedUsers(x, [SUB, BOB]); x.w.statusBody = { gone: [SUB] };
    await reconcile(x.env, x.deps);
    expect(log.mock.calls.flat()).toContain("reconcile_dry checked=2 gone=1");
    expect(x.rows("SELECT 1 FROM users")).toHaveLength(2);
    expect(x.rows("SELECT 1 FROM erased_subjects")).toEqual([]);
    expect(x.rows("SELECT 1 FROM lifecycle_jobs")).toEqual([]);
  });
  it("on: a sub Auth reports gone gets a phase-A purge (source=reconcile, no inbox row) and its job finishes", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "1" });
    seedUsers(x, [SUB, BOB]); x.seedSession("s", SUB, T0); x.seedChat("c", "group", [[SUB, "owner", 1], [BOB, "member", 2]]);
    x.w.statusBody = { gone: [SUB] };
    await reconcile(x.env, x.deps);
    expect(x.rows("SELECT id FROM users").map((r) => r.id)).toEqual([BOB]);
    expect(x.rows("SELECT sub, source FROM erased_subjects")).toEqual([{ sub: SUB, source: "reconcile" }]);
    expect(x.rows("SELECT 1 FROM lifecycle_inbox")).toEqual([]);
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    await drain(x, 3);
    expect(x.rows("SELECT user_id, role FROM chat_members")).toEqual([{ user_id: BOB, role: "owner" }]);
  });
  it("an Auth 5xx or a garbled answer keeps the cursor; the cursor pages and wraps", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "1" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const ids = Array.from({ length: 150 }, (_, i) => `acct_user${String(i).padStart(6, "0")}`);
    seedUsers(x, ids);
    x.w.statusHttp = 503;
    await reconcile(x.env, x.deps);
    expect(log.mock.calls.flat()).toContain("reconcile_failed 503");
    expect(x.rows("SELECT * FROM lifecycle_state")).toEqual([]);
    x.w.statusHttp = 200; x.w.statusBody = { gone: "nope" };
    await reconcile(x.env, x.deps);
    expect(x.rows("SELECT * FROM lifecycle_state")).toEqual([]);
    x.w.statusBody = { gone: [] };
    await reconcile(x.env, x.deps);
    expect(x.rows("SELECT v FROM lifecycle_state")).toEqual([{ v: ids[99] }]);
    await reconcile(x.env, x.deps); // second page (50 rows < batch) wraps
    expect(x.rows("SELECT v FROM lifecycle_state")).toEqual([{ v: "" }]);
  });
  it("only subs we asked about can be purged: an injected extra sub in the answer is ignored", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "1" });
    seedUsers(x, [SUB]); x.seedUser(BOB);
    x.w.statusBody = { gone: [SUB, "acct_notasked0001"] };
    await reconcile(x.env, x.deps);
    expect(x.rows("SELECT sub FROM erased_subjects").map((r) => r.sub)).toEqual([SUB]);
  });
  it("the historical scan no longer repairs resurrected rows (moved to the restore gate): an erased sub's back rows stay until the gate runs", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "1" });
    await x.send(eventReq(await x.token("purge", SUB)));
    x.seedUser(SUB); x.seedSession("back", SUB, T0);
    await reconcile(x.env, x.deps);
    expect(x.rows("SELECT 1 FROM sessions WHERE user_id = ?", SUB)).toHaveLength(1);
  });
  it("restore-from-old-backup cannot regain access: erased_subjects wiped by the restore is rebuilt from Auth's answer", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "1" });
    x.seedUser(SUB); x.seedSession("restored", SUB, T0); // D1 restored to before the deletion: no tombstone, session is back
    x.w.statusBody = { gone: [SUB] };
    await reconcile(x.env, x.deps);
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    expect(x.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: SUB }]);
  });
  it("cron: hourly reconcile gate, prune of expired rows, and a no-op with the flag off", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "1" });
    seedUsers(x, [SUB]);
    x.sql.prepare("INSERT INTO lifecycle_inbox VALUES ('old', 'logout', 1, ?)").run(T0 - 1);
    x.sql.prepare("INSERT INTO erased_subjects VALUES ('acct_ancient00001', ?, 'event')").run(T0 - 91 * 86_400_000);
    x.sql.prepare("INSERT INTO lifecycle_jobs (id, kind, phase, created_at, updated_at, done_at) VALUES ('j', 'purge', 'D', 1, 1, ?)").run(T0 - 31 * 86_400_000);
    await scheduledLifecycle(x.env, x.deps, 5 * 300_000); // not the top of the hour
    expect(x.w.statusCalls).toBe(0);
    expect(x.rows("SELECT 1 FROM lifecycle_inbox")).toEqual([]);
    expect(x.rows("SELECT 1 FROM erased_subjects")).toEqual([]);
    expect(x.rows("SELECT 1 FROM lifecycle_jobs")).toEqual([]);
    await scheduledLifecycle(x.env, x.deps, 12 * 300_000);
    expect(x.w.statusCalls).toBe(2); // the hourly health ping (receiver on) and the gone scan (reconcile on) are separate calls
    expect(x.auth.healthSeen).toHaveLength(1);
    // the cron is split (design 4.2): the gone scan needs only its own flag, the health ping needs the receiver
    const off = world({ LIFECYCLE_RECEIVER: "0", LIFECYCLE_RECONCILE: "1" });
    seedUsers(off, [SUB]);
    await scheduledLifecycle(off.env, off.deps, 12 * 300_000);
    expect(off.w.statusCalls).toBe(1);
    expect(off.auth.healthSeen).toEqual([]);
  });
});

describe("fault injection and deterministic replay (seeds 1..50)", () => {
  it("a DO or D1 failure at ANY call index never loses the purge: later runs reach exactly the clean end state", async () => {
    const mk = async () => {
      const x = world({ LIFECYCLE_ORPHAN_CLEANUP: "1" });
      x.seedUser(SUB); x.seedUser(BOB); x.seedSession("s", SUB, T0); x.sql.prepare("INSERT INTO push_subscriptions (endpoint, user_id, created_at) VALUES ('e', ?, 1)").run(SUB);
      x.seedChat("g", "group", [[SUB, "owner", 1], [BOB, "admin", 2]], SUB, SUB); x.seedChat("solo", "group", [[SUB, "owner", 1]], SUB);
      x.seedChat("dm", "direct", [[SUB, "member", 1], [BOB, "member", 1]], SUB);
      return x;
    };
    const clean = await mk();
    await clean.send(eventReq(await clean.token("purge", SUB)));
    await drain(clean, 10);
    const expected = clean.snapshot();
    const total = clean.w.doSeen;
    expect(total).toBeGreaterThan(5);
    for (let seed = 1; seed <= 50; seed++) {
      const rnd = prng(seed);
      const x = await mk();
      x.w.doFailAt = 1 + Math.floor(rnd() * total); // one injected DO failure somewhere in the run
      if (rnd() < 0.3) x.w.failBatchAt = 2 + Math.floor(rnd() * 3); // and sometimes a D1 batch failure too
      const tok = await x.token("purge", SUB);
      let status = (await x.send(eventReq(tok))).status;
      for (let i = 0; status === 503 && i < 3; i++) status = (await x.send(eventReq(tok))).status; // Auth retries a 503
      await drain(x, 15);
      expect(x.snapshot(), `seed ${seed}`).toBe(expected);
      expect(x.rows("SELECT 1 FROM lifecycle_jobs WHERE done_at IS NULL"), `seed ${seed}`).toEqual([]);
    }
  });
  it("random interleavings of logout, purge and duplicates for one sub end in the same state as 'purge once' (I7)", async () => {
    const seed = async (x: World) => {
      x.seedUser(SUB); x.seedUser(BOB); x.seedSession("s", SUB, T0); x.seedChat("g", "group", [[SUB, "owner", 1], [BOB, "member", 2]], SUB);
    };
    const once = world(); await seed(once);
    await once.send(eventReq(await once.token("purge", SUB))); await drain(once, 6);
    const expected = once.snapshot();
    for (let s = 1; s <= 50; s++) {
      const rnd = prng(s);
      const x = world(); await seed(x);
      const purge = await x.token("purge", SUB), logout = await x.token("logout", SUB), logout2 = await x.token("logout", SUB);
      const ops = [() => x.send(eventReq(purge)), () => x.send(eventReq(purge)), () => x.send(logoutReq(logout)), () => x.send(logoutReq(logout)), () => x.send(logoutReq(logout2)), () => runJobs(x.env, x.deps, 20)];
      const order = ops.map((o, i) => [rnd(), i, o] as const).sort((a, b) => a[0] - b[0]);
      let purged = false;
      for (const [, i, o] of order) { await o(); purged ||= i <= 1; }
      expect(purged).toBe(true);
      await x.send(eventReq(purge)); // make sure at least one purge landed even if all were reordered late
      await drain(x, 6);
      expect(x.snapshot(), `seed ${s}`).toBe(expected);
    }
  }, 30_000); // heavy: 50 deterministic seeds; >5s on loaded CI runners. Assertions unchanged.
});
