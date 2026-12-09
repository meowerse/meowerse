import { test, expect, vi } from "vitest";
import { stack, T0, RECIPIENT, SECRET, type Stack } from "./lstack";
import { changePassword, deleteAccount, revokeAllForAccount } from "../src/accounts";
import { runHousekeeping } from "../src/housekeeping";
import { mintSessionIds } from "../src/session";
import { seedDeleteConfirmation } from "./helpers";
import { killedByCheckpoint, REVOCATION_RETENTION_S } from "@meowerse/auth-shared";

vi.setConfig({ testTimeout: 60_000 });
const CHEAP = { rounds: 1, iter: 1000 };
const ALICE = "acct_alice0001", BOB = "acct_bob000001", GONE = "acct_gone00001";
const SID = (c: string) => c.repeat(64);

async function world(opts: Parameters<typeof stack>[0] = {}) {
  const s = await stack(opts);
  await s.recipient();
  await s.account(ALICE, { username: "alice", password: "alice-password-1" });
  await s.account(BOB, { username: "bob", password: "bob-password-123" });
  return s;
}
const checkpoint = async (s: Stack, id: string) => (await s.q("SELECT revoked_before FROM account_revocations WHERE account_id = ?", [id]))[0]?.revoked_before;
const status = (s: Stack, body: unknown, basic: [string, string] = [RECIPIENT, SECRET]) =>
  s.call("/lifecycle/subject-status", { method: "POST", rawBody: JSON.stringify(body), basic });
const report = (s: Stack, body: unknown, basic: [string, string] | null = [RECIPIENT, SECRET]) =>
  s.call("/lifecycle/session-revocations", { method: "POST", rawBody: JSON.stringify(body), ...(basic ? { basic } : {}) });

// ---- A1: sign-out-everywhere writes the checkpoint with the event toe, with the flag on AND off -------------------------------

for (const lifecycle of [true, false]) {
  test(`A1 revoke-all (events ${lifecycle ? "on" : "off"}): checkpoint = toe in the same batch; later sessions are not covered; monotone`, async () => {
    const s = await world({ lifecycle });
    const a1 = await s.session(ALICE);
    const csrf = await s.accountCsrf(a1.raw);
    expect((await s.call("/api/account/sessions/revoke-all", { sess: a1.raw, body: { csrf } })).status).toBe(200);
    expect(await checkpoint(s, ALICE)).toBe(T0);
    if (lifecycle) expect((await s.outbox())[0]).toMatchObject({ kind: "logout", toe: T0 });
    else expect(await s.outbox()).toHaveLength(0);
    // A receiver session minted 61 s after toe is outside the skew allowance and survives; one at toe+60 s does not.
    expect(killedByCheckpoint((T0 + 60) * 1000, T0)).toBe(true);
    expect(killedByCheckpoint((T0 + 61) * 1000, T0)).toBe(false);
    // Monotone: an older toe can never lower it.
    s.setClock(T0 - 500);
    await revokeAllForAccount(s.db, { accountId: ALICE, now: T0 - 500, lifecycle });
    expect(await checkpoint(s, ALICE)).toBe(T0);
    await revokeAllForAccount(s.db, { accountId: ALICE, now: T0 + 900, lifecycle });
    expect(await checkpoint(s, ALICE)).toBe(T0 + 900);
    // An account that never revoked has no row (no false positives).
    expect(await checkpoint(s, BOB)).toBeUndefined();
  });
}

test("A1 atomicity: a revoke-all whose caller session is gone aborts WITHOUT a checkpoint; a missing table fails the whole batch (nothing revoked)", async () => {
  const s = await world();
  const a1 = await s.session(ALICE);
  const dead = await mintSessionIds();
  const r = await revokeAllForAccount(s.db, { accountId: ALICE, current: { sessionIdHash: "no_such_session", newSession: { idHash: dead.idHash, csrf: dead.csrf } }, now: T0, lifecycle: true });
  expect(r).toEqual({ ok: false, error: "no_session" });
  expect(await s.n("account_revocations")).toBe(0);
  expect(await s.n("sessions WHERE id_hash = ? AND revoked_at IS NULL", [a1.hash])).toBe(1);
  await s.raw.execute("DROP TABLE account_revocations");
  await expect(revokeAllForAccount(s.db, { accountId: ALICE, now: T0, lifecycle: true })).rejects.toThrow();
  expect(await s.n("sessions WHERE id_hash = ? AND revoked_at IS NULL", [a1.hash])).toBe(1); // DDL step-1 stop check exists because of this
  expect(await s.n("lifecycle_outbox")).toBe(0);
});

// ---- A2: password change ---------------------------------------------------------------------------------------------------------

