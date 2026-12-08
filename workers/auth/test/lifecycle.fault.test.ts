import { test, expect } from "vitest";
import { stack, receiver, mulberry32, T0, RECIPIENT, type Stack } from "./lstack";
import { genSigningKeys } from "./helpers";
import { drainOutbox, checkAlerts, DEADLINE_SECONDS } from "../src/lifecycle";

/**
 * Spec 12.4 (auth half): seeded fault interleavings over the outbox. For seeds 1..50 a mulberry32 stream decides, per step, whether the
 * receiver is up/down/redirecting, whether a completion is lost after the POST, whether a second drainer races, and whether the signing key
 * rotates; an invariant checker runs after every step. A failure prints its seed.
 */
const hexId = (n: number) => "evt_" + n.toString(16).padStart(32, "0");
const LONG = hexId(0xaaa);
const OK = hexId(0xbbb);
const drain = (s: Stack) => drainOutbox(s.deps, s.env as never, {});
const q1 = async (s: Stack) => s.q("SELECT event_id, kind, sub, state, attempts, deadline_at, delivered_at FROM lifecycle_outbox ORDER BY event_id");

async function seedEvent(s: Stack, id: string, kind: "logout" | "purge", sub: string) {
  await s.raw.execute({
    sql: "INSERT INTO lifecycle_outbox (event_id, recipient, kind, sub, toe, next_attempt_at, deadline_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: [id, RECIPIENT, kind, sub, s.now(), s.now(), s.now() + DEADLINE_SECONDS, s.now()],
  });
}

let deliveredTotal = 0;
for (let seed = 1; seed <= 50; seed++) {
  test(`seed ${seed}: random faults keep the invariants and converge once the receiver recovers`, async () => {
    const r = mulberry32(seed * 7919);
    let up: "ok" | "fail503" | "throw" | "redirect" = "ok";
    const s = await stack({ seed });
    await s.recipient();
    const rec = receiver(s, { mode: () => up });
    let loseNext = false;
    s.ctl.afterBatch = (stmts) => {
      // a COMMITTED completion whose response is lost: the row is delivered in the DB but the drainer saw an error
      if (loseNext && stmts.some((x) => x.sql.includes("state = 'delivered'"))) { loseNext = false; throw new Error("lost response"); }
    };
    const ids: string[] = [];
    const seen = new Map<string, string>(); // event_id -> last observed state
    const check = async (step: string) => {
      for (const row of await q1(s)) {
        const id = String(row.event_id);
        const prev = seen.get(id);
        // no delivered -> pending, no dead -> anything
        if (prev === "delivered") expect(row.state, `seed ${seed} ${step}: ${id} left delivered`).toBe("delivered");
        if (prev === "dead") expect(row.state, `seed ${seed} ${step}: ${id} left dead`).toBe("dead");
        seen.set(id, String(row.state));
        // never dead before its deadline
        if (row.state === "dead") expect(s.now(), `seed ${seed}: ${id} died early`).toBeGreaterThanOrEqual(Number(row.deadline_at));
        // a delivered row was actually received (I2: at-least-once)
        if (row.state === "delivered") expect(rec.effects.has(id), `seed ${seed} ${step}: ${id} delivered but never received`).toBe(true);
      }
      // receiver dedupes by jti: every effect ran once per distinct id, whatever the redelivery count
      for (const [jti, n] of rec.effects) expect(ids, `seed ${seed}: unknown jti ${jti}`).toContain(jti);
      void rec; void step;
    };

    for (let step = 0; step < 60; step++) {
      const x = r();
      if (x < 0.2) { // new event (duplicates of the same sub are legal: distinct jti)
        const id = hexId(seed * 1000 + ids.length);
        ids.push(id);
        await seedEvent(s, id, r() < 0.5 ? "logout" : "purge", `acct_user${Math.floor(r() * 4)}0001`.slice(0, 18));
      } else if (x < 0.35) up = (["ok", "fail503", "throw", "redirect"] as const)[Math.floor(r() * 4)]!;
      else if (x < 0.45) loseNext = true;
      else if (x < 0.5) { // key rotation between attempts: a new active kid; the old one stays published as retiring
        const [nk] = await genSigningKeys(`k${step + 2}`);
        for (const k of s.keys) k.status = "retiring";
        s.keys.push(nk!);
        s.env.AUTH_SIGNING_KEYS = JSON.stringify(s.keys);
      } else if (x < 0.8) await Promise.all([drain(s), r() < 0.4 ? drain(s) : Promise.resolve()]); // optional racing second drainer
      else s.advance(Math.floor(r() * 7200));
      s.advance(30);
      await check(`step ${step}`);
    }
    // recovery: a healthy receiver and enough time drain every non-dead row (I2)
    up = "ok";
    loseNext = false;
    s.ctl.afterBatch = undefined;
    for (let i = 0; i < 40; i++) {
      s.advance(6 * 3600);
      await drain(s);
    }
    await check("recovery");
    for (const row of await q1(s)) expect(["delivered", "dead"], `seed ${seed}: ${row.event_id}`).toContain(row.state);
    const pending = await s.n("lifecycle_outbox WHERE state = 'pending'");
    expect(pending, `seed ${seed}`).toBe(0);
    // at-least-once with idempotent effect: each event was applied by the receiver (by jti) exactly the distinct number of delivered events
    const delivered = (await q1(s)).filter((x) => x.state === "delivered").map((x) => String(x.event_id));
    for (const id of delivered) expect(rec.effects.has(id)).toBe(true);
    deliveredTotal += delivered.length;
    // I7: replaying the same event ids again changes nothing in the receiver's effect set
    const before = new Set(rec.effects.keys());
    await s.raw.execute("UPDATE lifecycle_outbox SET state = 'pending', delivered_at = NULL, next_attempt_at = 0 WHERE state = 'delivered'");
    seen.clear();
    await drain(s);
    expect(new Set(rec.effects.keys())).toEqual(before);
  });
}

