import { test, expect, vi, afterEach } from "vitest";
import { stack, receiver, T0, RECIPIENT, LOGOUT_URI, EVENTS_URI, ISS, type Stack } from "./lstack";
import { drainOutbox, verifyRecipients, checkAlerts, scheduledLifecycle, enqueueStmt, nextAttemptAt, uriAllowed, DEADLINE_SECONDS } from "../src/lifecycle";
import { runHousekeeping } from "../src/housekeeping";
import { verifyLogoutToken, verifySecurityEvent } from "../../../packages/auth-sdk/src/lifecycle";

afterEach(() => vi.restoreAllMocks());

/** Insert outbox rows directly (state of a stack where deletions/revocations already committed). */
async function seedRow(s: Stack, o: { kind?: "logout" | "purge" | "verify"; sub?: string; id?: string; created?: number } = {}) {
  const kind = o.kind ?? "logout";
  const id = o.id ?? "evt_" + [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const created = o.created ?? s.now();
  await s.raw.execute({
    sql: `INSERT INTO lifecycle_outbox (event_id, recipient, kind, sub, toe, next_attempt_at, deadline_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [id, RECIPIENT, kind, kind === "verify" ? "" : (o.sub ?? "acct_alice0001"), created, created, created + DEADLINE_SECONDS, created],
  });
  return id;
}
const row = async (s: Stack, id: string) => (await s.q("SELECT * FROM lifecycle_outbox WHERE event_id = ?", [id]))[0]!;
const drain = (s: Stack, o: { sub?: string; limit?: number } = {}) => drainOutbox(s.deps, s.env as never, o);

// ---- delivery shape (validated with the PR1 SDK validators) -----------------------------------------------------------------

test("logout delivery: form body logout_token, validated by verifyLogoutToken; the row completes as delivered", async () => {
  const s = await stack();
  await s.recipient();
  const r = receiver(s);
  const id = await seedRow(s, { kind: "logout" });
  expect(await drain(s)).toEqual({ claimed: 1, delivered: 1, failed: 0, dead: 0 });
  expect(s.sent).toHaveLength(1);
  const req = s.sent[0]!;
  expect(req.url).toBe(LOGOUT_URI);
  expect(req.init.method).toBe("POST");
  expect(req.init.redirect).toBe("manual");
  expect(req.init.signal).toBeInstanceOf(AbortSignal);
  expect(new Headers(req.init.headers).get("Content-Type")).toBe("application/x-www-form-urlencoded");
  const tok = new URLSearchParams(String(req.init.body)).get("logout_token")!;
  const v = await verifyLogoutToken(tok, s.verifyOpts());
  expect(v).toMatchObject({ sub: "acct_alice0001", jti: id, toe: T0, iat: T0 });
  expect(r.log[0]).toMatchObject({ kind: "logout", jti: id });
  expect(await row(s, id)).toMatchObject({ state: "delivered", delivered_at: T0, lease_owner: null, lease_until: null, last_status: 200, last_error: null, attempts: 0 });
});

test("purge delivery: application/secevent+jwt body validated by verifySecurityEvent; verify rows are sent as verify SETs", async () => {
  const s = await stack();
  await s.recipient({ status: "pending", verifyState: "v".repeat(43) });
  const r = receiver(s);
  const id = await seedRow(s, { kind: "purge" });
  const vid = await seedRow(s, { kind: "verify" });
  await drain(s); // purge is NOT sent to a pending recipient; the verify row is
  expect(r.log.map((l) => l.eventKind)).toEqual(["verify"]);
  expect(await row(s, id)).toMatchObject({ state: "pending", attempts: 1, last_error: "not_verified" });
  expect(await row(s, vid)).toMatchObject({ state: "delivered" });
  expect(await s.q("SELECT status, verify_state, verified_at FROM lifecycle_recipients")).toMatchObject([{ status: "verified", verify_state: null, verified_at: T0 }]);
  s.advance(3600);
  await drain(s);
  expect(new Headers(s.sent.at(-1)!.init.headers).get("Content-Type")).toBe("application/secevent+jwt");
  expect(new Headers(s.sent.at(-1)!.init.headers).get("Accept")).toBe("application/json");
  const ev = await verifySecurityEvent(String(s.sent.at(-1)!.init.body), s.verifyOpts());
  expect(ev).toEqual({ kind: "purge", sub: "acct_alice0001", jti: id, toe: T0 });
});

test("a 302 is a failure (redirect: manual), not followed", async () => {
  const s = await stack();
  await s.recipient();
  receiver(s, { mode: () => "redirect" });
  const id = await seedRow(s);
  expect(await drain(s)).toMatchObject({ claimed: 1, delivered: 0, failed: 1 });
  expect(await row(s, id)).toMatchObject({ state: "pending", attempts: 1, last_status: 302, last_error: "http_302" });
  expect(s.sent).toHaveLength(1);
});

test("RFC 8935 err code from a 400 body is kept (short code only); network and timeout errors have status 0", async () => {
  const s = await stack();
  await s.recipient();
  const mode: { v: "bad400" | "throw" } = { v: "bad400" };
  receiver(s, { mode: () => mode.v });
  const a = await seedRow(s);
  await drain(s);
  expect(await row(s, a)).toMatchObject({ last_status: 400, last_error: "invalid_key" });
  mode.v = "throw";
  s.advance(86400);
  await drain(s);
  expect(await row(s, a)).toMatchObject({ last_status: 0, last_error: "network", attempts: 2 });
  s.state.fetch = async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); };
  s.advance(86400);
  await drain(s);
  expect(await row(s, a)).toMatchObject({ last_error: "timeout" });
});

test("SSRF guard: a URI off the host allow-list, a non-https URI, or a disabled recipient is never fetched", async () => {
  for (const [uri, expectErr] of [["https://meowsenger.alxnko.dev/wrong", "uri_denied"], ["https://quiz-lc.alxnko.dev/oidc/backchannel-logout", "uri_denied"], ["https://evil.example/x", "uri_denied"], ["http://recv.example/x", "uri_denied"], ["not a url", "uri_denied"], [null, "uri_denied"]] as const) {
    const s = await stack();
    await s.recipient({ logout: uri });
    receiver(s);
    const id = await seedRow(s);
    await drain(s);
    expect(s.sent, String(uri)).toHaveLength(0);
    expect(await row(s, id)).toMatchObject({ state: "pending", last_error: expectErr });
  }
  const s = await stack();
  await s.recipient({ status: "disabled" });
  const id = await seedRow(s);
  await drain(s);
  expect(s.sent).toHaveLength(0);
  expect(await row(s, id)).toMatchObject({ last_error: "disabled" });
  expect(uriAllowed({ LIFECYCLE_RECIPIENT_HOSTS: "a.example, B.example" } as never, "https://b.example/p")).toBe(true);
  expect(uriAllowed({} as never, "https://b.example/p")).toBe(false);
  // a missing recipient row
  const s2 = await stack();
  const id2 = await seedRow(s2);
  await drain(s2);
  expect(await row(s2, id2)).toMatchObject({ last_error: "no_recipient" });
});

test("endpoint verification: the state echo is required; a catch-all 2xx does not verify", async () => {
  const s = await stack();
  await s.recipient({ status: "pending", verifyState: "v".repeat(43) });
  receiver(s, { echoState: false });
  await verifyRecipients(s.deps, s.env as never);
  await verifyRecipients(s.deps, s.env as never); // idempotent: still one pending verify row
  expect(await s.n("lifecycle_outbox WHERE kind = 'verify'")).toBe(1);
  await drain(s);
  expect(await s.q("SELECT status FROM lifecycle_recipients")).toMatchObject([{ status: "pending" }]);
  expect((await s.outbox())[0]).toMatchObject({ state: "pending", last_error: "bad_state", last_status: 202 });
  const ok = await stack();
  await ok.recipient({ status: "pending", verifyState: "v".repeat(43) });
  receiver(ok);
  await verifyRecipients(ok.deps, ok.env as never);
  await drain(ok);
  expect(await ok.q("SELECT status FROM lifecycle_recipients")).toMatchObject([{ status: "verified" }]);
  // a recipient without an events endpoint gets no verify row
  const none = await stack();
  await none.recipient({ status: "pending", events: null, verifyState: "v".repeat(43) });
  await verifyRecipients(none.deps, none.env as never);
  expect(await none.n("lifecycle_outbox")).toBe(0);
});

// ---- claim and lease ------------------------------------------------------------------------------------------------------

test("two concurrent drains claim disjoint sets: every row is delivered exactly once", async () => {
  const s = await stack();
  await s.recipient();
  const r = receiver(s);
  for (let i = 0; i < 8; i++) await seedRow(s, { sub: `acct_user00000${i}` });
  const [a, b] = await Promise.all([drain(s, { limit: 5 }), drain(s, { limit: 5 })]);
  expect(a.claimed + b.claimed).toBe(8);
  expect(a.delivered + b.delivered).toBe(8);
  expect(r.log).toHaveLength(8);
  expect(new Set(r.log.map((l) => l.jti)).size).toBe(8);
  expect([...r.effects.values()].every((n) => n === 1)).toBe(true);
});

test("a completion with a stolen lease changes 0 rows: the new holder finishes the row", async () => {
  const s = await stack();
  await s.recipient();
  const id = await seedRow(s);
  receiver(s);
  const inner = s.state.fetch;
  s.state.fetch = async (u, i) => {
    // while we are delivering, another drainer takes the (expired-looking) lease
    await s.raw.execute({ sql: "UPDATE lifecycle_outbox SET lease_owner = 'someone-else', lease_until = ? WHERE event_id = ?", args: [s.now() + 500, id] });
    return inner(u, i);
  };
  await drain(s);
  expect(await row(s, id)).toMatchObject({ state: "pending", lease_owner: "someone-else", delivered_at: null });
});

test("a crashed lease expires and the row is re-delivered with the SAME jti; attempts unchanged", async () => {
  const s = await stack();
  await s.recipient();
  const r = receiver(s);
  const id = await seedRow(s);
  await s.raw.execute({ sql: "UPDATE lifecycle_outbox SET lease_owner = 'dead-isolate', lease_until = ? WHERE event_id = ?", args: [s.now() + 120, id] });
  expect((await drain(s)).claimed).toBe(0); // lease still held
  s.advance(121);
  expect(await drain(s)).toMatchObject({ claimed: 1, delivered: 1 });
  expect(r.log.map((l) => l.jti)).toEqual([id]);
  expect((await row(s, id)).attempts).toBe(0);
});

test("a completion failure after the POST leaves the row pending; the retry re-delivers the same jti (receiver effect once)", async () => {
  const s = await stack();
  await s.recipient();
  const r = receiver(s);
  const id = await seedRow(s);
  let armed = true;
  s.ctl.fault = (kind, stmts) => { if (armed && kind === "batch" && stmts.some((x) => /state = 'delivered'/.test(x.sql))) { armed = false; throw new Error("db down at completion"); } };
  vi.spyOn(console, "error").mockImplementation(() => {});
  await drain(s);
  expect(await row(s, id)).toMatchObject({ state: "pending" }); // POST happened, completion lost
  expect(r.log).toHaveLength(1);
  s.advance(121);
  await drain(s);
  expect(r.log.map((l) => l.jti)).toEqual([id, id]); // same jti twice...
  expect(r.effects.get(id)).toBe(2); // (the SDK-validating fake counts deliveries; a real receiver dedupes by jti, see fault suite)
  expect(await row(s, id)).toMatchObject({ state: "delivered" });
});

// ---- backoff, deadline, dead ---------------------------------------------------------------------------------------------

test("nextAttemptAt: 60 s doubling to the 6 h cap, jittered into [d/2, d], never past the deadline", () => {
  expect(nextAttemptAt(1000, 0, 1e9, 0)).toBe(1030);
  expect(nextAttemptAt(1000, 0, 1e9, 0.999999)).toBe(1059);
  expect(nextAttemptAt(1000, 3, 1e9, 0)).toBe(1000 + 240);
  expect(nextAttemptAt(1000, 20, 1e9, 0)).toBe(1000 + 10800);
  expect(nextAttemptAt(1000, 20, 1e9, 1)).toBe(1000 + 21600);
  expect(nextAttemptAt(1000, 5, 1100, 0.5)).toBe(1100);
});

test("failure schedule: backs off with the seeded jitter, ONE attempt at the deadline, then dead; housekeeping never deletes it", async () => {
  const s = await stack({ seed: 7 });
  await s.recipient();
  receiver(s, { mode: () => "fail503" });
  const id = await seedRow(s);
  const deadline = T0 + DEADLINE_SECONDS;
  let attempts = 0;
  const at: number[] = [];
  while (s.now() <= deadline + 10) {
    const r = await row(s, id);
    if (r.state === "dead") break;
    s.setClock(Math.max(s.now(), Number(r.next_attempt_at)));
    await drain(s);
    attempts++;
    at.push(s.now());
    expect(attempts).toBeLessThan(60);
  }
  const final = await row(s, id);
  expect(final).toMatchObject({ state: "dead", last_status: 503, last_error: "http_503" });
  expect(at.at(-1)).toBe(deadline); // the last attempt is AT the deadline
  expect(Number(final.attempts)).toBeGreaterThan(30);
  expect(Number(final.attempts)).toBeLessThan(60); // ~7 d at a 6 h cap with d/2..d jitter: 40-50 attempts
  // dead rows are never touched by housekeeping, however old
  await runHousekeeping(s.db, deadline + 400 * 86400);
  expect((await row(s, id)).state).toBe("dead");
  // pending rows too
  const live = await seedRow(s, { created: deadline });
  await runHousekeeping(s.db, deadline + 400 * 86400);
  expect((await row(s, live)).state).toBe("pending");
});

test("housekeeping deletes delivered rows after 30 d and resolved rows after 37 d, tombstones after 400 d", async () => {
  const s = await stack();
  await s.recipient();
  const d = await seedRow(s, { created: T0 });
  const rz = await seedRow(s, { created: T0 });
  await s.raw.execute({ sql: "UPDATE lifecycle_outbox SET state = 'delivered', delivered_at = ? WHERE event_id = ?", args: [T0, d] });
  await s.raw.execute({ sql: "UPDATE lifecycle_outbox SET state = 'resolved' WHERE event_id = ?", args: [rz] });
  await s.raw.execute({ sql: "INSERT INTO account_tombstones (account_id, deleted_at) VALUES ('acct_gone00001', ?)", args: [T0] });
  await runHousekeeping(s.db, T0 + 29 * 86400);
  expect(await s.n("lifecycle_outbox")).toBe(2);
  await runHousekeeping(s.db, T0 + 31 * 86400);
  expect((await s.q("SELECT event_id FROM lifecycle_outbox")).map((x) => x.event_id)).toEqual([rz]);
  await runHousekeeping(s.db, T0 + 38 * 86400);
  expect(await s.n("lifecycle_outbox")).toBe(0);
  expect(await s.n("account_tombstones")).toBe(1);
  await runHousekeeping(s.db, T0 + 401 * 86400);
  expect(await s.n("account_tombstones")).toBe(0);
});

test("a poison row (no recipient / build failure) never blocks the other rows and dies at its deadline", async () => {
  const s = await stack();
  await s.recipient();
  const r = receiver(s);
  await s.raw.execute({ sql: "INSERT INTO lifecycle_outbox (event_id, recipient, kind, sub, toe, next_attempt_at, deadline_at, created_at) VALUES (?, 'mw_ghost', 'logout', 'acct_alice0001', ?, ?, ?, ?)", args: ["evt_" + "f".repeat(32), T0, T0, T0 + DEADLINE_SECONDS, T0] });
  const good = await seedRow(s);
  await drain(s);
  expect(await row(s, good)).toMatchObject({ state: "delivered" });
  expect(r.log).toHaveLength(1);
  expect(await row(s, "evt_" + "f".repeat(32))).toMatchObject({ state: "pending", last_error: "no_recipient" });
  // build failure: the signing keys are unusable for one run, rows back off and deliver once they are fixed
  const bad = await seedRow(s);
  const goodKeys = s.env.AUTH_SIGNING_KEYS!;
  s.env.AUTH_SIGNING_KEYS = "[]";
  await drain(s);
  expect(await row(s, bad)).toMatchObject({ state: "pending", last_error: "build_failed", attempts: 1 });
  s.env.AUTH_SIGNING_KEYS = goodKeys;
  s.advance(3600);
  await drain(s);
  expect(await row(s, bad)).toMatchObject({ state: "delivered" });
});

test("operator requeue of a dead row (runbook SQL) clears alert state, keeps other rows, and delivers", async () => {
  const realNow = Math.floor(Date.now() / 1000);
  const s = await stack({ seed: 4 });
  s.setClock(realNow);
  await s.recipient();
  receiver(s);
  const id = await seedRow(s);
  const other = await seedRow(s);
  await s.raw.execute({
    sql: "UPDATE lifecycle_outbox SET state = 'dead', attempts = 42, alerted_at = ?, escalated_at = ?, lease_owner = 'old', lease_until = ? WHERE event_id IN (?, ?)",
    args: [s.now(), s.now(), s.now() + 999, id, other],
  });
  // the runbook SQL requeues only the named dead row with a fresh 7-day window
  await s.raw.execute(
    `UPDATE lifecycle_outbox SET state='pending', attempts=0, next_attempt_at=unixepoch(), deadline_at=unixepoch()+604800, alerted_at=NULL, escalated_at=NULL, lease_owner=NULL, lease_until=NULL WHERE event_id='${id}' AND state='dead'`,
  );
  const requeued = await row(s, id);
  expect(requeued).toMatchObject({ state: "pending", attempts: 0, alerted_at: null, escalated_at: null, lease_owner: null, lease_until: null });
  expect(Number(requeued.deadline_at)).toBeGreaterThanOrEqual(realNow + 604800);
  expect(await row(s, other)).toMatchObject({ state: "dead", attempts: 42, escalated_at: realNow });
  s.setClock(Number(requeued.next_attempt_at) + 1);
  expect(await drain(s)).toMatchObject({ claimed: 1, delivered: 1 });
  expect(await row(s, id)).toMatchObject({ state: "delivered", attempts: 0, last_error: null });
  // requeue SQL is a no-op on a delivered row
  await s.raw.execute(
    `UPDATE lifecycle_outbox SET state='pending', attempts=0, next_attempt_at=unixepoch(), deadline_at=unixepoch()+604800, alerted_at=NULL, escalated_at=NULL WHERE event_id='${id}' AND state='dead'`,
  );
  expect(await row(s, id)).toMatchObject({ state: "delivered" });
});

// ---- flag off ------------------------------------------------------------------------------------------------------------------

test("LIFECYCLE_EVENTS off: no drain, no verification rows, no alerts; pending rows are untouched", async () => {
  const s = await stack({ lifecycle: false });
  await s.recipient({ status: "pending", verifyState: "v".repeat(43) });
  receiver(s);
  const id = await seedRow(s, { created: T0 - 3 * 86400 });
  expect(await drain(s)).toEqual({ claimed: 0, delivered: 0, failed: 0, dead: 0 });
  await verifyRecipients(s.deps, s.env as never);
  await checkAlerts(s.deps, s.env as never);
  await scheduledLifecycle(s.deps, s.env as never);
  expect(s.sent).toHaveLength(0);
  expect(await s.n("lifecycle_outbox")).toBe(1);
  expect(await row(s, id)).toMatchObject({ state: "pending", attempts: 0, alerted_at: null });
  // "true" is also ON
  const t = await stack({ lifecycle: false, env: { LIFECYCLE_EVENTS: "true" } });
  await t.recipient();
  receiver(t);
  await seedRow(t);
  expect((await drain(t)).delivered).toBe(1);
});

// ---- alerts ---------------------------------------------------------------------------------------------------------------------

test("24 h alert fires once per group; escalation repeats daily while dead; failed Telegram retries; log-only without a chat id; no sub in any text", async () => {
  const logs: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a) => void logs.push(a.join(" ")));
  vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
  const s = await stack({ env: { TELEGRAM_BOT_TOKEN: "123:tok", OPS_ALERT_CHAT_ID: "42" } });
  await s.recipient();
  const tg: string[] = [];
  let tgOk = false;
  const rcv = receiver(s, { mode: () => "fail503" });
  void rcv;
  const base = s.state.fetch;
  s.state.fetch = async (u, i) => {
    if (u.startsWith("https://api.telegram.org/bot123:tok/sendMessage")) {
      tg.push(String(i.body));
      return new Response("{}", { status: tgOk ? 200 : 500 });
    }
    return base(u, i);
  };
  const a = await seedRow(s, { sub: "acct_secretsub01" });
  const b = await seedRow(s, { sub: "acct_secretsub02" });
  await s.raw.execute("UPDATE lifecycle_outbox SET last_error = 'http_503'");
  s.advance(3600);
  await checkAlerts(s.deps, s.env as never);
  expect(tg).toHaveLength(0); // not yet 24 h
  s.advance(86400);
  await checkAlerts(s.deps, s.env as never);
  expect(tg).toHaveLength(1); // ONE message for the (recipient, kind) group of two rows
  expect(JSON.parse(tg[0]!)).toMatchObject({ chat_id: "42" });
  expect(JSON.parse(tg[0]!).text).toContain(`2 logout event(s) to ${RECIPIENT} undelivered for 25h (last: http_503)`);
  expect((await row(s, a)).alerted_at).toBeNull(); // the send failed (500): retried on the next run
  tgOk = true;
  await checkAlerts(s.deps, s.env as never);
  expect(tg).toHaveLength(2);
  expect((await row(s, a)).alerted_at).not.toBeNull();
  await checkAlerts(s.deps, s.env as never);
  expect(tg).toHaveLength(2); // exactly once per row group
  // dead rows escalate immediately, then daily
  await s.raw.execute("UPDATE lifecycle_outbox SET state = 'dead'");
  await checkAlerts(s.deps, s.env as never);
  expect(tg).toHaveLength(3);
  expect(JSON.parse(tg[2]!).text).toContain("ESCALATION: 2 logout event(s)");
  await checkAlerts(s.deps, s.env as never);
  expect(tg).toHaveLength(3);
  s.advance(86400);
  await checkAlerts(s.deps, s.env as never);
  expect(tg).toHaveLength(4);
  expect(b).toBeTruthy();
  // never a sub in an alert, a log line or a Telegram body (I8)
  expect(tg.join(" ") + logs.join(" ")).not.toMatch(/acct_/);
  // log-only when the chat id is empty: the row is still marked alerted
  const lo = await stack({ env: { TELEGRAM_BOT_TOKEN: "123:tok", OPS_ALERT_CHAT_ID: "" } });
  await lo.recipient();
  const x = await seedRow(lo);
  lo.advance(2 * 86400);
  await checkAlerts(lo.deps, lo.env as never);
  expect(lo.sent).toHaveLength(0);
  expect((await row(lo, x)).alerted_at).not.toBeNull();
  expect(logs.join("\n")).toContain(`lifecycle_alert undelivered logout ${RECIPIENT} n=1 age_h=48`);
});

test("alerts: at most 3 sends per run, the rest on the next run", async () => {
  const s = await stack({ env: { TELEGRAM_BOT_TOKEN: "t", OPS_ALERT_CHAT_ID: "1" } });
  await s.recipient();
  vi.spyOn(console, "error").mockImplementation(() => {});
  let sends = 0;
  s.state.fetch = async () => { sends++; return new Response("{}", { status: 200 }); };
  for (const kind of ["logout", "purge"] as const) {
    for (const rc of ["a", "b", "c"]) {
      await s.raw.execute({ sql: "INSERT INTO lifecycle_outbox (event_id, recipient, kind, sub, toe, next_attempt_at, deadline_at, created_at) VALUES (?, ?, ?, 'acct_alice0001', 1, 1, 9e9, ?)", args: ["evt_" + kind[0]!.repeat(31) + rc, "mw_" + rc, kind, T0 - 2 * 86400] });
    }
  }
  await checkAlerts(s.deps, s.env as never);
  expect(sends).toBe(3);
  await checkAlerts(s.deps, s.env as never);
  expect(sends).toBe(6);
});

test("scheduledLifecycle logs one counts-only line and drives drain + verify + alerts", async () => {
  const s = await stack();
  await s.recipient({ status: "pending", verifyState: "v".repeat(43) });
  receiver(s);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await scheduledLifecycle(s.deps, s.env as never); // run 1: creates the verify row (drain ran first and found nothing)
  await scheduledLifecycle(s.deps, s.env as never); // run 2: delivers it
  expect(log.mock.calls.map((c) => String(c[0]))[1]).toMatch(/^lifecycle_drain claimed=1 delivered=1 failed=0 dead=0 ms=\d+$/);
  expect(await s.q("SELECT status FROM lifecycle_recipients")).toMatchObject([{ status: "verified" }]);
});

test("enqueueStmt: pure builder, kind picks the subscription column, guard is ANDed in", () => {
  const l = enqueueStmt("logout", "acct_x", 5);
  expect(l.sql).toContain("r.logout_uri IS NOT NULL");
  expect(enqueueStmt("purge", "acct_x", 5).sql).toContain("r.events_uri IS NOT NULL");
  const g = enqueueStmt("logout", "acct_x", 5, { sql: "1 = ?", args: [1] });
  expect(g.sql).toContain("AND 1 = ?");
  expect(g.args.at(-1)).toBe(1);
  expect(ISS).toBe("https://iss");
  expect(EVENTS_URI).toContain("security-events");
});

test("a client disabled after enqueue cannot receive even an already queued event", async () => {
  const s = await stack();
  await s.recipient();
  const id = await seedRow(s);
  await s.raw.execute({ sql: "UPDATE oauth_clients SET status = 'disabled' WHERE client_id = ?", args: [RECIPIENT] });
  await drain(s);
  expect(s.sent).toHaveLength(0);
  expect(await row(s, id)).toMatchObject({ state: "pending", last_error: "no_recipient" });
});