test("A2 password change: checkpoint = new session time (flag on and off); the LOSER of a concurrent change writes none", async () => {
  for (const lifecycle of [true, false]) {
    const s = await world({ lifecycle });
    const a1 = await s.session(ALICE);
    const ns = await mintSessionIds();
    const r = await changePassword(s.db, { accountId: ALICE, currentPassword: "alice-password-1", newPassword: "alice-password-2", pbkdf2: CHEAP, sessionIdHash: a1.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf, now: T0 }, lifecycle });
    expect(r.ok).toBe(true);
    expect(await checkpoint(s, ALICE)).toBe(T0);
  }
  // Loser: another submit changes the credential between the verify and the batch.
  const s = await world();
  const b1 = await s.session(BOB);
  const ns = await mintSessionIds();
  s.ctl.fault = async (kind) => {
    if (kind === "batch") await s.raw.execute({ sql: "UPDATE password_credentials SET phc = 'winner' WHERE account_id = ?", args: [BOB] });
  };
  const r = await changePassword(s.db, { accountId: BOB, currentPassword: "bob-password-123", newPassword: "another-password-9", pbkdf2: CHEAP, sessionIdHash: b1.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf, now: T0 }, lifecycle: true });
  expect(r).toEqual({ ok: false, error: "conflict" });
  expect(await s.n("account_revocations")).toBe(0);
  expect(await s.n("lifecycle_outbox")).toBe(0);
});

// ---- A3 + "deleted accounts cannot regain access": tombstone + checkpoint with the flag at 0 AND 1 ---------------------------------

for (const lifecycle of [true, false]) {
  test(`A3 delete (events ${lifecycle ? "on" : "off"}): tombstone + checkpoint always; purge only with events; the deleted account cannot regain access`, async () => {
    const s = await world({ lifecycle });
    const a1 = await s.session(ALICE);
    const tok = await s.tokens(a1.raw);
    await deleteAccount(s.db, ALICE, undefined, await seedDeleteConfirmation(s.db, ALICE, T0), lifecycle ? { now: T0 } : undefined);
    expect(await s.n("account_tombstones WHERE account_id = ? AND deleted_at = ?", [ALICE, T0])).toBe(1);
    expect(await checkpoint(s, ALICE)).toBe(T0);
    expect((await s.outbox()).filter((r) => r.kind === "purge")).toHaveLength(lifecycle ? 1 : 0);
    // No way back in: the old session, its code flow, its refresh token and its access token are all dead.
    expect((await s.call("/api/account", { sess: a1.raw })).status).toBe(401);
    expect((await s.call(s.authorizeUrl(), { sess: a1.raw })).headers.get("Location") ?? "").not.toContain("code=");
    expect((await s.refresh(tok.refresh_token)).status).toBe(400);
    expect((await s.introspect(tok.access_token)).active).toBe(false);
    expect(await s.n("sessions WHERE account_id = ?", [ALICE])).toBe(0);
    // A second deletion batch (replayed request / race) aborts on the tombstone PK: no second checkpoint/purge, account stays gone.
    await expect(deleteAccount(s.db, ALICE, undefined, await seedDeleteConfirmation(s.db, ALICE, T0), { now: T0 + 5 })).rejects.toThrow();
    expect(await checkpoint(s, ALICE)).toBe(T0);
    // The receiver-facing view: gone + deletion time.
    const r = (await (await status(s, { subs: [ALICE, BOB] })).json()) as Record<string, unknown>;
    expect(r).toMatchObject({ gone: [ALICE], deleted_at: { [ALICE]: T0 }, revoked_before: { [ALICE]: T0 } });
  });
}

// ---- A4 (Auth half): RP session revocations ------------------------------------------------------------------------------------------

test("A4 session-revocations: stored per client, idempotent (first revoked_at wins), 204, surfaced by subject-status only for THIS client", async () => {
  const s = await world();
  const r1 = await report(s, { sessions: [SID("a"), SID("b")], revoked_at: T0 - 10 });
  expect(r1.status).toBe(204);
  expect(await r1.text()).toBe("");
  expect((await report(s, { sessions: [SID("a")], revoked_at: T0 })).status).toBe(204);
  expect(await s.q("SELECT session_id, revoked_at FROM rp_session_revocations ORDER BY session_id")).toEqual([
    { session_id: SID("a"), revoked_at: T0 - 10 }, { session_id: SID("b"), revoked_at: T0 - 10 },
  ]);
  const got = (await (await status(s, { subs: [], sessions: [SID("a"), SID("c")] })).json()) as { revoked_sessions: string[] };
  expect(got.revoked_sessions).toEqual([SID("a")]);
  // Another client's row is invisible to this one.
  await s.raw.execute({ sql: "INSERT INTO rp_session_revocations (client_id, session_id, revoked_at) VALUES ('mw_other', ?, ?)", args: [SID("c"), T0] });
  expect(((await (await status(s, { subs: [], sessions: [SID("c")] })).json()) as { revoked_sessions: string[] }).revoked_sessions).toEqual([]);
});

