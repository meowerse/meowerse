import { test, expect, vi } from "vitest";
import { stack, T0, RECIPIENT, SECRET, type Stack } from "./lstack";
import { changePassword, deleteAccount, revokeAllForAccount } from "../src/accounts";
import { revokeGrant } from "../src/consent";
import { deleteClient } from "../src/dashboard";
import { unlinkTelegram } from "../src/telegram";
import { mintSessionIds } from "../src/session";
import { seedDeleteConfirmation } from "./helpers";
import { flushJournal, advanceCheckpoint, purgeJournal, scheduledJournal, journalStmt, FLUSH_BATCH } from "../src/journal";
import { parseJournalKey, parseKeyRing, sealRecord, openRecord, b64u } from "../src/journalCrypto";
import { dailyAlert } from "../src/lifecycle";
import { d1Fake } from "./journalD1";

vi.setConfig({ testTimeout: 60_000 });
const CHEAP = { rounds: 1, iter: 1000 };
const ALICE = "acct_alice0001", BOB = "acct_bob000001";
const K1 = "k1:" + b64u(new Uint8Array(32).fill(1));
const K2 = "k2:" + b64u(new Uint8Array(32).fill(2));

async function world(o: { key?: string; bind?: boolean } = {}) {
  const s = await stack({ env: { TELEGRAM_BOT_TOKEN: "bot", OPS_ALERT_CHAT_ID: "chat" } });
  await s.recipient();
  await s.account(ALICE, { username: "alice", password: "alice-password-1" });
  await s.account(BOB, { username: "bob", password: "bob-password-123" });
  const j = d1Fake();
  const env = s.env as Record<string, unknown>;
  if (o.bind !== false) env.JOURNAL_DB = j.d1;
  env.JOURNAL_KEY = o.key ?? K1;
  const pend = () => s.q("SELECT seq, kind, body, at FROM journal_pending ORDER BY seq");
  const meta = () => Object.fromEntries(j.q("SELECT k, v FROM journal_meta").map((r) => [String(r.k), Number(r.v)]));
  const flush = () => flushJournal(s.db, s.env as never);
  const advance = (t0 = s.now()) => advanceCheckpoint(s.db, s.env as never, t0, (k, t) => dailyAlert(s.deps, s.env as never, `lcalert:${k}`, `⚠ ${t}`, t));
  const alerts = () => s.sent.filter((x) => x.url.includes("api.telegram.org")).map((x) => JSON.parse(String(x.init.body)).text as string);
  return { s, j, pend, meta, flush, advance, alerts };
}
const kinds = async (w: Awaited<ReturnType<typeof world>>) => (await w.pend()).map((r) => r.kind);

// ---- JW1: each write site commits the change and its record together; a guarded loss writes neither -------------------------

test("JW1 changePassword: both records commit with the change; a race loser writes none", async () => {
  const w = await world();
  const a1 = await w.s.session(ALICE);
  const ns = await mintSessionIds();
  expect((await changePassword(w.s.db, { accountId: ALICE, currentPassword: "alice-password-1", newPassword: "alice-password-2", pbkdf2: CHEAP, sessionIdHash: a1.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf, now: T0 } })).ok).toBe(true);
  expect(await kinds(w)).toEqual(["acct_revoked", "password_changed"]);
  expect(JSON.parse(String((await w.pend())[0]!.body))).toEqual({ a: ALICE, rb: T0 });
  const b1 = await w.s.session(BOB);
  const ns2 = await mintSessionIds();
  w.s.ctl.fault = async (kind) => { if (kind === "batch") await w.s.raw.execute({ sql: "UPDATE password_credentials SET phc = 'winner' WHERE account_id = ?", args: [BOB] }); };
  expect(await changePassword(w.s.db, { accountId: BOB, currentPassword: "bob-password-123", newPassword: "another-password-9", pbkdf2: CHEAP, sessionIdHash: b1.hash, newSession: { idHash: ns2.idHash, csrf: ns2.csrf, now: T0 } })).toEqual({ ok: false, error: "conflict" });
  expect(await w.pend()).toHaveLength(2); // nothing from the loser
});