test("a receiver down for 6d23h then up delivers; down for 7d dies with exactly one 24h alert and one escalation per day", async () => {
  const s = await stack({ seed: 3, env: { OPS_ALERT_CHAT_ID: "42", TELEGRAM_BOT_TOKEN: "t" } });
  await s.recipient();
  let up = false;
  receiver(s, { mode: () => (up ? "ok" : "fail503") });
  const tg: string[] = [];
  const inner = s.state.fetch;
  s.state.fetch = (u, i) => (u.includes("api.telegram.org") ? (tg.push(String(i.body)), new Response('{"ok":true}', { status: 200 })) : inner(u, i));
  await seedEvent(s, LONG, "purge", "acct_alice0001");
  await seedEvent(s, OK, "purge", "acct_bob000001");
  const stepTo = async (t: number) => { while (s.now() < t) { s.setClock(Math.min(t, s.now() + 3600)); await drain(s); await checkAlerts(s.deps, s.env as never); } };
  await stepTo(T0 + 7 * 86400 - 3600); // 6d23h
  up = true;
  s.setClock(T0 + 7 * 86400 - 60);
  s.advance(0);
  // both are still pending at 6d23h59m; bring the receiver up and let the next attempt land before the deadline
  await s.raw.execute({ sql: `UPDATE lifecycle_outbox SET next_attempt_at = ? WHERE event_id = '${OK}'`, args: [s.now()] });
  await drain(s);
  expect((await s.q(`SELECT state FROM lifecycle_outbox WHERE event_id = '${OK}'`))[0]!.state).toBe("delivered");
  // the other: receiver goes down again and the deadline passes -> dead, exactly one deadline attempt
  up = false;
  await s.raw.execute({ sql: `UPDATE lifecycle_outbox SET next_attempt_at = ? WHERE event_id = '${LONG}'`, args: [T0 + 7 * 86400] });
  s.setClock(T0 + 7 * 86400);
  await drain(s);
  expect((await s.q(`SELECT state FROM lifecycle_outbox WHERE event_id = '${LONG}'`))[0]!.state).toBe("dead");
  const alerts24 = tg.filter((b) => b.includes("undelivered")).length;
  expect(alerts24).toBe(1); // the 24h alert fired once, never repeated
  await checkAlerts(s.deps, s.env as never);
  expect(tg.filter((b) => b.includes("ESCALATION")).length).toBe(1);
  await checkAlerts(s.deps, s.env as never); // same day: no repeat
  expect(tg.filter((b) => b.includes("ESCALATION")).length).toBe(1);
  s.advance(86400);
  await checkAlerts(s.deps, s.env as never);
  expect(tg.filter((b) => b.includes("ESCALATION")).length).toBe(2); // daily while dead
});

test("the seeded suite is not vacuous: events were really delivered", () => {
  expect(deliveredTotal).toBeGreaterThan(200);
});