test("A4 session-revocations: auth + validation (no auth / wrong secret / non-recipient 401; window, size, shape 400; DB down 503; 429)", async () => {
  const s = await world();
  expect((await report(s, { sessions: [SID("a")], revoked_at: T0 }, null)).status).toBe(401);
  expect((await report(s, { sessions: [SID("a")], revoked_at: T0 }, [RECIPIENT, "wrong"])).status).toBe(401);
  await s.raw.execute("DELETE FROM lifecycle_recipients");
  expect((await report(s, { sessions: [SID("a")], revoked_at: T0 })).status).toBe(401);
  await s.recipient({ status: "disabled" }); // any status is accepted
  expect((await report(s, { sessions: [SID("a")], revoked_at: T0 })).status).toBe(204);
  for (const bad of [
    { sessions: [], revoked_at: T0 }, { sessions: [SID("a")] }, { sessions: ["short"], revoked_at: T0 }, { sessions: Array(101).fill(SID("a")), revoked_at: T0 },
    { sessions: [SID("a")], revoked_at: T0 - REVOCATION_RETENTION_S - 1 }, { sessions: [SID("a")], revoked_at: T0 + 61 }, { sessions: [SID("a")], revoked_at: T0, extra: 1 }, null,
  ]) expect((await report(s, bad)).status, JSON.stringify(bad)).toBe(400);
  expect((await report(s, { sessions: [SID("a")], revoked_at: T0 - REVOCATION_RETENTION_S })).status).toBe(204);
  expect((await report(s, { sessions: [SID("a")], revoked_at: T0 + 60 })).status).toBe(204);
  s.ctl.fault = (kind, stmts) => { if (stmts.some((x) => x.sql.includes("INTO rp_session_revocations"))) throw new Error("db down"); };
  expect((await report(s, { sessions: [SID("e")], revoked_at: T0 })).status).toBe(503);
  s.ctl.fault = undefined;
  s.advance(1);
  const s2 = await world();
  for (let i = 0; i < 600; i++) expect((await report(s2, { sessions: [SID("a")], revoked_at: T0 })).status).toBe(204);
  const lim = await report(s2, { sessions: [SID("a")], revoked_at: T0 });
  expect(lim.status).toBe(429);
  expect(lim.headers.get("Retry-After")).toBe("3600");
});

// ---- A5: extended subject-status -------------------------------------------------------------------------------------------------------

test("A5 subject-status: revoked_before only for ASKED subs with a row; deleted_at only for gone subs with a tombstone (pre-WP3 deletion has none)", async () => {
  const s = await world();
  await s.raw.execute({ sql: "INSERT INTO account_revocations (account_id, revoked_before) VALUES (?, 777), (?, 888)", args: [ALICE, BOB] });
  await s.raw.execute("INSERT INTO account_tombstones (account_id, deleted_at) VALUES ('acct_tomb00001', 555)");
  const r = (await (await status(s, { subs: [ALICE, "acct_tomb00001", GONE] })).json()) as Record<string, unknown>;
  expect(r).toEqual({ gone: ["acct_tomb00001", GONE], deleted_at: { acct_tomb00001: 555 }, revoked_before: { [ALICE]: 777 }, revoked_sessions: [] });
});

test("A5 subject-status: oversized sessions 400; unknown purpose 400; DB down on the NEW tables is 503 (never an empty 200); empty subs never touches them", async () => {
  const s = await world();
  expect((await status(s, { subs: [], sessions: Array(101).fill(SID("a")) })).status).toBe(400);
  expect((await status(s, { subs: [], purpose: "nope" })).status).toBe(400);
  const seen: string[] = [];
  s.ctl.fault = (_k, stmts) => { for (const x of stmts) seen.push(x.sql); };
  expect((await status(s, { subs: [] })).status).toBe(200);
  expect(seen.some((q) => /account_revocations|rp_session_revocations|account_tombstones/.test(q))).toBe(false);
  s.ctl.fault = (_k, stmts) => { if (stmts.some((x) => x.sql.includes("FROM account_revocations"))) throw new Error("db down"); };
  expect((await status(s, { subs: [ALICE] })).status).toBe(503);
  s.ctl.fault = (_k, stmts) => { if (stmts.some((x) => x.sql.includes("FROM rp_session_revocations"))) throw new Error("db down"); };
  expect((await status(s, { subs: [], sessions: [SID("a")] })).status).toBe(503);
});

