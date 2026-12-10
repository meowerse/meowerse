import { afterEach, describe, expect, test } from "vitest";
import { makeWorld, type World } from "../src/world";

const ALICE = "acct_alice0000001";
const BOB = "acct_bob000000002";
const CAROL = "acct_carol0000003";
const GATE = "rg_202612101200";
let w: World;
afterEach(async () => { await w?.close(); });

const gateRow = () => JSON.parse(String(w.rows("SELECT v FROM lifecycle_state WHERE k = ?", "restore_gate:" + GATE)[0]!.v)) as { phase: string; failures: number; sessions_deleted: number; repurged_subs: number };
// drainedAt = the logout-report drain proof (default: valid, so these stay the PRECISE-mode tests; null = none, see restore-drain.test.ts).
const arm = (restoredTo: number, drainedAt: number | null = restoredTo) =>
  w.sql.prepare("INSERT INTO lifecycle_state (k, v) VALUES (?, ?)").run("restore_gate:" + GATE,
    JSON.stringify({ phase: "S", cursor: "", restored_to: restoredTo, ...(drainedAt === null ? {} : { drained_at: drainedAt }), checked: 0, sessions_deleted: 0, push_deleted: 0, repurged_subs: 0, denied_subs: 0, failures: 0 }));
const session = async (cookie: string) => (await w.mwCall("/api/session", { cookie })).status;

async function world() {
  w = await makeWorld({ mwFlags: { LIFECYCLE_RECEIVER: "1" }, recipient: "pending" }); // events off at Auth: nothing was ever delivered
  for (const [id, n] of [[ALICE, "alice"], [BOB, "bob"], [CAROL, "carol"]] as const) await w.account(id, n, n + "-password-1");
  const aliceAuth = await w.authSession(ALICE);
  const cookies = {
    alice: (await w.signIn(aliceAuth.raw)).cookie!,
    bob: (await w.signIn((await w.authSession(BOB)).raw)).cookie!,
    carol: (await w.signIn((await w.authSession(CAROL)).raw)).cookie!,
  };
  return { aliceAuth, cookies };
}

describe("restore gate against the real Auth", () => {
  test("closed until reconciled; then checkpointed and deleted accounts are cut off, a later login and bystanders survive", async () => {
    const { aliceAuth, cookies } = await world();
    const R = w.w.now; // the restore point: every session above exists in the restored D1
    w.advance(3_600_000);
    // After R, at Auth only (nothing was delivered: events off): Alice signs out everywhere, Bob deletes his account.
    const rv = await w.authCall("/api/account/sessions/revoke-all", { sess: aliceAuth.raw, body: { csrf: aliceAuth.csrf } });
    expect(rv.status).toBe(200);
    expect((await w.deleteAccount(BOB, "bob")).status).toBe(200);
    // Alice signs in again more than 60 s after the checkpoint: this session is legitimate.
    w.advance(120_000);
    const later = (await w.signIn(/__Host-mw_sess=([^;]+)/.exec(rv.headers.get("Set-Cookie")!)![1]!)).cookie!;

    w.mwEnv.LIFECYCLE_RESTORE_GATE = GATE;
    expect(await session(cookies.carol)).toBe(503);
    expect(await (await w.mwCall("/api/session", { cookie: cookies.carol })).json()).toEqual({ error: "restore_reconciling" });
    expect((await w.mwCall("/health")).status).toBe(200);
    await w.crons.mw();
    expect(await session(cookies.carol)).toBe(503); // unarmed (no row): still closed
    arm(R);
    for (let i = 0; i < 6 && gateRow().phase !== "done"; i++) await w.crons.mw();
    // sessions_deleted 2 = Alice's pre-checkpoint session + Bob's (gone at Auth).
    expect(gateRow()).toMatchObject({ phase: "done", failures: 0, sessions_deleted: 2, repurged_subs: 1 });

    expect(await session(cookies.carol)).toBe(200); // open again
    expect(await w.authed(cookies.alice)).toBe(false);
    expect(await w.authed(later)).toBe(true);
    expect(await w.authed(cookies.bob)).toBe(false);
    expect(await w.authed(cookies.carol)).toBe(true);
    // Bob was deleted AFTER R: fully re-purged (erasure recorded, purge job done), even with LIFECYCLE_RECONCILE off.
    expect(w.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: BOB }]);
    await w.crons.mw();
    expect(w.rows("SELECT done_at FROM lifecycle_jobs WHERE kind = 'purge'").every((j) => j.done_at !== null)).toBe(true);
  });

  // H9: the gate fails closed on every non-answer, and resumes (the cursor is kept) once Auth answers again.
  test("H9 stays closed on Auth 503, 429, garbled bodies and a real 401; resumes when healed", async () => {
    await world();
    const R = w.w.now;
    w.advance(60_000);
    w.mwEnv.LIFECYCLE_RESTORE_GATE = GATE;
    arm(R);
    const status = (u: string) => u.endsWith("/lifecycle/subject-status");
    const modes: Array<[string, (u: string) => Response | undefined]> = [
      ["503", (u) => (status(u) ? new Response("busy", { status: 503 }) : undefined)],
      ["429", (u) => (status(u) ? new Response("slow", { status: 429, headers: { "Retry-After": "60" } }) : undefined)],
      ["garbled json", (u) => (status(u) ? new Response("not json", { status: 200 }) : undefined)],
      ["wrong shape", (u) => (status(u) ? new Response(JSON.stringify({ gone: "acct_alice0000001" }), { status: 200 }) : undefined)],
    ];
    let failures = 0;
    for (const [name, fn] of modes) {
      w.w.bridgeDown = fn;
      await w.crons.mw();
      failures++;
      expect(gateRow(), name).toMatchObject({ phase: "S", failures });
      expect(await session(""), name).toBe(503);
    }
    // A real Auth 401: the recipient row is gone, so Auth rejects the Meowsenger client.
    w.w.bridgeDown = null;
    await w.raw.execute("DELETE FROM lifecycle_recipients");
    await w.crons.mw();
    expect(gateRow()).toMatchObject({ phase: "S", failures: failures + 1 });
    expect(await session("")).toBe(503);

    await w.registerMeowsenger("pending");
    for (let i = 0; i < 6 && gateRow().phase !== "done"; i++) await w.crons.mw();
    expect(gateRow().phase).toBe("done");
    expect(await session("")).toBe(200);
  });
});
