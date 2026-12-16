import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import type { AuthClient } from "@meowerse/auth";
import { handleCallback } from "./oidc";
import { handle } from "./index";
import { runJobs, scheduledLifecycle, restoreGateOpen, OUTBOX_TTL_MS } from "./lifecycle";
import { addMember } from "./members";
import { joinByInvite } from "./invites";
import { joinPublic, requestJoin, approveRequest, createOrGetDirect, createGroup } from "./chats";
import { savePushSubscription } from "./push";
import { UserErasedError } from "./erased";
import { sha256hex, SESSION_TTL_MS } from "./session";
import type { DbClient, Env } from "./types";
import { makeIssuer, logoutReq, eventReq } from "../test/lifecycleHarness";
import { makeWorld, SUB, BOB, CAROL, T0, DAY, type World } from "../test/lifecycleWorld";

/**
 * Completion design 2026-12-09, Meowsenger half. L1 = this file's single-module cases, L2 = the cross-service cases
 * (real Meowsenger router + real SQL, Auth's side is test/authMock.ts). Acceptance ids (A1, R1, C1 ...) are the design's section 9.
 */
const U = "acct_uuuu00000001", V = "acct_vvvv00000002", W = "acct_wwww00000003", X = "acct_xxxx00000004", H = "acct_hhhh00000005";
const HOUR = 12 * 300_000;
const S = (ms: number) => Math.floor(ms / 1000);

let issuer: Awaited<ReturnType<typeof makeIssuer>>;
beforeAll(async () => { issuer = await makeIssuer(); });
afterEach(() => vi.restoreAllMocks());
const world = (flags: Partial<Env> = {}) => makeWorld(issuer, flags);
const cron = (x: World, t = 1) => scheduledLifecycle(x.env, x.deps, t);
const logs = () => vi.spyOn(console, "log").mockImplementation(() => {});
const logged = (l: ReturnType<typeof logs>) => l.mock.calls.flat().map(String);
const purge = async (x: World, sub: string) => expect((await x.send(eventReq(await x.token("purge", sub)))).status).toBe(202);
const gateRow = (x: World, id: string) => JSON.parse(String(x.rows("SELECT v FROM lifecycle_state WHERE k = ?", "restore_gate:" + id)[0]?.v ?? "null"));
const arm = (x: World, id: string, restoredTo: number, drainedAt: number | null = restoredTo) => // default = a valid drain proof; null = none
  x.sql.prepare("INSERT INTO lifecycle_state (k, v) VALUES (?, ?)").run("restore_gate:" + id, JSON.stringify({ phase: "S", cursor: "", armed_at: x.w.now, restored_to: restoredTo, ...(drainedAt === null ? {} : { drained_at: drainedAt }), checked: 0, sessions_deleted: 0, push_deleted: 0, repurged_subs: 0, denied_subs: 0, failures: 0 }));
const apiStatus = async (x: World, cookie: string) => (await x.api("/api/session", cookie)).status;

/** A DbClient that runs `fire` once, right BEFORE the first statement matching `trigger` (deterministic interleaving, no sleeps). */
function racing(x: World, trigger: (sql: string) => boolean, fire: () => Promise<unknown>): DbClient {
  let fired = false;
  const gate = async (sqls: string[]) => { if (!fired && sqls.some(trigger)) { fired = true; await fire(); } };
  return {
    all: (q, p) => x.db.all(q, p), first: (q, p) => x.db.first(q, p),
    run: async (q, p) => { await gate([q]); return x.db.run(q, p); },
    batch: async (st) => { await gate(st.map((s) => s.sql)); return x.db.batch!(st); },
  };
}

describe("A1 / A2: account-wide revocation (L2: Auth checkpoint -> Meowsenger)", () => {
  it("sessions <= toe+60 s are deleted, one created at toe+61 s survives, sockets are closed", async () => {
    const x = world();
    const toe = S(T0);
    x.seedUser(U); x.seedChat("c1", "group", [[U, "owner", 1]]);
    x.seedSession("old", U, T0 - 1000); x.seedSession("edge", U, (toe + 60) * 1000); x.seedSession("late", U, (toe + 61) * 1000);
    x.auth.revokeAll(U, toe);
    expect((await x.send(logoutReq(await x.token("logout", U, { toe })))).status).toBe(200);
    expect(x.rows("SELECT id FROM sessions").map((r) => r.id)).toEqual(["late"]);
    expect(x.w.doCalls).toEqual([`inbox.closeSessions:inbox:${U}`, "conv.revalidateUser:c1"]);
  });
});

describe("A3: deletion (L2)", () => {
  it("Phase A denial, purge completes, the empty room is wiped (decision batch then durable wipe), checkpoint and tombstone exist at Auth", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB); x.seedSession("s", U, T0);
    x.seedChat("solo", "group", [[U, "owner", 1]], U); x.seedChat("shared", "group", [[U, "owner", 1], [BOB, "member", 2]], U);
    x.auth.deleteAccount(U, S(T0));
    await purge(x, U);
    expect(x.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: U }]);
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    expect(x.rows("SELECT id FROM chats ORDER BY id")).toEqual([{ id: "shared" }]);
    expect(x.w.doCalls).toContain(`conv.eraseUser:solo:{"wipe":true}`);
    expect(x.w.doCalls).toContain(`conv.eraseUser:shared:{"wipe":false}`);
    expect(x.rows("SELECT 1 FROM lifecycle_job_items")).toEqual([]);
    expect(x.auth.deletedAt.get(U)).toBe(S(T0));
    expect(x.auth.revokedBefore.get(U)).toBe(S(T0));
  });
});

