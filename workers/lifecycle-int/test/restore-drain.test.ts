import { afterEach, describe, expect, test } from "vitest";
import { makeWorld, type World } from "../src/world";

// H5 (design 2026-12-10 s7): the Meowsenger D1 restore against the REAL Auth, with and without the logout-report drain proof.
const ALICE = "acct_alice0000001", BOB = "acct_bob000000002", CAROL = "acct_carol0000003", DAVE = "acct_dave00000004", ERIN = "acct_erin00000005";
const GATE = "rg_202612101300";
let w: World;
afterEach(async () => { await w?.close(); });

const gateRow = () => JSON.parse(String(w.rows("SELECT v FROM lifecycle_state WHERE k = ?", "restore_gate:" + GATE)[0]!.v)) as { phase: string; failures: number; sessions_deleted: number; repurged_subs: number };
const arm = (restoredTo: number, drainedAt: number | null) =>
  w.sql.prepare("INSERT INTO lifecycle_state (k, v) VALUES (?, ?)").run("restore_gate:" + GATE,
    JSON.stringify({ phase: "S", cursor: "", restored_to: restoredTo, ...(drainedAt === null ? {} : { drained_at: drainedAt }), checked: 0, sessions_deleted: 0, push_deleted: 0, repurged_subs: 0, denied_subs: 0, failures: 0 }));
const runGate = async () => { for (let i = 0; i < 6 && gateRow().phase !== "done"; i++) await w.crons.mw(); };

/**
 * R1 timeline. t0: five sign-ins; R = snapshot of Meowsenger's session rows. After R: Alice signs out everywhere and Bob deletes his
 * account (Auth only, events off); Dave logs out locally and his report reaches Auth; Erin logs out locally while Auth is DOWN, so her
 * report is still unsent. Then the D1 restore: sessions come back, the outbox rows (written after R) are lost.
 */
async function restored() {
  w = await makeWorld({ mwFlags: { LIFECYCLE_RECEIVER: "1" }, recipient: "pending" });
  const auth: Record<string, Awaited<ReturnType<typeof w.authSession>>> = {};
  const cookies: Record<string, string> = {};
  for (const [id, n] of [[ALICE, "alice"], [BOB, "bob"], [CAROL, "carol"], [DAVE, "dave"], [ERIN, "erin"]] as const) {
    await w.account(id, n, n + "-password-1");
    auth[n] = await w.authSession(id);
    cookies[n] = (await w.signIn(auth[n]!.raw)).cookie!;
  }
  const R = w.w.now;
  const snapshot = w.rows("SELECT * FROM sessions") as Record<string, unknown>[];
  w.advance(3_600_000);
  expect((await w.authCall("/api/account/sessions/revoke-all", { sess: auth.alice!.raw, body: { csrf: auth.alice!.csrf } })).status).toBe(200);
  expect((await w.deleteAccount(BOB, "bob")).status).toBe(200);
  expect((await w.mwCall("/auth/logout", { method: "POST", cookie: cookies.dave!, ctx: true })).status).toBe(200);
  await w.flush(); // the inline report
  expect(await w.nA("rp_session_revocations")).toBe(1);
  w.w.bridgeDown = (u) => (u.includes("/lifecycle/session-revocations") ? new Response("down", { status: 503 }) : undefined);
  expect((await w.mwCall("/auth/logout", { method: "POST", cookie: cookies.erin!, ctx: true })).status).toBe(200);
  await w.flush();
  w.w.bridgeDown = null;
  expect(w.rows("SELECT 1 FROM rp_logout_outbox WHERE sent_at IS NULL")).toHaveLength(1); // Erin's, unsent
  // the restore (in place): session rows are back, the outbox rows written after R are gone
  w.sql.exec("DELETE FROM sessions; DELETE FROM rp_logout_outbox;");
  for (const r of snapshot) w.sql.prepare("INSERT INTO sessions (id, user_id, access_token, access_exp, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(r.id as string, r.user_id as string, r.access_token as string, r.access_exp as number, r.created_at as number, r.expires_at as number);
  w.advance(600_000);
  w.mwEnv.LIFECYCLE_RESTORE_GATE = GATE;
  return { R, cookies };
}

describe("H5: restore gate drain proof against the real Auth", () => {
  test("with a valid drained_at the precise rules apply: Dave (reported) is cut off; Erin (unreported) is the one the proof must have excluded", async () => {
    const { R, cookies } = await restored();
    arm(R, R);
    await runGate();
    expect(gateRow()).toMatchObject({ phase: "done", failures: 0, sessions_deleted: 3, repurged_subs: 1 }); // alice, bob, dave
    expect(await w.authed(cookies.alice!)).toBe(false);
    expect(await w.authed(cookies.bob!)).toBe(false);
    expect(await w.authed(cookies.dave!)).toBe(false);
    expect(await w.authed(cookies.carol!)).toBe(true);
    // Erin's session survives ONLY because the operator vouched for an empty outbox that was not empty: exactly why the proof is mandatory.
    expect(await w.authed(cookies.erin!)).toBe(true);
  });

  test("without drained_at (R1b) every restored session ends, Bob is still re-purged, and the gate opens", async () => {
    const { R, cookies } = await restored();
    arm(R, null);
    await runGate();
    expect(gateRow()).toMatchObject({ phase: "done", failures: 0, sessions_deleted: 5, repurged_subs: 1 });
    for (const c of Object.values(cookies)) expect(await w.authed(c)).toBe(false);
    expect(w.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: BOB }]);
    expect((await w.mwCall("/api/session")).status).toBe(200);
  });

  test("a drained_at in the future (clock skew beyond 60 s) is no proof (before-R is covered by the Meowsenger unit R1c)", async () => {
    const { R, cookies } = await restored();
    arm(R, w.w.now + 120_000);
    await runGate();
    expect(gateRow().sessions_deleted).toBe(5);
    expect(await w.authed(cookies.carol!)).toBe(false);
  });

  test("Auth going down mid-gate keeps it closed with no session deleted; healed, it finishes in all-sessions mode", async () => {
    const { R, cookies } = await restored();
    arm(R, null);
    w.w.bridgeDown = (u) => (u.endsWith("/lifecycle/subject-status") ? new Response("busy", { status: 503 }) : undefined);
    await w.crons.mw();
    expect(gateRow()).toMatchObject({ phase: "S", failures: 1, sessions_deleted: 0 });
    expect(w.rows("SELECT 1 FROM sessions")).toHaveLength(5);
    expect((await w.mwCall("/api/session", { cookie: cookies.carol! })).status).toBe(503);
    w.w.bridgeDown = null;
    await runGate();
    expect(gateRow()).toMatchObject({ phase: "done", sessions_deleted: 5 });
  });
});