test("JW1 revokeAll / deleteAccount / unlink / consent / client / rp reports", async () => {
  const w = await world();
  const a1 = await w.s.session(ALICE);
  const ns = await mintSessionIds();
  await revokeAllForAccount(w.s.db, { accountId: ALICE, current: { sessionIdHash: a1.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf } }, now: T0, lifecycle: false });
  expect(await kinds(w)).toEqual(["acct_revoked"]);
  // a revoke whose caller session is gone aborts the batch: no record
  expect(await revokeAllForAccount(w.s.db, { accountId: ALICE, current: { sessionIdHash: "nope", newSession: { idHash: "x".repeat(64), csrf: "c" } }, now: T0, lifecycle: false })).toEqual({ ok: false, error: "no_session" });
  expect(await w.pend()).toHaveLength(1);

  await w.s.raw.execute({ sql: "INSERT INTO telegram_links (telegram_id, account_id, telegram_username) VALUES (101, ?, 'al')", args: [BOB] });
  await unlinkTelegram(w.s.db, BOB, T0 + 1);
  await unlinkTelegram(w.s.db, BOB, T0 + 2); // no link left: nothing changed, nothing journaled
  await w.s.raw.execute({ sql: "INSERT INTO consents (account_id, client_id, scope_set_max, approved_scope_snapshot) VALUES (?, 'mw_demo', 'openid', 'openid')", args: [BOB] });
  expect(await revokeGrant(w.s.db, BOB, "mw_demo", T0 + 3)).toBe(true);
  expect(await revokeGrant(w.s.db, BOB, "mw_demo", T0 + 4)).toBe(false);
  expect(await kinds(w)).toEqual(["acct_revoked", "telegram_unlinked", "consent_revoked"]);

  await w.s.raw.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes) VALUES ('c_own', 'own', ?, 'public', '[]')", args: [BOB] });
  expect(await deleteClient(w.s.db, ALICE, "c_own", T0 + 5)).toBe(false); // not the owner: no record, cascade untouched
  await w.s.raw.execute({ sql: "INSERT INTO consents (account_id, client_id, scope_set_max, approved_scope_snapshot) VALUES (?, 'c_own', 'openid', 'openid')", args: [ALICE] });
  expect(await deleteClient(w.s.db, ALICE, "c_own", T0 + 5)).toBe(false);
  expect(await w.s.n("consents WHERE client_id = 'c_own'")).toBe(1);
  expect(await deleteClient(w.s.db, BOB, "c_own", T0 + 6)).toBe(true);
  expect(await w.s.n("consents WHERE client_id = 'c_own'")).toBe(0);
  expect((await w.pend()).at(-1)).toMatchObject({ kind: "client_deleted" });
  expect(JSON.parse(String((await w.pend()).at(-1)!.body))).toEqual({ c: "c_own" });

  const r = await w.s.call("/lifecycle/session-revocations", { method: "POST", rawBody: JSON.stringify({ sessions: ["a".repeat(64), "b".repeat(64)], revoked_at: T0 }), basic: [RECIPIENT, SECRET] });
  expect(r.status).toBe(204);
  expect((await w.pend()).at(-1)).toMatchObject({ kind: "rp_session_revoked" });

  await deleteAccount(w.s.db, ALICE, undefined, await seedDeleteConfirmation(w.s.db, ALICE, T0), undefined);
  expect((await w.pend()).at(-1)).toMatchObject({ kind: "acct_deleted" });
  expect(JSON.parse(String((await w.pend()).at(-1)!.body))).toEqual({ a: ALICE });
  // seq is gapless and monotonic in commit order
  const seqs = (await w.pend()).map((x) => Number(x.seq));
  expect(seqs).toEqual(seqs.map((_, i) => i + 1));
});