describe("A4: local logout reporting", () => {
  it("the outbox row rides in the session-delete batch; the cron sends it; a 401 keeps it; it ages out at 8 days", async () => {
    const x = world();
    x.seedUser(U);
    const cookie = await x.login(U, "ck1");
    const hash = await sha256hex("ck1");
    expect((await x.api("/auth/logout", cookie, { method: "POST" })).status).toBe(200);
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    expect(x.rows("SELECT session_id, revoked_at, sent_at FROM rp_logout_outbox")).toEqual([{ session_id: hash, revoked_at: T0, sent_at: null }]);
    const l = logs();
    x.auth.recipient = "none"; // Auth answers 401
    await cron(x);
    expect(x.rows("SELECT attempts, sent_at FROM rp_logout_outbox")).toEqual([{ attempts: 1, sent_at: null }]);
    expect(logged(l)).toContain("rp_logout_report_failed 401");
    x.auth.recipient = "verified";
    await cron(x);
    expect(x.auth.sessionRevocations.get(hash)).toBe(S(T0));
    expect(x.rows("SELECT sent_at FROM rp_logout_outbox")[0]!.sent_at).toBe(T0);
    // a row that never got through ages out after 8 days (useless after the 7-day session TTL)
    x.sql.prepare("INSERT INTO rp_logout_outbox (session_id, revoked_at) VALUES (?, ?)").run("e".repeat(64), T0 - 9 * DAY);
    await cron(x);
    expect(x.rows("SELECT session_id FROM rp_logout_outbox").map((r) => r.session_id)).toEqual([hash]);
    expect(x.auth.sessionRevocations.has("e".repeat(64))).toBe(false);
  });
  it("A4b: a logout sends its report inline through waitUntil, never awaited on the response; a failing send keeps the row and does not fail the logout", async () => {
    const x = world();
    x.seedUser(U);
    const cookie = await x.login(U, "ck2");
    const hash = await sha256hex("ck2");
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
    x.auth.mode = "down";
    logs();
    const res = await handle(new Request("https://meowsenger.test/auth/logout", { method: "POST", headers: { Cookie: cookie, Origin: "https://meowsenger.test" } }), x.env, x.deps, ctx);
    expect(res.status).toBe(200);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(x.rows("SELECT attempts, sent_at FROM rp_logout_outbox")).toEqual([{ attempts: 1, sent_at: null }]); // Auth down: row kept for the cron
    x.auth.mode = "ok";
    await cron(x);
    expect(x.auth.sessionRevocations.get(hash)).toBe(S(T0));
    // a second logout of the same (now deleted) session writes no new row, and replays are idempotent at Auth
    const p2: Promise<unknown>[] = [];
    await handle(new Request("https://meowsenger.test/auth/logout", { method: "POST", headers: { Cookie: cookie, Origin: "https://meowsenger.test" } }), x.env, x.deps, { waitUntil: (p) => { p2.push(p); } });
    await Promise.all(p2);
    expect(x.rows("SELECT 1 FROM rp_logout_outbox")).toHaveLength(1);
  });
  it("OUTBOX_TTL_MS outlives a session, which the restore gate's unsent = 0 drain proof relies on", () => { expect(OUTBOX_TTL_MS).toBeGreaterThan(SESSION_TTL_MS); });
  it("a forged cookie triggers no inline send (localLogout wrote no outbox row)", async () => {
    const x = world();
    const pending: Promise<unknown>[] = [];
    await handle(new Request("https://meowsenger.test/auth/logout", { method: "POST", headers: { Cookie: "__Host-mw_session=forged", Origin: "https://meowsenger.test" } }), x.env, x.deps, { waitUntil: (p) => { pending.push(p); } });
    expect(pending).toHaveLength(0);
  });
  it("A4c: an inline send that throws is swallowed", async () => {
    const x = world();
    x.seedUser(U);
    const cookie = await x.login(U, "ck3");
    const l = logs();
    // The logout path only uses first()/batch(); sendLogoutOutbox's first query is all(). Fail all(): only the inline send is hit.
    const flaky = { ...x.deps, getDb: (): DbClient => ({ ...x.db, all: async () => { throw new Error("d1 down"); }, first: (q, p) => x.db.first(q, p), batch: (st) => x.db.batch!(st), run: (q, p) => x.db.run(q, p) }) };
    const pending: Promise<unknown>[] = [];
    const res = await handle(new Request("https://meowsenger.test/auth/logout", { method: "POST", headers: { Cookie: cookie, Origin: "https://meowsenger.test" } }), x.env, flaky, { waitUntil: (p) => { pending.push(p); } });
    expect(res.status).toBe(200);
    await Promise.all(pending); // must not reject
    expect(logged(l)).toContain("rp_logout_report_failed inline");
  });
  it("only a LIVE session is reported: cookie spam with unknown values writes no outbox row", async () => {
    const x = world();
    await x.api("/auth/logout", "__Host-mw_session=nope", { method: "POST" });
    expect(x.rows("SELECT 1 FROM rp_logout_outbox")).toEqual([]);
  });
  it("sends at most 100 per call and a Auth 5xx keeps every row for the next run", async () => {
    const x = world();
    for (let i = 0; i < 120; i++) x.sql.prepare("INSERT INTO rp_logout_outbox (session_id, revoked_at) VALUES (?, ?)").run(String(i).padStart(64, "0"), T0 - i);
    x.auth.mode = "down";
    logs();
    await cron(x);
    expect(x.rows("SELECT 1 FROM rp_logout_outbox WHERE attempts = 1")).toHaveLength(100);
    x.auth.mode = "ok";
    await cron(x);
    expect(x.auth.sessionRevocations.size).toBe(100);
    await cron(x);
    expect(x.auth.sessionRevocations.size).toBe(120);
  });
});

describe("B1: receiver rollback (LIFECYCLE_RECEIVER back to 0) never lifts a denial", () => {
  it("login, add-member, DM, invite, public join, approve and push-subscribe for the erased sub are all refused; logout reporting still sends", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB);
    x.seedChat("g", "group", [[BOB, "owner", 1]], BOB);
    x.sql.prepare("UPDATE chats SET invite_code = 'inv', invite_enabled = 1, visibility = 'public' WHERE id = 'g'").run();
    await purge(x, U);
    x.env.LIFECYCLE_RECEIVER = "0"; // the rollback
    const bob = await x.login(BOB, "bobck");
    // login
    const auth = { async exchangeCode() { return { access_token: "AT", id_token: "ID", expires_in: 60 }; }, async verifyIdToken() { return { sub: U }; } } as unknown as AuthClient;
    const d = { ...x.deps, auth: () => auth, fetchFn: (async () => new Response(JSON.stringify({ sub: U, preferred_username: "uu" }))) as unknown as typeof x.deps.fetchFn };
    const cb = new Request("https://meowsenger.test/auth/callback?code=c&state=st", { headers: { Cookie: "__Host-mw_txn=" + encodeURIComponent(JSON.stringify({ state: "st", nonce: "n", codeVerifier: "v" })) } });
    expect((await handleCallback(cb, x.env, d)).status).toBe(400);
    expect(x.rows("SELECT 1 FROM users WHERE id = ?", U)).toEqual([]);
    expect(x.rows("SELECT 1 FROM sessions WHERE user_id = ?", U)).toEqual([]);
    // add-member / DM by username: the user row is gone, 404
    expect((await x.api("/api/chats/g/members", bob, { method: "POST", body: JSON.stringify({ username: "n_" + U }) })).status).toBe(404);
    expect((await x.api("/api/chats", bob, { method: "POST", body: JSON.stringify({ username: "n_" + U }) })).status).toBe(404);
    // the guards themselves (a stale read could still name the sub): refused in the write
    expect(await addMember(x.db, "g", BOB, U, T0)).toEqual({ ok: false, error: "user_not_found" });
    expect(await joinByInvite(x.db, "inv", U, T0)).toEqual({ ok: false, error: "account_deleted" });
    expect(await joinPublic(x.db, "g", U, T0)).toEqual({ ok: false, error: "account_deleted" });
    expect(await savePushSubscription(x.db, U, { endpoint: "https://fcm.googleapis.com/x" }, T0)).toBe("gone");
    x.sql.prepare("UPDATE chats SET visibility = 'private', slug = 's' WHERE id = 'g'").run();
    expect(await requestJoin(x.db, "g", U, T0)).toEqual({ ok: false, error: "account_deleted" });
    x.sql.prepare("INSERT INTO join_requests (id, chat_id, user_id, status, created_at) VALUES ('r', 'g', ?, 'pending', 1)").run(U);
    expect(await approveRequest(x.db, "g", "r", BOB, T0)).toEqual({ ok: false, error: "user_not_found" });
    expect(x.rows("SELECT 1 FROM chat_members WHERE user_id = ?", U)).toEqual([]);
    // logout reporting is independent of the flag
    expect((await x.api("/auth/logout", bob, { method: "POST" })).status).toBe(200);
    await cron(x);
    expect(x.auth.sessionRevocations.has(await sha256hex("bobck"))).toBe(true);
  });
});