test("A5 subject-status: purpose restore uses its own 120/h bucket and does not spend the 30/h default one", async () => {
  const s = await world();
  for (let i = 0; i < 120; i++) expect((await status(s, { subs: [], purpose: "restore" })).status).toBe(200);
  const lim = await status(s, { subs: [], purpose: "restore" });
  expect(lim.status).toBe(429);
  expect(lim.headers.get("Retry-After")).toBe("3600");
  expect((await status(s, { subs: [] })).status).toBe(200); // default bucket untouched
  for (let i = 0; i < 29; i++) await status(s, { subs: [] });
  expect((await status(s, { subs: [] })).status).toBe(429);
});

test("A5 health: parked/dead counts alert once a day with categories and NO sub or error text; plain health unchanged", async () => {
  const s = await world();
  s.env.OPS_ALERT_CHAT_ID = "42"; s.env.TELEGRAM_BOT_TOKEN = "t";
  const tg: string[] = [];
  s.state.fetch = (u, i) => { if (u.includes("api.telegram.org")) tg.push(String(i.body)); return new Response('{"ok":true}'); };
  await status(s, { subs: [], health: { open_jobs: 0, oldest_open_job_age_s: 0, parked_jobs: 0, dead_items: 0 } });
  expect(tg).toHaveLength(0);
  const h = { open_jobs: 1, oldest_open_job_age_s: 100, parked_jobs: 1, dead_items: 2, categories: { do_call: 2, d1: 1 } };
  await status(s, { subs: [], health: h });
  await status(s, { subs: [], health: h });
  expect(tg).toHaveLength(1);
  expect(tg[0]).toContain("1 parked job(s), 2 dead item(s)");
  expect(tg[0]).toContain("do_call=2");
  expect(tg[0]).not.toContain("acct_");
  s.advance(86400 + 5);
  await status(s, { subs: [], health: h });
  expect(tg).toHaveLength(2);
});

// ---- retention (8 d) ------------------------------------------------------------------------------------------------------------------------

test("retention: account_revocations and rp_session_revocations are pruned strictly after 8 days; absent tables are skipped, not failed", async () => {
  const s = await world();
  const now = T0 + 100 * 86400;
  const edge = now - REVOCATION_RETENTION_S;
  await s.raw.execute({ sql: "INSERT INTO account_revocations (account_id, revoked_before) VALUES ('acct_old0000001', ?), ('acct_edge000001', ?), ('acct_new0000001', ?)", args: [edge - 1, edge, edge + 1] });
  await s.raw.execute({ sql: "INSERT INTO rp_session_revocations (client_id, session_id, revoked_at) VALUES ('c', ?, ?), ('c', ?, ?), ('c', ?, ?)", args: [SID("1"), edge - 1, SID("2"), edge, SID("3"), edge + 1] });
  const r = await runHousekeeping(s.raw, now);
  expect(r.deleted.account_revocations).toBe(1);
  expect(r.deleted.rp_session_revocations).toBe(1);
  expect((await s.q("SELECT account_id FROM account_revocations ORDER BY 1")).map((x) => x.account_id)).toEqual(["acct_edge000001", "acct_new0000001"]);
  await s.raw.execute("DROP TABLE account_revocations");
  await s.raw.execute("DROP TABLE rp_session_revocations");
  const r2 = await runHousekeeping(s.raw, now);
  expect(r2.skipped).toEqual(expect.arrayContaining(["account_revocations", "rp_session_revocations"]));
  expect(r2.failed).toEqual([]);
});

// ---- P1 planted defect: the checkpoint write behind LIFECYCLE_EVENTS must turn A1 red (see PR body for the pasted run) ----------------

// ---- STOP CHECK 2 probe: one valid sub + one session touches ALL THREE tables, so a missing table is a 503 (an empty `subs` cannot detect it) ----

test("STOP CHECK 2: the probe {one sub, one 64-hex session} is 200 with the tables and 503 when ANY of the three is missing; {subs:[]} cannot tell", async () => {
  const probe = { subs: ["acct_probe00001"], sessions: [SID("0")] };
  for (const t of ["account_tombstones", "account_revocations", "rp_session_revocations"]) {
    const s = await world();
    expect((await status(s, probe)).status).toBe(200);
    await s.raw.execute(`DROP TABLE ${t}`);
    expect((await status(s, probe)).status, t).toBe(503);
    expect((await status(s, { subs: [] })).status, `empty subs with ${t} missing`).toBe(200); // why the old check was useless
  }
});