test("JW1 without the journal table the security batch fails atomically (Phase J order)", async () => {
  const w = await world();
  await w.s.raw.execute("DROP TABLE journal_pending");
  const a1 = await w.s.session(ALICE);
  const ns = await mintSessionIds();
  await expect(revokeAllForAccount(w.s.db, { accountId: ALICE, current: { sessionIdHash: a1.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf } }, now: T0, lifecycle: false })).rejects.toThrow();
  expect(await w.s.n("account_revocations")).toBe(0);
  expect(await w.s.n("sessions WHERE account_id = ? AND revoked_at IS NOT NULL", [ALICE])).toBe(0);
});

test("JW1 SAFETY ASSUMPTION: a batch that already inserted its record and then fails rolls the seq counter back (no hole); the next commit is exactly +1", async () => {
  const w = await world();
  const counter = async () => Number((await w.s.q("SELECT seq FROM sqlite_sequence WHERE name = 'journal_pending'"))[0]!.seq);
  await w.s.db.batch([journalStmt("client_deleted", { c: "a" }, T0)], "write");
  expect(await counter()).toBe(1);
  await expect(w.s.db.batch([journalStmt("client_deleted", { c: "b" }, T0), { sql: "INSERT INTO audit_log (event) VALUES (NULL)", args: [] }], "write")).rejects.toThrow();
  expect(await counter()).toBe(1);
  expect(await w.pend()).toHaveLength(1);
  await w.s.db.batch([journalStmt("client_deleted", { c: "c" }, T0)], "write");
  expect((await w.pend()).map((r) => Number(r.seq))).toEqual([1, 2]);
  await w.flush();
  expect(await w.advance()).toBe("advanced"); // gapless: the checkpoint proves 1..2
});

// ---- JW2: idempotent flush ---------------------------------------------------------------------------------------------------

test("JW2 flush: encrypted D1 copy then Turso delete; a crash between the steps leaves ONE D1 row after the retry", async () => {
  const w = await world();
  await w.s.raw.execute({ sql: "INSERT INTO telegram_links (telegram_id, account_id, telegram_username) VALUES (101, ?, 'al')", args: [BOB] });
  await unlinkTelegram(w.s.db, BOB, T0);
  let crash = true;
  w.s.ctl.fault = (kind, stmts) => { if (crash && kind === "execute" && stmts[0]!.sql.startsWith("DELETE FROM journal_pending")) throw new Error("lost connection"); };
  expect(await w.flush()).toBe(0); // D1 copy done, Turso delete failed
  expect(w.j.q("SELECT id FROM journal")).toHaveLength(1);
  expect(await w.pend()).toHaveLength(1);
  crash = false;
  expect(await w.flush()).toBe(1);
  expect(w.j.q("SELECT id FROM journal")).toHaveLength(1);
  expect(await w.pend()).toHaveLength(0);
});

test("JW2 flush batches at most 100 rows and never exceeds the D1 parameter cap", async () => {
  const w = await world();
  for (let i = 0; i < FLUSH_BATCH + 5; i++) await w.s.raw.execute({ sql: "INSERT INTO journal_pending (id, at, kind, body) VALUES (?, ?, 'client_deleted', '{\"c\":\"x\"}')", args: [`jr_${i}`, T0] });
  expect(await w.flush()).toBe(FLUSH_BATCH);
  expect(await w.pend()).toHaveLength(5);
});

// ---- JW3: D1 failing never affects the operation; recovery flushes and the checkpoint advances ------------------------------