describe("C1: concurrent erasure race at every insert site (read -> Phase A batch -> write)", () => {
  const raceSetup = () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB);
    x.seedChat("g", "group", [[BOB, "owner", 1]], BOB);
    x.sql.prepare("UPDATE chats SET invite_code = 'inv', invite_enabled = 1, visibility = 'public' WHERE id = 'g'").run();
    const fire = () => purge(x, U);
    return { x, fire };
  };
  const memberRows = (x: World) => x.rows("SELECT 1 FROM chat_members WHERE user_id = ?", U);
  const intoMembers = (s: string) => s.includes("INTO chat_members");

  it("addMember (the users.ts erased-user hole: a missing user row used to read as opted-in)", async () => {
    const { x, fire } = raceSetup();
    expect(await addMember(racing(x, intoMembers, fire), "g", BOB, U, T0)).toEqual({ ok: false, error: "user_not_found" });
    expect(memberRows(x)).toEqual([]);
  });
  it("joinPublic", async () => {
    const { x, fire } = raceSetup();
    expect(await joinPublic(racing(x, intoMembers, fire), "g", U, T0)).toEqual({ ok: false, error: "account_deleted" });
    expect(memberRows(x)).toEqual([]);
  });
  it("joinByInvite", async () => {
    const { x, fire } = raceSetup();
    expect(await joinByInvite(racing(x, intoMembers, fire), "inv", U, T0)).toEqual({ ok: false, error: "account_deleted" });
    expect(memberRows(x)).toEqual([]);
  });
  it("requestJoin", async () => {
    const { x, fire } = raceSetup();
    x.sql.prepare("UPDATE chats SET visibility = 'private', slug = 's' WHERE id = 'g'").run();
    expect(await requestJoin(racing(x, (s) => s.includes("INTO join_requests"), fire), "g", U, T0)).toEqual({ ok: false, error: "account_deleted" });
    expect(x.rows("SELECT 1 FROM join_requests")).toEqual([]);
  });
  it("approveRequest (the approved target is erased in between)", async () => {
    const { x, fire } = raceSetup();
    x.sql.prepare("UPDATE chats SET visibility = 'private', slug = 's' WHERE id = 'g'").run();
    x.sql.prepare("INSERT INTO join_requests (id, chat_id, user_id, status, created_at) VALUES ('r', 'g', ?, 'pending', 1)").run(U);
    expect(await approveRequest(racing(x, intoMembers, fire), "g", "r", BOB, T0)).toEqual({ ok: false, error: "user_not_found" });
    expect(memberRows(x)).toEqual([]);
  });
  it("createOrGetDirect: reopening an existing DM", async () => {
    const { x, fire } = raceSetup();
    x.seedChat("dm", "direct", [[BOB, "member", 1]], BOB);
    x.sql.prepare("UPDATE chats SET direct_key = ? WHERE id = 'dm'").run([U, BOB].sort().join(":"));
    await expect(createOrGetDirect(racing(x, intoMembers, fire), U, BOB, T0)).rejects.toBeInstanceOf(UserErasedError);
    expect(memberRows(x)).toEqual([]);
  });
  it("createOrGetDirect: a brand-new DM (the leading abort statement rolls the whole batch back)", async () => {
    const { x, fire } = raceSetup();
    await expect(createOrGetDirect(racing(x, (s) => s.includes("erased_guard"), fire), U, BOB, T0)).rejects.toBeInstanceOf(UserErasedError);
    expect(x.rows("SELECT 1 FROM chats WHERE type = 'direct'")).toEqual([]);
    expect(memberRows(x)).toEqual([]);
  });
  it("createGroup with the erased user on the roster", async () => {
    const { x, fire } = raceSetup();
    expect(await createGroup(racing(x, (s) => s.includes("erased_guard"), fire), { name: "n", creatorId: BOB, memberIds: [U], slug: null }, T0)).toEqual({ error: "user_not_found" });
    expect(x.rows("SELECT id FROM chats")).toEqual([{ id: "g" }]); // only the seeded one
    expect(memberRows(x)).toEqual([]);
  });
  it("createGroup chunks the abort statements under D1's 100-parameter cap (200 members)", async () => {
    const x = world();
    const ids = Array.from({ length: 200 }, (_, i) => `acct_m${String(i).padStart(11, "0")}`);
    const seen: number[] = [];
    const spy: DbClient = { ...x.db, batch: async (st) => { for (const s of st) seen.push(s.params?.length ?? 0); return x.db.batch!(st); } };
    expect("id" in (await createGroup(spy, { name: "n", creatorId: BOB, memberIds: ids, slug: null }, T0))).toBe(true);
    expect(Math.max(...seen)).toBeLessThanOrEqual(99); // D1 allows 100 bound parameters
    x.sql.prepare("INSERT INTO erased_subjects VALUES (?, ?, 'event')").run(ids[150]!, T0);
    expect(await createGroup(x.db, { name: "n2", creatorId: BOB, memberIds: ids, slug: null }, T0)).toEqual({ error: "user_not_found" });
  });
  it("savePushSubscription", async () => {
    const { x, fire } = raceSetup();
    expect(await savePushSubscription(racing(x, (s) => s.includes("INTO push_subscriptions"), fire), U, { endpoint: "https://fcm.googleapis.com/x" }, T0)).toBe("gone");
    expect(x.rows("SELECT 1 FROM push_subscriptions")).toEqual([]);
  });
});

