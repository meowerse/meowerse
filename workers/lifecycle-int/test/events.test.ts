import { afterEach, describe, expect, test } from "vitest";
import { makeWorld, type World, CID, MW, DAY } from "../src/world";

const ALICE = "acct_alice0000001";
const BOB = "acct_bob000000002";
let w: World;
afterEach(async () => { await w?.close(); });

const logoutOut = (cookie: string) => w.mwCall("/auth/logout", { method: "POST", cookie, body: {} });

// H2: relying-party logout report. Both lifecycle flags are 0: this path is always on.
describe("H2 local logout -> outbox -> cron -> Auth rp_session_revocations", () => {
  test("the report reaches Auth and a 401 (recipient row removed) keeps the row until it works", async () => {
    w = await makeWorld({ recipient: "pending" });
    await w.account(ALICE, "alice", "alice-password-1");
    const { cookie } = await w.signIn((await w.authSession(ALICE)).raw);
    const hash = await w.sessionHash(cookie!);
    expect((await logoutOut(cookie!)).status).toBeLessThan(300);
    expect(w.nM("sessions WHERE user_id = ?", ALICE)).toBe(0);
    expect(w.rows("SELECT session_id, sent_at FROM rp_logout_outbox")).toEqual([{ session_id: hash, sent_at: null }]);

    // Recipient row removed at Auth: 401, the row is kept (attempts + 1), nothing is recorded.
    await w.raw.execute("DELETE FROM lifecycle_recipients");
    await w.crons.mw();
    expect(w.rows("SELECT sent_at, attempts FROM rp_logout_outbox")).toEqual([{ sent_at: null, attempts: 1 }]);
    expect(await w.nA("rp_session_revocations")).toBe(0);

    // Registered again (pending is enough): the next cron delivers it, in the same hash Meowsenger stored.
    await w.registerMeowsenger("pending");
    await w.crons.mw();
    expect(await w.q("SELECT client_id, session_id FROM rp_session_revocations")).toEqual([{ client_id: CID, session_id: hash }]);
    expect(w.rows("SELECT sent_at FROM rp_logout_outbox")[0]!.sent_at).toBe(w.w.now);
    // Flags 0: no event was produced anywhere.
    expect(await w.nA("lifecycle_outbox")).toBe(0);
    expect(w.nM("lifecycle_jobs")).toBe(0);
  });

  test("a second cron run sends nothing again (idempotent)", async () => {
    w = await makeWorld({ recipient: "pending" });
    await w.account(ALICE, "alice", "alice-password-1");
    const { cookie } = await w.signIn((await w.authSession(ALICE)).raw);
    await logoutOut(cookie!);
    await w.crons.mw();
    const before = w.w.hosts.length;
    await w.crons.mw();
    expect(w.w.hosts.length).toBe(before);
    expect(await w.nA("rp_session_revocations")).toBe(1);
  });
});

const on = { authFlags: { LIFECYCLE_EVENTS: "1" }, mwFlags: { LIFECYCLE_RECEIVER: "1" } } as const;

// H3: revocation checkpoint + back-channel logout, recipient verification.
describe("H3 events on: recipient verification, checkpoint, back-channel logout", () => {
  test("a pending recipient is verified by the signed echo through the real receiver", async () => {
    w = await makeWorld({ ...on, recipient: "pending" });
    expect(await w.q("SELECT status FROM lifecycle_recipients")).toEqual([{ status: "pending" }]);
    await w.crons.authLifecycle(); // drain runs BEFORE verifyRecipients: the first run only enqueues the verification event
    expect(await w.q("SELECT status FROM lifecycle_recipients")).toEqual([{ status: "pending" }]);
    expect(await w.nA("lifecycle_outbox WHERE kind = 'verify' AND state = 'pending'")).toBe(1);
    await w.crons.authLifecycle();
    expect(await w.q("SELECT status FROM lifecycle_recipients")).toEqual([{ status: "verified" }]);
  });

  test("password change: checkpoint at Auth, BCL delivered, sessions <= toe+60s deleted, a later one kept", async () => {
    w = await makeWorld({ ...on, recipient: "pending" });
    await w.crons.verifyRecipient();
    await w.account(ALICE, "alice", "alice-password-1");
    const old1 = (await w.signIn((await w.authSession(ALICE)).raw)).cookie!;
    w.advance(30_000);
    const authSess = await w.authSession(ALICE);
    const old2 = (await w.signIn(authSess.raw)).cookie!;
    expect(w.nM("sessions WHERE user_id = ?", ALICE)).toBe(2);

    // The receiver is unreachable while Alice changes her password, so the BCL is delayed.
    w.w.bridgeDown = (u) => (u.startsWith(MW + "/oidc/") ? new Response("busy", { status: 503 }) : undefined);
    const toe = w.nowS();
    const pw = await w.authCall("/api/account/password", { sess: authSess.raw, body: { csrf: authSess.csrf, current_password: "alice-password-1", new_password: "another-password-9" }, ctx: true });
    await w.flush();
    expect(pw.status).toBe(200);
    expect(await w.q("SELECT revoked_before FROM account_revocations WHERE account_id = ?", [ALICE])).toEqual([{ revoked_before: toe }]); // checkpoint, same batch
    expect(await w.nA("lifecycle_outbox WHERE kind = 'logout' AND state = 'pending'")).toBe(1);
    expect(w.nM("sessions WHERE user_id = ?", ALICE)).toBe(2); // not delivered yet

    // She signs in again 90 s later (after toe + 60 s) with the fresh Auth session the password change minted.
    w.advance(90_000);
    const fresh = /__Host-mw_sess=([^;]+)/.exec(pw.headers.get("Set-Cookie")!)![1]!;
    const later = (await w.signIn(fresh)).cookie!;
    expect(later).toBeTruthy();

    // The receiver is back: the outbox retry delivers, once backoff has passed.
    w.w.bridgeDown = null;
    w.advance(10 * 60_000);
    await w.crons.authLifecycle();
    expect(await w.nA("lifecycle_outbox WHERE kind = 'logout' AND state = 'delivered'")).toBe(1);
    expect(w.nM("lifecycle_inbox WHERE kind = 'logout'")).toBe(1);
    expect(await w.authed(old1)).toBe(false);
    expect(await w.authed(old2)).toBe(false);
    expect(await w.authed(later)).toBe(true);
    expect(w.rows("SELECT done_at FROM lifecycle_jobs WHERE kind = 'revoke'").every((j) => j.done_at !== null)).toBe(true);
  });

  test("sign out everywhere through the real handler writes the checkpoint with events off too", async () => {
    w = await makeWorld({ recipient: "pending" });
    await w.account(ALICE, "alice", "alice-password-1");
    const s = await w.authSession(ALICE);
    const r = await w.authCall("/api/account/sessions/revoke-all", { sess: s.raw, body: { csrf: s.csrf } });
    expect(r.status).toBe(200);
    expect(await w.nA("account_revocations WHERE account_id = ?", [ALICE])).toBe(1);
    expect(await w.nA("lifecycle_outbox")).toBe(0);
  });
});