test("JW3 D1 down: the user operation succeeds, rows stay pending, no checkpoint, ONE lag alert per day; recovery advances", async () => {
  const w = await world();
  await w.s.raw.execute({ sql: "INSERT INTO telegram_links (telegram_id, account_id, telegram_username) VALUES (101, ?, 'al')", args: [BOB] });
  w.j.ctl.down = true;
  const sess = await w.s.session(ALICE);
  const csrf = await w.s.accountCsrf(sess.raw);
  const r = await w.s.call("/api/account/sessions/revoke-all", { sess: sess.raw, body: { csrf }, ctx: true });
  expect(r.status).toBe(200); // the revocation did not wait for, or fail because of, the journal
  await Promise.all(w.s.waited);
  expect(await w.pend()).toHaveLength(1);
  await scheduledJournal(w.s.deps, w.s.env as never);
  expect(w.meta()).toEqual({});
  expect(w.alerts()).toHaveLength(0); // not yet 30 min old
  w.s.advance(31 * 60);
  await scheduledJournal(w.s.deps, w.s.env as never);
  await scheduledJournal(w.s.deps, w.s.env as never);
  expect(w.alerts().filter((t) => t.includes("journal_lag"))).toHaveLength(1);
  expect(w.alerts().join()).not.toContain(ALICE);
  w.j.ctl.down = false;
  await scheduledJournal(w.s.deps, w.s.env as never);
  expect(await w.pend()).toHaveLength(0);
  expect(w.meta()).toEqual({ complete_seq: 1, complete_through: w.s.now() });
});

test("JW3 unconfigured binding/key: handlers unaffected, rows stay, cron raises journal_stalled once", async () => {
  const w = await world({ bind: false });
  const a1 = await w.s.session(ALICE);
  const ns = await mintSessionIds();
  await revokeAllForAccount(w.s.db, { accountId: ALICE, current: { sessionIdHash: a1.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf } }, now: T0, lifecycle: false });
  expect(await w.flush()).toBe(0);
  await scheduledJournal(w.s.deps, w.s.env as never);
  await scheduledJournal(w.s.deps, w.s.env as never);
  expect(w.alerts().filter((t) => t.includes("journal_stalled"))).toHaveLength(1);
  expect(await w.pend()).toHaveLength(1);
  const bad = await world({ key: "k1:short" });
  await bad.s.raw.execute("INSERT INTO journal_pending (id, at, kind, body) VALUES ('jr_x', 1, 'client_deleted', '{}')");
  expect(await bad.flush()).toBe(0);
  expect((await bad.pend())).toHaveLength(1);
  expect(bad.j.q("SELECT * FROM journal")).toHaveLength(0);
});

// ---- JW4: the checkpoint advances ONLY when every preceding event is accounted for ---------------------------------------------

async function change(w: Awaited<ReturnType<typeof world>>, t: number) {
  await w.s.raw.execute({ sql: "INSERT INTO journal_pending (id, at, kind, body) VALUES (?, ?, 'client_deleted', '{\"c\":\"x\"}')", args: [`jr_${t}_${Math.random()}`, t] });
}

test("JW4 a pending row blocks the checkpoint; flushing it lets it advance to exactly the max seq", async () => {
  const w = await world();
  await change(w, T0); await change(w, T0 + 1);
  expect(await w.advance()).toBe("pending");
  expect(w.meta()).toEqual({});
  await w.flush();
  expect(await w.advance(T0 + 10)).toBe("advanced");
  expect(w.meta()).toEqual({ complete_seq: 2, complete_through: T0 + 10 });
});

test("JW4 a commit that lands AFTER the max seq was read is never covered by the checkpoint", async () => {
  const w = await world();
  await change(w, T0);
  await w.flush();
  w.s.ctl.fault = async (kind, stmts) => {
    if (kind === "execute" && /COUNT\(\*\) AS n FROM journal_pending WHERE seq <=/.test(stmts[0]!.sql)) { w.s.ctl.fault = undefined; await change(w, T0 + 1); }
  };
  expect(await w.advance()).toBe("advanced");
  expect(w.meta().complete_seq).toBe(1); // seq 2 committed during the proof: not covered
  expect(await w.pend()).toHaveLength(1);
  expect(await w.advance()).toBe("pending");
});