describe("C2: the empty-room wipe race (F6)", () => {
  /** Phase B for SUB in a room where SUB is the only member: the join lands between the count and the decision batch. */
  it("an invite join between the count and the decision batch makes the batch abort: the joiner keeps membership, the DO is not wiped", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB); x.seedChat("g", "group", [[U, "owner", 1]], U);
    x.sql.prepare("UPDATE chats SET invite_code = 'inv', invite_enabled = 1 WHERE id = 'g'").run();
    const racer = racing(x, (s) => s.includes("wipe_guard"), async () => { expect(await joinByInvite(x.db, "inv", BOB, T0)).toMatchObject({ ok: true, joined: true }); });
    x.deps.getDb = () => racer;
    await purge(x, U);
    expect(x.rows("SELECT user_id FROM chat_members WHERE chat_id = 'g'")).toEqual([{ user_id: BOB }]);
    expect(x.rows("SELECT id FROM chats")).toEqual([{ id: "g" }]);
    expect(x.w.doCalls).not.toContain(`conv.eraseUser:g:{"wipe":true}`);
    expect(x.w.doCalls).toContain(`conv.eraseUser:g:{"wipe":false}`);
  });
  it("a DM reopen between the count and the decision batch: same outcome", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB); x.seedChat("dm", "direct", [[U, "member", 1]], U);
    x.sql.prepare("UPDATE chats SET direct_key = ? WHERE id = 'dm'").run([U, BOB].sort().join(":"));
    const racer = racing(x, (s) => s.includes("wipe_guard"), async () => { expect(await createOrGetDirect(x.db, BOB, U, T0)).toEqual({ id: "dm", created: false }); });
    x.deps.getDb = () => racer;
    await purge(x, U);
    expect(x.rows("SELECT user_id FROM chat_members WHERE chat_id = 'dm'")).toEqual([{ user_id: BOB }]);
    expect(x.w.doCalls).not.toContain(`conv.eraseUser:dm:{"wipe":true}`);
  });
  it("after the decision batch the chat row is gone: a stale joiner inserts nothing, and a DM reopen cannot resurrect the wiped room", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB); x.seedChat("g", "group", [[U, "owner", 1]], U);
    x.w.doFail = (l) => l === `conv.eraseUser:g:{"wipe":true}`; // the DO wipe keeps failing: the durable item stays
    await purge(x, U);
    expect(x.rows("SELECT id FROM chats")).toEqual([]);
    expect(x.rows("SELECT chat_id, op, attempts FROM lifecycle_job_items")).toEqual([{ chat_id: "g", op: "wipe", attempts: 1 }]);
    expect(await joinByInvite(x.db, "inv", BOB, T0)).toEqual({ ok: false, error: "bad_invite" });
    expect(await joinPublic(x.db, "g", BOB, T0)).toEqual({ ok: false, error: "must_request" });
    x.w.doFail = undefined; // the DO recovers: the item completes the wipe
    x.w.now += 6 * 60_000;
    await runJobs(x.env, x.deps, 20);
    expect(x.rows("SELECT 1 FROM lifecycle_job_items")).toEqual([]);
    expect(x.w.doCalls).toContain(`conv.eraseUser:g:{"wipe":true}`);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).not.toBeNull();
  });
  it("an existing-DM reopen whose chat is wiped meanwhile retries once and then refuses (the peer is erased)", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB);
    x.seedChat("dm", "direct", [[U, "member", 1]], U);
    x.sql.prepare("UPDATE chats SET direct_key = ? WHERE id = 'dm'").run([U, BOB].sort().join(":"));
    x.sql.prepare("INSERT INTO erased_subjects VALUES (?, ?, 'event')").run(U, T0);
    const racer = racing(x, (s) => s.includes("INTO chat_members"), async () => { x.sql.exec("DELETE FROM chat_members WHERE chat_id = 'dm'; DELETE FROM chats WHERE id = 'dm'"); });
    await expect(createOrGetDirect(racer, BOB, U, T0)).rejects.toBeInstanceOf(UserErasedError);
    expect(x.rows("SELECT 1 FROM chats")).toEqual([]);
  });
});

describe("J1 / J2: per-chat items, backoff, parking", () => {
  const failing = () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB);
    for (const c of ["c1", "c2", "c3"]) x.seedChat(c, "group", [[U, "owner", 1], [BOB, "member", 2]], U);
    return x;
  };
  it("J1: one chat's DO throws 3 times; later chats progress, the item backs off, the job completes when it succeeds", async () => {
    const x = failing();
    let n = 0;
    x.w.doFail = (l) => l === `conv.eraseUser:c2:{"wipe":false}` && ++n <= 3;
    await purge(x, U);
    expect(x.rows("SELECT user_id FROM chat_members WHERE chat_id IN ('c1', 'c3') AND user_id = ?", U)).toEqual([]); // c3 was not blocked
    expect(x.rows("SELECT chat_id, op, attempts, category FROM lifecycle_job_items")).toEqual([{ chat_id: "c2", op: "erase", attempts: 1, category: "do_call" }]);
    const due1 = Number(x.rows("SELECT next_attempt_at AS t FROM lifecycle_job_items")[0]!.t);
    expect(due1).toBe(T0 + 300_000); // 5 min
    await runJobs(x.env, x.deps, 20);
    expect(x.rows("SELECT attempts FROM lifecycle_job_items")[0]!.attempts).toBe(1); // not due yet: untouched
    for (let i = 0; i < 3; i++) { x.w.now += 7 * 3_600_000; await runJobs(x.env, x.deps, 20); }
    expect(x.rows("SELECT 1 FROM lifecycle_job_items")).toEqual([]);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).not.toBeNull();
    expect(x.rows("SELECT 1 FROM chat_members WHERE user_id = ?", U)).toEqual([]);
  });
  it("backoff doubles from 5 min and is capped at 6 h", async () => {
    const x = failing();
    x.w.doFail = (l) => l === `conv.eraseUser:c2:{"wipe":false}`;
    await purge(x, U);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const t = Number(x.rows("SELECT next_attempt_at AS t FROM lifecycle_job_items")[0]!.t);
      waits.push((t - x.w.now) / 60_000);
      x.w.now = t; await runJobs(x.env, x.deps, 20);
    }
    expect(waits.slice(0, 8)).toEqual([5, 10, 20, 40, 80, 160, 320, 360]);
  });
  it("J2: a chat that fails 14 times is dead, the job is parked, health shows counts and categories only; the runbook requeue resumes and completes", async () => {
    const x = failing();
    const l = logs();
    x.w.doFail = (lbl) => lbl === `conv.eraseUser:c2:{"wipe":false}`;
    await purge(x, U);
    for (let i = 0; i < 20; i++) { x.w.now += 7 * 3_600_000; await runJobs(x.env, x.deps, 20); }
    expect(x.rows("SELECT attempts, category, dead_at IS NOT NULL AS dead FROM lifecycle_job_items")).toEqual([{ attempts: 14, category: "do_call", dead: 1 }]);
    const job = x.rows("SELECT id, parked_at, done_at FROM lifecycle_jobs")[0]!;
    expect(job.parked_at).not.toBeNull(); expect(job.done_at).toBeNull();
    expect(logged(l)).toContain("lifecycle_job_parked kind=purge phase=D category=do_call");
    const doCalls = x.w.doCalls.length;
    await runJobs(x.env, x.deps, 20);
    expect(x.w.doCalls.length).toBe(doCalls); // parked: out of the claim set
    // hourly health to Auth
    await scheduledLifecycle(x.env, x.deps, HOUR);
    expect(x.auth.healthSeen.at(-1)).toMatchObject({ open_jobs: 0, parked_jobs: 1, dead_items: 1 });
    expect(x.auth.healthSeen.at(-1)!.categories).toEqual({ do_call: 1 }); // the parked job is not counted a second time;
    expect(JSON.stringify(x.auth.healthSeen)).not.toMatch(/acct_/);
    // operator requeue (runbook), the DO has recovered
    x.w.doFail = undefined;
    x.sql.prepare("UPDATE lifecycle_job_items SET dead_at = NULL, attempts = 0, next_attempt_at = ? WHERE job_id = ?").run(x.w.now, String(job.id));
    x.sql.prepare("UPDATE lifecycle_jobs SET parked_at = NULL, attempts = 0, lease_until = NULL WHERE id = ?").run(String(job.id));
    await runJobs(x.env, x.deps, 20);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).not.toBeNull();
    expect(x.rows("SELECT 1 FROM lifecycle_job_items")).toEqual([]);
    await scheduledLifecycle(x.env, x.deps, 2 * HOUR);
    expect(x.auth.healthSeen.at(-1)).toMatchObject({ parked_jobs: 0, dead_items: 0 });
  });
  it("a D1 error releasing the lease on a paused job categorizes as d1, not other", async () => {
    const x = world();
    x.seedUser(U);
    x.sql.prepare("INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at) VALUES ('rv', 'revoke', ?, 'A', 1, 1)").run(U);
    const base = x.db;
    x.deps.getDb = () => ({
      ...base,
      run: async (q, p) => {
        if (q === "UPDATE lifecycle_jobs SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?") throw new Error("d1 down");
        return base.run(q, p);
      },
    });
    await runJobs(x.env, x.deps, 1); // claim consumes the budget: the step returns false and releases the lease
    expect(x.rows("SELECT attempts, last_error, parked_at FROM lifecycle_jobs WHERE id = 'rv'")).toEqual([{ attempts: 1, last_error: "d1", parked_at: null }]);
  });
  it("a job-level error (DO down) backs off through lease_until, parks after 14 attempts, reports health, and requeues", async () => {
    const x = world();
    const l = logs();
    x.seedUser(U);
    await purge(x, U);
    x.sql.prepare("INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at) VALUES ('rv', 'revoke', ?, 'A', 1, 1)").run(U);
    x.w.doFail = (lbl) => lbl.startsWith("inbox.closeSessions");
    await runJobs(x.env, x.deps, 20);
    const first = x.rows("SELECT attempts, lease_until, parked_at FROM lifecycle_jobs WHERE id = 'rv'")[0]!;
    expect(first).toMatchObject({ attempts: 1, parked_at: null });
    expect(Number(first.lease_until)).toBe(x.w.now + 300_000); // 5 min backoff through lease_until
    const skipped = x.w.doCalls.length;
    await runJobs(x.env, x.deps, 20);
    expect(x.w.doCalls.length).toBe(skipped); // not due yet
    for (let i = 0; i < 20; i++) { x.w.now += 7 * 3_600_000; await runJobs(x.env, x.deps, 20); }
    expect(x.rows("SELECT attempts, last_error, parked_at IS NOT NULL AS p FROM lifecycle_jobs WHERE id = 'rv'")).toEqual([{ attempts: 14, last_error: "do_call", p: 1 }]);
    expect(logged(l)).toContain("lifecycle_job_parked kind=revoke phase=A category=do_call");
    await scheduledLifecycle(x.env, x.deps, HOUR);
    expect(x.auth.healthSeen.at(-1)).toMatchObject({ open_jobs: 0, parked_jobs: 1, dead_items: 0, categories: { do_call: 1 } });
    // operator requeue (runbook updates) clears the parked state and resumes
    x.w.doFail = undefined;
    x.sql.prepare("UPDATE lifecycle_jobs SET parked_at = NULL, attempts = 0, lease_owner = NULL, lease_until = NULL, last_error = NULL WHERE id = 'rv'").run();
    await runJobs(x.env, x.deps, 20);
    expect(x.rows("SELECT attempts, last_error, done_at IS NOT NULL AS d FROM lifecycle_jobs WHERE id = 'rv'")).toEqual([{ attempts: 0, last_error: null, d: 1 }]);
  });
});