// H3b: receiver 503 -> Auth keeps the event, backs off, retries the same jti, receiver dedupes.
describe("H3b failed delivery -> 503 retry -> one delivery", () => {
  test("Meowsenger D1 failure answers 503; Auth retries after backoff with the same event_id and the purge completes once", async () => {
    w = await makeWorld({ ...on, recipient: "pending" });
    await w.crons.verifyRecipient();
    await w.account(ALICE, "alice", "alice-password-1");
    await w.seedUser(ALICE);
    // The receiver's D1 batch fails while Auth's fast-path drain posts the purge event.
    w.mwState.failBatchAt = w.mwState.batches + 1;
    expect((await w.deleteAccount(ALICE, "alice")).status).toBe(200);
    const pending = await w.q("SELECT event_id, state, attempts, last_status, last_error, next_attempt_at, deadline_at FROM lifecycle_outbox WHERE kind = 'purge'");
    expect(pending).toMatchObject([{ state: "pending", attempts: 1, last_status: 503, last_error: "http_503" }]);
    const id = String(pending[0]!.event_id);
    const failedAtS = Math.floor(w.w.now / 1000);
    expect(Number(pending[0]!.next_attempt_at)).toBe(failedAtS + 45); // 60 s base jittered with random()=0.5, attempts=0
    expect(w.nM("erased_subjects")).toBe(0);
    expect(w.nM("lifecycle_jobs")).toBe(0);
    // Not due yet: the cron claims nothing and the event is untouched.
    w.advance(44_000);
    await w.crons.authLifecycle();
    expect(await w.q("SELECT state, attempts FROM lifecycle_outbox WHERE event_id = ?", [id])).toEqual([{ state: "pending", attempts: 1 }]);
    // Due: the same event_id is delivered; Meowsenger records it and completes the purge job.
    w.advance(2_000);
    await w.crons.authLifecycle();
    expect(await w.q("SELECT state, attempts, last_error FROM lifecycle_outbox WHERE event_id = ?", [id])).toEqual([{ state: "delivered", attempts: 1, last_error: null }]);
    expect(w.rows("SELECT jti FROM lifecycle_inbox WHERE kind = 'purge'")).toEqual([{ jti: id }]);
    expect(w.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: ALICE }]);
    const jobsBefore = w.rows("SELECT id FROM lifecycle_jobs WHERE kind = 'purge'");
    expect(jobsBefore).toHaveLength(1);
    expect(String(jobsBefore[0]!.id)).toMatch(/^job_[A-Za-z0-9_-]{22}$/); // generated randomId, not synthetic job_<32 hex>
    await w.crons.mw();
    const jobs = w.rows("SELECT done_at FROM lifecycle_jobs WHERE kind = 'purge'");
    expect(jobs).toHaveLength(1);
    expect(jobs.every((j) => j.done_at !== null)).toBe(true);
    expect(w.nM("lifecycle_job_items")).toBe(0);

    // Lost-completion retry: Auth re-delivers the already-successful event_id with the same jti.
    await w.raw.execute({ sql: "UPDATE lifecycle_outbox SET state = 'pending', delivered_at = NULL, lease_owner = NULL, lease_until = NULL, next_attempt_at = ? WHERE event_id = ?", args: [w.nowS(), id] });
    await w.crons.authLifecycle();
    expect(await w.q("SELECT state, attempts FROM lifecycle_outbox WHERE event_id = ?", [id])).toEqual([{ state: "delivered", attempts: 1 }]);
    expect(w.rows("SELECT jti FROM lifecycle_inbox WHERE kind = 'purge'")).toEqual([{ jti: id }]);
    expect(w.rows("SELECT id FROM lifecycle_jobs WHERE kind = 'purge'")).toEqual(jobsBefore);
    expect(w.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: ALICE }]);
  });
});