test("JW4 a record missing from D1 (lost / deleted) blocks the checkpoint even though Turso has nothing pending", async () => {
  const w = await world();
  await change(w, T0); await change(w, T0 + 1); await change(w, T0 + 2);
  await w.flush();
  expect(await w.advance()).toBe("advanced");
  await change(w, T0 + 3); await change(w, T0 + 4);
  await w.flush();
  w.j.db.exec("DELETE FROM journal WHERE seq = 4");
  expect(await w.advance()).toBe("gap");
  expect(w.meta().complete_seq).toBe(3);
  expect(w.alerts().join()).toContain("journal_gap missing=1");
  // owner sign-off of the lost window moves the floor; the proof then restarts above it
  w.j.db.exec("INSERT INTO journal_meta (k, v) VALUES ('floor_seq', 4)");
  expect(await w.advance()).toBe("advanced");
  expect(w.meta().complete_seq).toBe(5);
});

test("JW4 a seq counter rolled back below the checkpoint (restore without the bump) is refused loudly", async () => {
  const w = await world();
  w.j.db.exec("INSERT INTO journal_meta (k, v) VALUES ('complete_seq', 50)");
  await change(w, T0);
  await w.flush();
  expect(await w.advance()).toBe("regressed");
  expect(w.meta().complete_seq).toBe(50);
  expect(w.alerts().join()).toContain("journal_seq_regressed");
});

test("JW4 a failing checkpoint write is 'failed', never advanced", async () => {
  const w = await world();
  await change(w, T0);
  await w.flush();
  w.j.ctl.onRun = (sql) => { if (sql.includes("INSERT INTO journal_meta")) throw new Error("D1 boom"); };
  expect(await w.advance()).toBe("failed");
  expect(w.meta()).toEqual({});
});

// ---- JW5: ciphertext only; AEAD binds the metadata; key rotation -------------------------------------------------------------

test("JW5 D1 holds ciphertext only (no id, no plaintext kind data); tampering with any bound field fails decrypt", async () => {
  const w = await world();
  await w.s.raw.execute({ sql: "INSERT INTO telegram_links (telegram_id, account_id, telegram_username) VALUES (101, ?, 'al')", args: [BOB] });
  await unlinkTelegram(w.s.db, BOB, T0);
  await w.flush();
  const row = w.j.q("SELECT * FROM journal")[0]!;
  expect(JSON.stringify(row)).not.toContain(BOB);
  const ring = await parseKeyRing(K1);
  const rec = { id: String(row.id), seq: Number(row.seq), at: Number(row.at), kind: String(row.kind), kid: String(row.kid), iv: String(row.iv), ct: String(row.ct) };
  expect(await openRecord(ring, rec)).toEqual({ a: BOB });
  for (const t of [{ kind: "acct_deleted" }, { at: rec.at + 1 }, { seq: rec.seq + 1 }, { id: "jr_other" }, { ct: rec.ct.slice(0, -2) + (rec.ct.endsWith("AA") ? "BB" : "AA") }]) {
    await expect(openRecord(ring, { ...rec, ...t })).rejects.toThrow("journal_decrypt_failed");
  }
  await expect(openRecord(await parseKeyRing(K2), rec)).rejects.toThrow("journal_decrypt_failed"); // unknown kid
  await expect(openRecord(await parseKeyRing(K1.replace("k1", "k2")), { ...rec, kid: "k2" })).rejects.toThrow("journal_decrypt_failed"); // right kid label, wrong key
});

test("JW5 key rotation: records sealed under k1 still open after the Worker moves to k2; new records carry k2", async () => {
  const w = await world();
  await change(w, T0);
  await w.flush();
  (w.s.env as Record<string, unknown>).JOURNAL_KEY = K2;
  await change(w, T0 + 1);
  await w.flush();
  expect(w.j.q("SELECT kid FROM journal ORDER BY seq").map((r) => r.kid)).toEqual(["k1", "k2"]);
  const ring = await parseKeyRing(`${K1},${K2}`);
  for (const r of w.j.q("SELECT * FROM journal")) expect(await openRecord(ring, r as never)).toEqual({ c: "x" });
  await expect(parseKeyRing(`${K1},${K1}`)).rejects.toThrow("journal_key_duplicate_kid");
  await expect(parseKeyRing("")).rejects.toThrow("journal_key_missing");
  for (const bad of ["nocolon", "k:AAAA", "k1:" + b64u(new Uint8Array(31)), "bad kid:" + b64u(new Uint8Array(32)), "k1:!!!"]) await expect(parseJournalKey(bad)).rejects.toThrow("journal_key_invalid");
  await expect(sealRecord(await parseJournalKey(K1), { id: "a", seq: 1, at: 1, kind: "x" }, "{}")).resolves.toMatchObject({ kid: "k1" });
});