describe("R1: D1 restore simulation (L2)", () => {
  /** t0 sign-ins; t1 X signs out everywhere and back in; t2 snapshot; t3 U revoke-all, V local logout, W deleted; t4 restore + arm. */
  async function restored(flags: Partial<Env> = {}) {
    const x = world(flags);
    for (const s of [U, V, W, X]) x.seedUser(s);
    const t0 = T0, t1 = T0 + 3_600_000, t2 = T0 + 7_200_000, t3 = T0 + 10_800_000;
    x.seedChat("room", "group", [[W, "owner", 1], [BOB, "member", 2]], W);
    x.w.now = t0;
    const cU = await x.login(U, "sU", t0), cV = await x.login(V, "sV", t0), cW = await x.login(W, "sW1", t0), cX = await x.login(X, "sX", t0);
    x.sql.prepare("INSERT INTO push_subscriptions (endpoint, user_id, created_at) VALUES ('ep-u', ?, ?)").run(U, t0);
    // t1: X signs out everywhere (checkpoint at Auth, event delivered), signs in again 120 s later
    x.w.now = t1; x.auth.revokeAll(X, S(t1));
    expect((await x.send(logoutReq(await x.token("logout", X, { toe: S(t1) })))).status).toBe(200);
    const cX2 = await x.login(X, "sX2", t1 + 120_000);
    x.w.now = t2;
    const snapshot = x.dump(); // R
    // t3: everything below is delivered, then lost by the restore
    x.w.now = t3;
    x.auth.revokeAll(U, S(t3));
    expect((await x.send(logoutReq(await x.token("logout", U, { toe: S(t3) })))).status).toBe(200);
    expect((await x.api("/auth/logout", cV, { method: "POST" })).status).toBe(200);
    await cron(x); // reports V's session to Auth
    x.auth.deleteAccount(W, S(t3));
    await purge(x, W);
    expect(x.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: W }]);
    // t4: Time Travel restore IN PLACE to the snapshot, then the operator arms the gate (the var was set by a deploy BEFORE)
    x.w.now = t3 + 600_000;
    x.restore(snapshot);
    return { x, t2, cookies: { cU, cV, cW, cX2, cX } };
  }

  it("R1: every authenticated request and login is 503 until reconciled; then s_U, s_V, s_W1 are gone, W is re-purged, s_X2 survives, the gate opens", async () => {
    const l = logs();
    const { x, t2, cookies } = await restored();
    x.env.LIFECYCLE_RESTORE_GATE = "rg_202612091200";
    // CLOSED_UNARMED: nothing reconciles, nothing is served
    for (const c of [cookies.cU, cookies.cX2]) expect(await apiStatus(x, c)).toBe(503);
    const res = await x.api("/api/session", cookies.cU);
    expect(await res.json()).toEqual({ error: "restore_reconciling" });
    expect(res.headers.get("Retry-After")).toBe("60");
    expect((await x.send(new Request("https://meowsenger.test/auth/login"))).status).toBe(503);
    expect((await x.send(new Request("https://meowsenger.test/auth/callback?code=a&state=b"))).status).toBe(503);
    expect((await x.send(new Request("https://meowsenger.test/health"))).status).toBe(200);
    await scheduledLifecycle(x.env, x.deps, HOUR);
    expect(logged(l)).toContain("restore_gate_unarmed");
    expect(x.auth.calls.restore).toBe(0);
    // ARMED (after the restore, with R)
    arm(x, "rg_202612091200", t2); // drain proof recorded: the precise rules apply
    expect(await apiStatus(x, cookies.cU)).toBe(503); // armed is not done
    // server-to-server receivers keep working while the gate is closed
    expect((await x.send(logoutReq(await x.token("logout", BOB)))).status).toBe(200);
    for (let i = 0; i < 4 && gateRow(x, "rg_202612091200").phase !== "done"; i++) await cron(x);
    const st = gateRow(x, "rg_202612091200");
    expect(st).toMatchObject({ phase: "done", repurged_subs: 1, denied_subs: 0 });
    const left = x.rows("SELECT id FROM sessions").map((r) => r.id);
    expect(left).toEqual([await sha256hex("sX2")]); // s_U, s_V, s_W1 gone; s_X2 survived X's earlier checkpoint
    expect(x.rows("SELECT 1 FROM push_subscriptions")).toEqual([]);
    expect(x.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: W }]);
    expect(x.rows("SELECT sub FROM lifecycle_jobs WHERE kind = 'purge' AND done_at IS NULL")).toEqual([]); // the purge job ran (receiver on)
    expect(x.rows("SELECT 1 FROM chat_members WHERE user_id = ?", W)).toEqual([]);
    expect(await apiStatus(x, cookies.cX2)).toBe(200);
    expect(logged(l).some((m) => m.startsWith("restore_gate_done"))).toBe(true);
    expect(JSON.stringify(logged(l))).not.toMatch(/acct_/);
  });
  it("R1b: no drained_at = no proof: every restored session is deleted (s_X2 too), gone subs are still classified, the gate opens", async () => {
    const l = logs();
    const { x, t2, cookies } = await restored();
    x.env.LIFECYCLE_RESTORE_GATE = "rg_nodrain";
    arm(x, "rg_nodrain", t2, null);
    for (let i = 0; i < 4 && gateRow(x, "rg_nodrain").phase !== "done"; i++) await cron(x);
    expect(gateRow(x, "rg_nodrain")).toMatchObject({ phase: "done", repurged_subs: 1, sessions_deleted: 4 });
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    expect(x.auth.calls.restore).toBeGreaterThan(0); // Auth was still asked (gone classification / re-purge)
    expect(logged(l).some((m) => m.startsWith("restore_gate_done") && m.endsWith("mode=all"))).toBe(true);
    expect(await apiStatus(x, cookies.cX2)).toBe(200); // the gate is open; the session is simply gone
    expect(((await (await x.api("/api/session", cookies.cX2)).json()) as { authenticated: boolean }).authenticated).toBe(false);
  });
  it("R1c: drained_at before R, in the future (clock skew beyond 60 s) or not a number is treated as absent; within skew it counts", async () => {
    logs();
    for (const [drained, precise] of [[-1, false], [60_000, true], [61_000, false], ["x", false]] as const) {
      const { x, t2 } = await restored();
      const now = x.w.now;
      x.env.LIFECYCLE_RESTORE_GATE = "rg_c";
      arm(x, "rg_c", t2, drained === -1 ? t2 - 1 : drained === "x" ? ("x" as unknown as number) : now + drained);
      for (let i = 0; i < 4 && gateRow(x, "rg_c").phase !== "done"; i++) await cron(x);
      expect(x.rows("SELECT 1 FROM sessions").length).toBe(precise ? 1 : 0);
    }
  });
  it("R2: arming BEFORE the restore is erased by it: the gate stays closed with no progress; re-arming completes", async () => {
    const l = logs();
    const { x, t2, cookies } = await restored();
    x.env.LIFECYCLE_RESTORE_GATE = "rg_a";
    // the operator armed first (wrongly), the in-place restore wiped the row again
    const dumped = x.dump();
    arm(x, "rg_a", t2);
    x.restore(dumped);
    await scheduledLifecycle(x.env, x.deps, HOUR);
    await cron(x);
    expect(await apiStatus(x, cookies.cU)).toBe(503);
    expect(x.auth.calls.restore).toBe(0);
    expect(logged(l)).toContain("restore_gate_unarmed");
    arm(x, "rg_a", t2);
    for (let i = 0; i < 4; i++) await cron(x);
    expect(await apiStatus(x, cookies.cX2)).toBe(200);
  });
  it("R3: Auth unavailable keeps the gate closed (restore_gate_blocked) and it resumes when Auth returns", async () => {
    const l = logs();
    const { x, t2, cookies } = await restored();
    x.env.LIFECYCLE_RESTORE_GATE = "rg_b"; arm(x, "rg_b", t2);
    x.auth.mode = "down";
    await cron(x); await cron(x);
    expect(gateRow(x, "rg_b")).toMatchObject({ phase: "S", cursor: "" });
    expect(logged(l)).toContain("restore_gate_blocked auth_unavailable");
    expect(await apiStatus(x, cookies.cX2)).toBe(503);
    expect(x.rows("SELECT 1 FROM sessions")).toHaveLength(4); // nothing was deleted on a guess
    x.auth.mode = "ok";
    for (let i = 0; i < 4; i++) await cron(x);
    expect(await apiStatus(x, cookies.cX2)).toBe(200);
  });
  it("R3b: a garbled answer from Auth fails closed too, and a rejected client is auth_rejected", async () => {
    const l = logs();
    const { x, t2 } = await restored();
    x.env.LIFECYCLE_RESTORE_GATE = "rg_c"; arm(x, "rg_c", t2);
    const real = x.deps.fetchFn;
    x.deps.fetchFn = (async (u: string, i?: RequestInit) => String(u).includes("subject-status") ? new Response(JSON.stringify({ gone: "no" })) : real(u, i)) as typeof real;
    await cron(x);
    expect(logged(l)).toContain("restore_gate_blocked shape");
    x.deps.fetchFn = real; x.auth.recipient = "none";
    await cron(x);
    expect(logged(l)).toContain("restore_gate_blocked auth_rejected");
    expect(gateRow(x, "rg_c").phase).toBe("S");
  });
  it("R4: a stale DONE row of an old gate id does not open a new id; the positive result is cached for 30 s only", async () => {
    const x = world();
    x.sql.prepare("INSERT INTO lifecycle_state (k, v) VALUES ('restore_gate:rg_old', ?)").run(JSON.stringify({ phase: "done", cursor: "", restored_to: 1 }));
    x.env.LIFECYCLE_RESTORE_GATE = "rg_new";
    expect(await restoreGateOpen(x.env, x.deps)).toBe(false);
    x.env.LIFECYCLE_RESTORE_GATE = "rg_old";
    expect(await restoreGateOpen(x.env, x.deps)).toBe(true);
    const reads = vi.spyOn(x.db, "first");
    expect(await restoreGateOpen(x.env, x.deps)).toBe(true);
    expect(reads).not.toHaveBeenCalled(); // cached
    x.w.now += 31_000;
    expect(await restoreGateOpen(x.env, x.deps)).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(await restoreGateOpen({ ...x.env, LIFECYCLE_RESTORE_GATE: "" } as Env, x.deps)).toBe(true); // no gate var: open
    x.deps.getDb = () => ({ ...x.db, first: async () => { throw new Error("d1"); } });
    x.w.now += 60_000;
    x.env.LIFECYCLE_RESTORE_GATE = "rg_other";
    expect(await restoreGateOpen({ ...x.env } as Env, x.deps)).toBe(false); // D1 down: closed
  });
  it("a corrupt state row keeps the gate closed and logs restore_gate_bad_state", async () => {
    const l = logs();
    const x = world({ LIFECYCLE_RESTORE_GATE: "rg_d" });
    x.sql.prepare("INSERT INTO lifecycle_state (k, v) VALUES ('restore_gate:rg_d', 'not json')").run();
    await cron(x);
    expect(logged(l)).toContain("restore_gate_bad_state");
    expect(await restoreGateOpen(x.env, x.deps)).toBe(false);
  });
  it("the gate pages: 250 sessions are walked in pages of 100 over several runs, at most 6 Auth calls per run", async () => {
    const x = world();
    x.seedUser(U);
    const ids = Array.from({ length: 650 }, (_, i) => `${String(i).padStart(64, "0")}`);
    for (const id of ids) x.seedSession(id, U, T0);
    x.env.LIFECYCLE_RESTORE_GATE = "rg_e"; arm(x, "rg_e", T0 - 1);
    x.auth.revokeAll(U, S(T0)); // every one of them is dead
    await cron(x);
    expect(x.auth.calls.restore).toBe(6); // GATE_PAGES
    expect(x.rows("SELECT 1 FROM sessions")).toHaveLength(50);
    await cron(x); await cron(x);
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    expect(gateRow(x, "rg_e").phase).toBe("done");
  });
});