// H4: account delete -> erasure enforcement.
describe("H4 account delete", () => {
  test("events 0: tombstone + checkpoint at Auth, no event; Meowsenger learns it only from subject-status", async () => {
    w = await makeWorld({ recipient: "pending" });
    await w.account(ALICE, "alice", "alice-password-1");
    await w.seedUser(ALICE);
    expect((await w.deleteAccount(ALICE, "alice")).status).toBe(200);
    expect(await w.nA("accounts WHERE id = ?", [ALICE])).toBe(0);
    expect(await w.nA("account_tombstones WHERE account_id = ?", [ALICE])).toBe(1);
    expect(await w.nA("account_revocations WHERE account_id = ?", [ALICE])).toBe(1);
    expect(await w.nA("lifecycle_outbox")).toBe(0);
    expect(w.nM("erased_subjects")).toBe(0);
    // The real Auth answers Meowsenger's restore-style status call with the tombstone.
    const res = await w.mwDeps.fetchFn(`${w.mwEnv.OIDC_ISSUER}/lifecycle/subject-status`, {
      method: "POST", headers: { Authorization: "Basic " + btoa(`${CID}:mws_harness_secret`), "Content-Type": "application/json" }, body: JSON.stringify({ subs: [ALICE] }),
    });
    const body = (await res.json()) as { gone: string[]; deleted_at: Record<string, number> };
    expect(body.gone).toEqual([ALICE]);
    expect(body.deleted_at[ALICE]).toBe(w.nowS());
  });

  test("events 1: purge delivered -> job done -> data gone, erasure recorded, DO erase called per room, login refused", async () => {
    w = await makeWorld({ ...on, recipient: "pending" });
    await w.crons.verifyRecipient();
    await w.account(ALICE, "alice", "alice-password-1");
    await w.account(BOB, "bob", "bob-password-123");
    const aliceAuth = await w.authSession(ALICE);
    const { cookie } = await w.signIn(aliceAuth.raw);
    await w.seedUser(BOB);
    w.seedChat("chat_group", "group", [[ALICE, "owner"], [BOB, "member"]]);
    w.seedChat("chat_solo", "group", [[ALICE, "owner"]]);
    w.sql.prepare("INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES ('https://push.test/a', ?, 'p', 'a', ?)").run(ALICE, w.w.now);

    expect((await w.deleteAccount(ALICE, "alice")).status).toBe(200);
    expect(await w.nA("lifecycle_outbox WHERE kind = 'purge' AND state = 'delivered'")).toBe(1); // the fast-path drain ran
    expect(w.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: ALICE }]);
    expect(w.nM("sessions WHERE user_id = ?", ALICE)).toBe(0);
    expect(w.nM("push_subscriptions WHERE user_id = ?", ALICE)).toBe(0);
    expect(w.nM("users WHERE id = ?", ALICE)).toBe(0);
    expect(w.nM("chat_members WHERE user_id = ?", ALICE)).toBe(0);
    expect(w.nM("users WHERE id = ?", BOB)).toBe(1); // nobody else is touched
    expect(w.nM("chat_members WHERE user_id = ?", BOB)).toBe(1);
    await w.crons.mw(); // the job cron finishes whatever the inline run left
    expect(w.rows("SELECT done_at FROM lifecycle_jobs WHERE kind = 'purge'").every((j) => j.done_at !== null)).toBe(true);
    expect(w.nM("lifecycle_job_items")).toBe(0);
    // Durable Objects: the surviving room is erased without a wipe (its other member keeps the conversation), the solo room is wiped.
    const calls = w.mwState.doCalls.filter((c) => c.startsWith("conv.eraseUser"));
    expect(calls.some((c) => c.includes("chat_group") && c.includes('"wipe":false'))).toBe(true);
    expect(calls.some((c) => c.includes("chat_solo"))).toBe(true);
    expect(calls.some((c) => c.includes("chat_group") && c.includes('"wipe":true'))).toBe(false);

    // The old Meowsenger cookie is dead, and the deleted account cannot sign in again (Auth refuses the authorize).
    expect(await w.authed(cookie!)).toBe(false);
    const again = await w.signIn(aliceAuth.raw);
    expect(again.cookie).toBeNull();
    expect(w.nM("sessions WHERE user_id = ?", ALICE)).toBe(0);
  });
});