// ---- JW6: the verb whitelist on what journal.ts sends to the D1 binding --------------------------------------------------------

test("JW6 only INSERT OR IGNORE journal / SELECT / journal_meta upsert / ONE bounded retention DELETE reach D1", async () => {
  const w = await world();
  await change(w, T0);
  await w.s.advance(40 * 86400);
  await scheduledJournal(w.s.deps, w.s.env as never);
  await purgeJournal(w.s.env as never, w.s.now());
  const allowed = [
    /^INSERT OR IGNORE INTO journal \(id, seq, at, kind, kid, iv, ct\) VALUES/,
    /^SELECT /,
    /^INSERT INTO journal_meta \(k, v\) VALUES \('complete_(seq|through)', \?\) ON CONFLICT\(k\) DO UPDATE SET v = MAX\(v, excluded\.v\)$/,
    /^DELETE FROM journal WHERE at < \? AND seq < \(SELECT MAX\(seq\) FROM journal\)$/,
  ];
  expect(w.j.sent.length).toBeGreaterThan(3);
  for (const sql of w.j.sent) expect(allowed.some((re) => re.test(sql)), sql).toBe(true);
  expect(w.j.sent.filter((s) => s.startsWith("DELETE"))).toHaveLength(1);
});

test("retention deletes only rows older than 30 days (bound computed in code)", async () => {
  const w = await world();
  w.j.db.exec(`INSERT INTO journal VALUES ('a', 1, ${T0 - 31 * 86400}, 'k', 'k1', 'i', 'c'), ('b', 2, ${T0 - 29 * 86400}, 'k', 'k1', 'i', 'c')`);
  await purgeJournal(w.s.env as never, T0);
  expect(w.j.q("SELECT id FROM journal").map((r) => r.id)).toEqual(["b"]);
  expect(w.j.q("SELECT id FROM journal")).toHaveLength(1);
  // M1: the newest record survives retention even when it is old (a quiet month must not look like a deletion)
  w.j.db.exec(`DELETE FROM journal; INSERT INTO journal VALUES ('old', 7, ${T0 - 90 * 86400}, 'k', 'k1', 'i', 'c')`);
  await purgeJournal(w.s.env as never, T0);
  expect(w.j.q("SELECT id FROM journal").map((r) => r.id)).toEqual(["old"]);
  await purgeJournal({} as never, T0); // unbound: no-op
  w.j.ctl.down = true;
  await purgeJournal(w.s.env as never, T0); // outage: logged, never thrown
});

test("the router kicks a best-effort flush after a state-changing request, never after a GET", async () => {
  const w = await world();
  const sess = await w.s.session(ALICE);
  const csrf = await w.s.accountCsrf(sess.raw);
  await change(w, T0);
  await w.s.call("/api/account", { sess: sess.raw, ctx: true });
  await Promise.all(w.s.waited);
  expect(await w.pend()).toHaveLength(1); // a GET never copies
  await w.s.call("/api/account/sessions/revoke-all", { sess: sess.raw, body: { csrf }, ctx: true });
  await Promise.all(w.s.waited);
  expect(await w.pend()).toHaveLength(0);
  expect(w.j.q("SELECT kind FROM journal ORDER BY seq").map((r) => r.kind)).toEqual(["client_deleted", "acct_revoked"]);
});

// ---- M2: flush only when the request built a journal record; no `attempts` write on the fast path ----------------------------