describe("R6 / O1: historical deletions are denied, never content-purged by the gate", () => {
  it("R6: a gone sub without a tombstone loses sessions and push but is NOT added to erased_subjects; a later reapply leaves its messages untouched", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "0" });
    x.seedUser(H); x.seedUser(U);
    x.seedSession("h1", H, T0); x.sql.prepare("INSERT INTO push_subscriptions (endpoint, user_id, created_at) VALUES ('ep-h', ?, ?)").run(H, T0);
    x.seedSession("u1", U, T0);
    x.seedChat("room", "group", [[H, "member", 1], [BOB, "owner", 1]], BOB);
    x.auth.gone.add(H); // historical (pre-WP3): no tombstone at Auth
    x.env.LIFECYCLE_RESTORE_GATE = "rg_f"; arm(x, "rg_f", T0);
    for (let i = 0; i < 3; i++) await cron(x);
    expect(gateRow(x, "rg_f")).toMatchObject({ phase: "done", denied_subs: 2, repurged_subs: 0 }); // counted per page that names it (sessions phase, users phase)
    expect(x.rows("SELECT id FROM sessions").map((r) => r.id)).toEqual(["u1"]);
    expect(x.rows("SELECT 1 FROM push_subscriptions")).toEqual([]);
    expect(x.rows("SELECT 1 FROM erased_subjects")).toEqual([]);
    expect(x.rows("SELECT 1 FROM lifecycle_jobs WHERE kind = 'purge'")).toEqual([]);
    // a restored conversation DO is re-applied: only erased_subjects drive it, so H's messages stay
    x.sql.prepare("INSERT INTO lifecycle_jobs (id, kind, chat_id, phase, created_at, updated_at) VALUES ('ra', 'reapply', 'room', 'A', 1, 1)").run();
    await runJobs(x.env, x.deps, 20);
    expect(x.w.doCalls.filter((c) => c.startsWith("conv.eraseUser"))).toEqual([]);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs WHERE id = 'ra'")[0]!.done_at).not.toBeNull();
  });
  it("O1: with LIFECYCLE_RECONCILE 0 the gate content-purges only subs tombstoned AFTER the restore point", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "0" });
    x.seedUser(H); x.seedUser(W);
    x.seedSession("h1", H, T0); x.seedSession("w1", W, T0);
    x.auth.gone.add(H);
    x.auth.deleteAccount(W, S(T0) + 100); // after R
    x.env.LIFECYCLE_RESTORE_GATE = "rg_g"; arm(x, "rg_g", T0);
    for (let i = 0; i < 3; i++) await cron(x);
    expect(x.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: W }]);
    // a tombstone AT OR BEFORE R is already part of the restored state: denial only
    const y = world({ LIFECYCLE_RECONCILE: "0" });
    y.seedUser(W); y.seedSession("w1", W, T0);
    y.auth.deleteAccount(W, S(T0) - 5);
    y.env.LIFECYCLE_RESTORE_GATE = "rg_h"; arm(y, "rg_h", T0);
    for (let i = 0; i < 3; i++) await cron(y);
    expect(y.rows("SELECT 1 FROM erased_subjects")).toEqual([]);
    expect(y.rows("SELECT 1 FROM sessions")).toEqual([]);
  });
  it("E: an erased sub whose rows came back with the restored data is purged again (moved here from reconcile)", async () => {
    const x = world();
    x.seedUser(U); x.seedSession("u1", U, T0); x.seedChat("c", "group", [[U, "member", 1], [BOB, "owner", 1]], BOB);
    x.sql.prepare("INSERT INTO erased_subjects VALUES (?, ?, 'event')").run(U, T0);
    x.env.LIFECYCLE_RESTORE_GATE = "rg_i"; arm(x, "rg_i", T0);
    x.auth.gone.add(U); x.auth.deletedAt.set(U, 1);
    for (let i = 0; i < 3; i++) await cron(x);
    expect(x.rows("SELECT 1 FROM users WHERE id = ?", U)).toEqual([]);
    expect(x.rows("SELECT 1 FROM sessions")).toEqual([]);
    expect(x.rows("SELECT 1 FROM chat_members WHERE user_id = ?", U)).toEqual([]);
    expect(gateRow(x, "rg_i").phase).toBe("done");
  });
  it("E pages by erased sub: more than 50 resurrected subs take several pages", async () => {
    const x = world();
    for (let i = 0; i < 60; i++) { const s = `acct_e${String(i).padStart(11, "0")}`; x.sql.prepare("INSERT INTO erased_subjects VALUES (?, ?, 'event')").run(s, T0); x.seedUser(s); }
    x.env.LIFECYCLE_RESTORE_GATE = "rg_j"; arm(x, "rg_j", T0);
    await cron(x);
    expect(gateRow(x, "rg_j")).toMatchObject({ phase: "done", repurged_subs: 60 });
    expect(x.rows("SELECT 1 FROM users")).toEqual([]);
  });
});

