import { afterEach, expect, test } from "vitest";
import { makeWorld, type World, CID, MW } from "../src/world";

const ALICE = "acct_alice0000001";
const BOB = "acct_bob000000002";
const CAROL = "acct_carol0000003";
let w: World;
afterEach(async () => { await w?.close(); });

// H8: receiver rollback (runbook "Rollback", LC B1) end to end through the real Auth.
test("H8 receiver off: erased stays refused, Auth keeps the event, disabled recipient keeps restore/logout paths, roll forward purges", async () => {
  w = await makeWorld({ authFlags: { LIFECYCLE_EVENTS: "1" }, mwFlags: { LIFECYCLE_RECEIVER: "1" }, recipient: "pending" });
  await w.crons.verifyRecipient();
  for (const [id, n] of [[ALICE, "alice"], [BOB, "bob"], [CAROL, "carol"]] as const) await w.account(id, n, n + "-password-1");
  await w.seedUser(BOB);
  const bobSess = (await w.signIn((await w.authSession(BOB)).raw)).cookie!;

  // Alice is erased while the receiver is on.
  await w.seedUser(ALICE);
  expect((await w.deleteAccount(ALICE, "alice")).status).toBe(200);
  expect(w.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: ALICE }]);

  // ROLLBACK: LIFECYCLE_RECEIVER back to "0". The endpoints answer 404 and the job runner pauses.
  w.mwEnv.LIFECYCLE_RECEIVER = "0";
  const hits = () => w.w.hosts.length;
  expect((await w.mwCall("/oidc/security-events", { method: "POST", body: {} })).status).toBe(404);

  // Erasure enforcement does not depend on the flag: an account Meowsenger erased is refused at the callback (Auth-side lag modelled
  // by a live Auth account with an erased row at Meowsenger).
  w.sql.prepare("INSERT INTO erased_subjects (sub, erased_at, source) VALUES (?, ?, 'event')").run(CAROL, w.w.now);
  const carol = await w.signIn((await w.authSession(CAROL)).raw);
  expect(carol.cookie).toBeNull();
  expect(w.nM("sessions WHERE user_id = ?", CAROL)).toBe(0);

  // Bob is deleted at Auth during the rollback: the purge event cannot be delivered (404) and stays pending at Auth.
  expect((await w.deleteAccount(BOB, "bob")).status).toBe(200);
  expect(await w.nA("lifecycle_outbox WHERE kind = 'purge' AND sub = ? AND state = 'pending'", [BOB])).toBe(1);
  expect(w.rows("SELECT sub FROM erased_subjects WHERE sub = ?", BOB)).toEqual([]);
  expect(await w.authed(bobSess)).toBe(true); // nothing reached Meowsenger yet

  // Operator disables the recipient at Auth: no more event delivery attempts ...
  await w.raw.execute("UPDATE lifecycle_recipients SET status = 'disabled'");
  w.advance(10 * 60_000);
  const before = hits();
  await w.crons.authLifecycle();
  expect(w.w.hosts.slice(before).filter((h) => h === "meowsenger.alxnko.dev")).toEqual([]);
  // ... but the restore and logout-report paths still answer for a disabled recipient.
  const dave = "acct_dave0000004";
  await w.account(dave, "dave", "dave-password-1");
  const dc = (await w.signIn((await w.authSession(dave)).raw)).cookie!;
  await w.mwCall("/auth/logout", { method: "POST", cookie: dc, body: {} });
  await w.crons.mw();
  expect(await w.nA("rp_session_revocations WHERE client_id = ?", [CID])).toBe(1);

  // ROLL FORWARD: recipient verified again, receiver on. The delayed purge is delivered and finishes.
  await w.raw.execute("UPDATE lifecycle_recipients SET status = 'verified'");
  w.mwEnv.LIFECYCLE_RECEIVER = "1";
  w.advance(6 * 3_600_000);
  await w.crons.authLifecycle();
  await w.crons.mw();
  expect(w.rows("SELECT sub FROM erased_subjects ORDER BY sub").map((r) => r.sub)).toEqual([ALICE, BOB, CAROL]); // carol: the row this test seeded
  expect(await w.authed(bobSess)).toBe(false);
  expect(w.rows("SELECT done_at FROM lifecycle_jobs WHERE kind = 'purge'").every((j) => j.done_at !== null)).toBe(true);
  expect(MW).toBe("https://meowsenger.alxnko.dev");
});