test("M2 a POST that commits no journal record costs no journal query; one that does flushes; a D1 outage burns no Turso write on the fast path", async () => {
  const w = await world();
  const sess = await w.s.session(ALICE);
  const csrf = await w.s.accountCsrf(sess.raw);
  const seen: string[] = [];
  w.s.ctl.fault = (_k, stmts) => { for (const s of stmts) if (/journal_pending/.test(s.sql)) seen.push(s.sql.split(" ").slice(0, 3).join(" ")); };
  expect((await w.s.call("/api/account/sessions/revoke-all", { sess: sess.raw, body: { csrf: "wrong" }, ctx: true })).status).toBe(403);
  await Promise.all(w.s.waited);
  expect(seen).toEqual([]); // rejected before any journal statement: no flush, no query
  // D1 down + a real journaled change: the flush runs, fails, and issues NO UPDATE journal_pending
  w.j.ctl.down = true;
  expect((await w.s.call("/api/account/sessions/revoke-all", { sess: sess.raw, body: { csrf }, ctx: true })).status).toBe(200);
  await Promise.all(w.s.waited);
  expect(seen.some((s) => s.startsWith("SELECT seq,"))).toBe(true);
  expect(seen.some((s) => s.startsWith("UPDATE journal_pending"))).toBe(false);
  expect(Number((await w.pend())[0] && (await w.s.q("SELECT attempts FROM journal_pending"))[0]!.attempts)).toBe(0);
  // the cron backstop DOES count attempts
  await scheduledJournal(w.s.deps, w.s.env as never);
  expect(Number((await w.s.q("SELECT attempts FROM journal_pending"))[0]!.attempts)).toBe(1);
});

// ---- M3: a checkpoint that stops advancing alerts before an operator finds out at restore time ---------------------------------

test("M3 checkpoint older than 15 minutes that cannot advance raises ONE journal_checkpoint_stale alert per day", async () => {
  const w = await world();
  await change(w, T0);
  await w.flush();
  expect(await w.advance(T0 + 10)).toBe("advanced");
  await change(w, T0 + 20);
  await w.flush();
  w.j.db.exec("DELETE FROM journal WHERE seq = 2"); // a hole: the checkpoint can no longer advance
  w.s.setClock(T0 + 10 + 901);
  await scheduledJournal(w.s.deps, w.s.env as never);
  await scheduledJournal(w.s.deps, w.s.env as never);
  expect(w.alerts().filter((t) => t.includes("journal_checkpoint_stale"))).toHaveLength(1);
  expect(w.alerts().find((t) => t.includes("journal_checkpoint_stale"))).toMatch(/age_s=901 state=gap/);
  const w2 = await world();
  await change(w2, T0);
  await w2.flush();
  expect(await w2.advance(T0 + 10)).toBe("advanced");
  w2.s.setClock(T0 + 10 + 899);
  await scheduledJournal(w2.s.deps, w2.s.env as never);
  expect(w2.alerts().filter((t) => t.includes("journal_checkpoint_stale"))).toHaveLength(0);
});

test("journal failure logs only a safe error code/class, never raw driver message, stack or secrets", async () => {
  const w = await world();
  await w.s.raw.execute("INSERT INTO journal_pending (id, at, kind, body) VALUES ('jr_log', 1, 'client_deleted', '{}')");
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const coded = Object.assign(new Error("secret-driver-dsn postgres://user:pass"), { code: "D1_BOOM" });
    coded.stack = "Error: token=secret-token\n at d1.ts:1";
    w.j.ctl.onRun = (sql) => { if (sql.startsWith("INSERT OR IGNORE INTO journal")) throw coded; };
    expect(await w.flush()).toBe(0);
    expect(spy).toHaveBeenCalledWith("journal_flush_failed", "D1_BOOM");
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/secret|postgres|token/i);

    spy.mockClear();
    const plain = new Error("secret-plain-driver-message");
    plain.stack = "Error: secret-stack\n at d1.ts:2";
    w.j.ctl.onRun = (sql) => { if (sql.startsWith("INSERT OR IGNORE INTO journal")) throw plain; };
    expect(await w.flush()).toBe(0);
    expect(spy).toHaveBeenCalledWith("journal_flush_failed", "Error");
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/secret|postgres|token/i);
  } finally {
    spy.mockRestore();
  }
});