describe("orphan dry run writes nothing (O1)", () => {
  it("LIFECYCLE_ORPHAN_CLEANUP=dry only counts: the DO is asked with dryRun and a failing room becomes an item", async () => {
    const l = logs();
    const x = world({ LIFECYCLE_ORPHAN_CLEANUP: "dry" });
    x.seedUser(U); x.seedChat("a", "group", [[BOB, "owner", 1]], BOB); x.seedChat("b", "group", [[BOB, "owner", 1]], BOB);
    x.w.doFail = (lbl) => lbl.startsWith("conv.eraseUser:a:") && !lbl.includes("dryRun");
    await purge(x, U);
    await runJobs(x.env, x.deps, 20);
    expect(x.w.doCalls.filter((c) => c.includes("conv.eraseUser:a:") || c.includes("conv.eraseUser:b:"))).toHaveLength(2);
    expect(logged(l).some((m) => m.startsWith("orphan_dry chats=2"))).toBe(true);
    expect(x.rows("SELECT 1 FROM erased_subjects")).toHaveLength(1);
  });
});

describe("misc guards", () => {
  it("scheduledLifecycle prunes finished items of deleted jobs and expired outbox rows without the receiver flag", async () => {
    const x = world({ LIFECYCLE_RECEIVER: "0" });
    x.sql.prepare("INSERT INTO lifecycle_job_items (job_id, chat_id, op, next_attempt_at) VALUES ('gone', 'c', 'wipe', 1)").run();
    await cron(x);
    expect(x.rows("SELECT 1 FROM lifecycle_job_items")).toEqual([]);
  });
  it("a failed hourly health ping logs health_failed and does not block the rest of the cron", async () => {
    const x = world();
    const l = logs();
    x.seedUser(U);
    await purge(x, U);
    await cron(x); // let the purge finish first
    x.auth.mode = "down";
    await scheduledLifecycle(x.env, x.deps, HOUR);
    expect(logged(l)).toContain("health_failed 503");
    expect(x.rows("SELECT done_at FROM lifecycle_jobs WHERE kind = 'purge'")[0]!.done_at).not.toBeNull();
  });
  it("unrelated users are untouched by the gate when Auth reports nothing", async () => {
    const x = world();
    x.seedUser(CAROL); x.seedSession("c1", CAROL, T0);
    x.env.LIFECYCLE_RESTORE_GATE = "rg_k"; arm(x, "rg_k", T0);
    await cron(x);
    expect(x.rows("SELECT id FROM sessions")).toEqual([{ id: "c1" }]);
    expect(gateRow(x, "rg_k")).toMatchObject({ phase: "done", checked: 2, sessions_deleted: 0 });
  });
});

describe("review fixes", () => {
  it("R1 variant: an account deleted after R with users + membership rows but NO session or push row is re-purged by the users phase", async () => {
    const x = world({ LIFECYCLE_RECONCILE: "0" });
    x.seedUser(W); x.seedUser(BOB); // restored data: W's rows are back, nothing in sessions or push_subscriptions
    x.seedChat("room", "group", [[W, "owner", 1], [BOB, "member", 2]], W);
    x.auth.deleteAccount(W, S(T0) + 100); // deleted AFTER the restore point
    x.env.LIFECYCLE_RESTORE_GATE = "rg_u"; arm(x, "rg_u", T0);
    for (let i = 0; i < 4 && gateRow(x, "rg_u").phase !== "done"; i++) await cron(x);
    expect(gateRow(x, "rg_u")).toMatchObject({ phase: "done", repurged_subs: 1 });
    expect(x.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: W }]);
    expect(x.rows("SELECT 1 FROM users WHERE id = ?", W)).toEqual([]); // the username no longer resolves
    expect(x.rows("SELECT 1 FROM chat_members WHERE user_id = ?", W)).toEqual([]); // the purge job ran
    expect(await addMember(x.db, "room", BOB, W, T0)).toEqual({ ok: false, error: "user_not_found" });
    expect(x.rows("SELECT 1 FROM users WHERE id = ?", BOB)).toHaveLength(1); // the live user is untouched
    expect(await apiStatus(x, await x.login(BOB, "bb"))).toBe(200);
  });
  it("the users phase pages by id (250 users = 3 pages) and counts Auth calls against the gate bucket", async () => {
    const x = world();
    for (let i = 0; i < 250; i++) x.seedUser(`acct_u${String(i).padStart(11, "0")}`);
    x.env.LIFECYCLE_RESTORE_GATE = "rg_v"; arm(x, "rg_v", T0);
    await cron(x); await cron(x); // empty S and P, 3 user pages and the empty page that ends U use the 6 pages of run one
    expect(gateRow(x, "rg_v")).toMatchObject({ phase: "done", checked: 250 });
    expect(x.auth.calls.restore).toBe(3);
  });
  it("persists the gate's failure counter when Auth is unavailable", async () => {
    logs();
    const x = world();
    x.seedUser(U); x.seedSession("s", U, T0);
    x.env.LIFECYCLE_RESTORE_GATE = "rg_w"; arm(x, "rg_w", T0);
    x.auth.mode = "down";
    await cron(x); await cron(x);
    expect(gateRow(x, "rg_w")).toMatchObject({ phase: "S", failures: 2 });
  });
  it("budget: a purge of 40 chats never spends more than 50 units (D1 queries + DO calls) in one run and still completes", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB);
    for (let i = 0; i < 40; i++) x.seedChat(`c${String(i).padStart(2, "0")}`, "group", [[U, "owner", 1], [BOB, "member", 2]], U);
    let q = 0;
    const base = x.db;
    x.deps.getDb = () => ({ all: (a, b) => (q++, base.all(a, b)), first: (a, b) => (q++, base.first(a, b)), run: (a, b) => (q++, base.run(a, b)), batch: (s) => (q++, base.batch!(s)) });
    x.sql.prepare("INSERT INTO erased_subjects VALUES (?, ?, 'event')").run(U, T0);
    x.sql.prepare("INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at) VALUES ('p', 'purge', ?, 'A2', 1, 1)").run(U);
    const peak: number[] = [];
    for (let i = 0; i < 30 && x.rows("SELECT 1 FROM lifecycle_jobs WHERE done_at IS NULL").length; i++) {
      q = 0; const d0 = x.w.doCalls.length;
      await scheduledLifecycle(x.env, x.deps, 1);
      peak.push(q + (x.w.doCalls.length - d0));
      x.w.now += 6 * 60_000;
    }
    expect(Math.max(...peak)).toBeLessThanOrEqual(50);
    expect(peak.length).toBeGreaterThan(2); // it really needed several runs
    expect(x.rows("SELECT 1 FROM chat_members WHERE user_id = ?", U)).toEqual([]);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs WHERE id = 'p'")[0]!.done_at).not.toBeNull();
  });
  it("budget exhaustion ('Too many subrequests') is not a failed attempt: no item, no attempt counted, the job resumes", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB);
    for (const c of ["c1", "c2"]) x.seedChat(c, "group", [[U, "owner", 1], [BOB, "member", 2]], U);
    let thrown = 0;
    const real = x.deps.getDb();
    x.deps.getDb = () => ({ ...real, batch: async (st) => { if (thrown++ === 0 && st.some((s) => s.sql.includes("DELETE FROM chat_members"))) throw new Error("Too many subrequests by single Worker invocation."); return real.batch!(st); } });
    await purge(x, U);
    expect(x.rows("SELECT 1 FROM lifecycle_job_items")).toEqual([]);
    expect(x.rows("SELECT attempts, parked_at FROM lifecycle_jobs")).toEqual([{ attempts: 0, parked_at: null }]);
    await runJobs(x.env, x.deps, 30);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).not.toBeNull();
  });
  it("a limit error from a DO call is the same: not an attempt", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB); x.seedChat("c1", "group", [[U, "owner", 1], [BOB, "member", 2]], U);
    const orig = x.w.doFail;
    let n = 0;
    const real = x.deps.getDb();
    x.env.CONVERSATION = { idFromName: (i: string) => i, get: () => ({ eraseUser: async () => { if (n++ === 0) throw new Error("Too many subrequests"); return { messages: 0, reactions: 0, dedupe: 0 }; }, revalidateUser: async () => 0 }) } as never;
    x.deps.getDb = () => real;
    await purge(x, U);
    expect(x.rows("SELECT 1 FROM lifecycle_job_items")).toEqual([]);
    await runJobs(x.env, x.deps, 30);
    expect(x.rows("SELECT done_at FROM lifecycle_jobs")[0]!.done_at).not.toBeNull();
    expect(orig).toBeUndefined();
  });
  it("job-level attempts are reset when the job makes progress", async () => {
    const x = world();
    x.seedUser(U); x.seedChat("c1", "group", [[U, "owner", 1], [BOB, "member", 2]], U);
    x.sql.prepare("INSERT INTO lifecycle_jobs (id, kind, sub, phase, attempts, created_at, updated_at) VALUES ('rv', 'revoke', ?, 'A', 7, 1, 1)").run(U);
    await runJobs(x.env, x.deps, 30);
    expect(x.rows("SELECT attempts, done_at IS NOT NULL AS d FROM lifecycle_jobs WHERE id = 'rv'")).toEqual([{ attempts: 0, d: 1 }]);
  });
  it("a DM reopen whose chat keeps vanishing never returns a deleted chat id", async () => {
    const x = world();
    x.seedUser(U); x.seedUser(BOB);
    const ghost: DbClient = { ...x.db, first: async (q, p) => (q.includes("direct_key") ? { id: "ghost" } : x.db.first(q, p)) };
    await expect(createOrGetDirect(ghost, U, BOB, T0)).rejects.toBeInstanceOf(UserErasedError);
  });
});
