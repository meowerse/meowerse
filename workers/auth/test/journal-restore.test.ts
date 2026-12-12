import { test, expect, vi } from "vitest";
import { createClient } from "@libsql/client";
import { mkdtempSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stack, T0, RECIPIENT, SECRET } from "./lstack";
import { SCHEMA, SEED } from "../src/db";
import { changePassword, deleteAccount, revokeAllForAccount } from "../src/accounts";
import { revokeGrant } from "../src/consent";
import { deleteClient } from "../src/dashboard";
import { unlinkTelegram } from "../src/telegram";
import { mintSessionIds } from "../src/session";
import { hashPassword } from "../src/crypto";
import { seedDeleteConfirmation } from "./helpers";
import { flushJournal, advanceCheckpoint } from "../src/journal";
import { b64u } from "../src/journalCrypto";
import { d1Fake, applyRestore } from "./journalD1";
import { checkCompleteness, crossCheck, decryptAll, journalOnlyRestore, main, parseMeta, rowsOf, COUNT_KEYS, type JournalMeta } from "../scripts/journal-restore";
import { run as mergeRun, main as mergeMain } from "../scripts/restore-merge";
import type { DbClient } from "../src/types";

vi.setConfig({ testTimeout: 60_000 });
const CHEAP = { rounds: 1, iter: 1000 };
const K1 = "k1:" + b64u(new Uint8Array(32).fill(1));
const K2 = "k2:" + b64u(new Uint8Array(32).fill(2));
const [X, Y, Z, LOCK, U, KEEP] = ["acct_xdel00001", "acct_yrev00001", "acct_zpw000001", "acct_lock00001", "acct_ucons0001", "acct_keep00001"];
const CLI = "mw_cli0000001";

async function copyAll(from: DbClient, to: DbClient) {
  for (const t of (await from.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")).rows.map((r) => String(r.name))) {
    for (const r of (await from.execute(`SELECT * FROM ${t}`)).rows) {
      const cols = Object.keys(r);
      await to.execute({ sql: `INSERT OR REPLACE INTO ${t} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, args: cols.map((c) => r[c]) });
    }
  }
}
const newFork = async () => {
  const fork = createClient({ url: ":memory:" }) as unknown as DbClient;
  for (const st of [...SCHEMA, ...SEED]) await fork.execute(st);
  await fork.execute("PRAGMA foreign_keys = OFF");
  return fork;
};

/** Source (real handlers' code paths, journal on) + a fork taken at R + the encrypted journal exactly as D1 would hold it. */
async function scenario(o: { flush?: boolean } = {}) {
  const s = await stack();
  await s.recipient();
  const j = d1Fake();
  Object.assign(s.env, { JOURNAL_DB: j.d1, JOURNAL_KEY: K1 });
  for (const [id, pw] of [[X, "x-password-123"], [Y, "y-password-123"], [Z, "old-password-zz"], [LOCK, "lock-password-1"], [U, "u-password-123"], [KEEP, "keep-password-1"]] as const) await s.account(id, { username: id, password: pw });
  const sess = { x: await s.session(X), y: await s.session(Y), z: await s.session(Z), lock: await s.session(LOCK), keep: await s.session(KEEP) };
  await s.raw.execute({ sql: "INSERT INTO telegram_links (telegram_id, account_id) VALUES (700, ?)", args: [LOCK] });
  await s.raw.execute({ sql: "INSERT INTO consents (account_id, client_id, scope_set_max, approved_scope_snapshot) VALUES (?, ?, 'openid', 'openid')", args: [U, RECIPIENT] });
  await s.raw.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes, first_party) VALUES (?, 'cli', ?, 'confidential', '[]', 0)", args: [CLI, KEEP] });
  await s.raw.execute({ sql: "INSERT INTO oauth_client_redirect_uris (client_id, redirect_uri) VALUES (?, 'https://cli.example/cb')", args: [CLI] });
  await s.raw.execute({ sql: "INSERT INTO oauth_client_secrets (client_id, secret_phc) VALUES (?, ?)", args: [CLI, await hashPassword("cli-secret", CHEAP)] });
  const fork = await newFork();
  await copyAll(s.raw, fork);
  const R = T0 + 10;

  // After R, in the SOURCE only, through the journaled code paths.
  await deleteAccount(s.db, X, undefined, await seedDeleteConfirmation(s.db, X, T0 + 100));
  await revokeAllForAccount(s.db, { accountId: Y, now: T0 + 101, lifecycle: false });
  const ns = await mintSessionIds();
  await changePassword(s.db, { accountId: Z, currentPassword: "old-password-zz", newPassword: "new-password-zz", pbkdf2: CHEAP, sessionIdHash: sess.z.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf, now: T0 + 102 } });
  const ns2 = await mintSessionIds();
  await changePassword(s.db, { accountId: LOCK, currentPassword: "lock-password-1", newPassword: "lock-password-2", pbkdf2: CHEAP, sessionIdHash: sess.lock.hash, newSession: { idHash: ns2.idHash, csrf: ns2.csrf, now: T0 + 103 } });
  await unlinkTelegram(s.db, LOCK, T0 + 104);
  await revokeGrant(s.db, U, RECIPIENT, T0 + 105);
  await deleteClient(s.db, KEEP, CLI, T0 + 106);
  await s.call("/lifecycle/session-revocations", { method: "POST", rawBody: JSON.stringify({ sessions: ["a".repeat(64)], revoked_at: T0 }), basic: [RECIPIENT, SECRET] });
  s.setClock(T0 + 200);
  if (o.flush !== false) {
    await flushJournal(s.db, s.env as never);
    expect(await advanceCheckpoint(s.db, s.env as never, T0 + 200)).toBe("advanced");
  }
  const rows = () => j.q("SELECT id, seq, at, kind, kid, iv, ct FROM journal ORDER BY seq");
  const meta = (): JournalMeta => parseMeta(JSON.stringify(j.q("SELECT k, v FROM journal_meta")));
  return { s, j, fork, R, rows, meta, sess };
}
const rowsIn = async (db: DbClient, sql: string, args: unknown[] = []) => (await db.execute({ sql, args })).rows;

// ---- JR1: journal-only restore reflects every journaled change ---------------------------------------------------------------------

test("JR1 journal-only: every post-R change is reflected, global invalidation applied, ids only in the reconcile data", async () => {
  const w = await scenario();
  await w.s.raw.execute("DROP TABLE accounts"); // the SOURCE is LOST: only the journal and the fork remain
  const recs = await decryptAll(w.rows(), K1);
  expect(recs.map((r) => r.kind)).toEqual(["acct_deleted", "acct_revoked", "acct_revoked", "password_changed", "acct_revoked", "password_changed", "telegram_unlinked", "consent_revoked", "client_deleted", "rp_session_revoked"]);
  const dry = await journalOnlyRestore({ fork: w.fork, records: recs, meta: w.meta(), since: w.R, lostAt: T0 + 200 });
  expect(dry.applied).toBe(false);
  expect((await rowsIn(w.fork, "SELECT 1 FROM accounts WHERE id = ?", [X]))).toHaveLength(1); // dry run writes nothing
  const r = await applyRestore({ fork: w.fork, records: recs, meta: w.meta(), since: w.R, lostAt: T0 + 200 });
  expect(r.applied).toBe(true);
  expect(r.incident).toBe(false);
  expect(r.counts).toMatchObject({ journal_records: 10, acct_deleted_replayed: 1, password_disabled: 2, accounts_locked_out: 2, telegram_unlinked: 1, consent_revoked: 1, client_deleted: 1, rp_sessions: 1, oauth_client_secrets_deleted: 2 });
  // the counts object holds no id
  expect(JSON.stringify(r.counts)).not.toMatch(/acct_[a-z]+[0-9]{5}/);
  expect(Object.keys(r.counts).sort()).toEqual([...COUNT_KEYS].sort());
  expect(r.reconcile.accounts_locked_out.sort()).toEqual([LOCK, Z].sort()); // neither password nor Telegram left
  expect(r.reconcile.password_disabled.sort()).toEqual([LOCK, Z].sort());

  const f = w.fork;
  expect(await rowsIn(f, "SELECT 1 FROM accounts WHERE id = ?", [X])).toHaveLength(0);
  expect((await rowsIn(f, "SELECT deleted_at FROM account_tombstones WHERE account_id = ?", [X]))[0]?.deleted_at).toBe(T0 + 100);
  expect((await rowsIn(f, "SELECT revoked_before FROM account_revocations WHERE account_id = ?", [Y]))[0]?.revoked_before).toBe(T0 + 101);
  expect(await rowsIn(f, "SELECT 1 FROM password_credentials WHERE account_id IN (?, ?)", [Z, LOCK])).toHaveLength(0);
  expect(await rowsIn(f, "SELECT 1 FROM password_credentials WHERE account_id = ?", [KEEP])).toHaveLength(1); // untouched
  expect(await rowsIn(f, "SELECT 1 FROM telegram_links WHERE account_id = ?", [LOCK])).toHaveLength(0);
  expect(await rowsIn(f, "SELECT 1 FROM consents WHERE account_id = ?", [U])).toHaveLength(0);
  expect((await rowsIn(f, "SELECT deleted_at FROM oauth_clients WHERE client_id = ?", [CLI]))[0]?.deleted_at).not.toBeNull();
  expect(await rowsIn(f, "SELECT 1 FROM rp_session_revocations WHERE session_id = ?", ["a".repeat(64)])).toHaveLength(1);
  // global invalidation: nothing live survives, and every client SECRET is gone while registration, owner and redirect stay
  expect(await rowsIn(f, "SELECT 1 FROM sessions WHERE revoked_at IS NULL")).toHaveLength(0);
  expect(await rowsIn(f, "SELECT 1 FROM refresh_tokens")).toHaveLength(0);
  expect(await rowsIn(f, "SELECT 1 FROM oauth_client_secrets")).toHaveLength(0);
  expect((await rowsIn(f, "SELECT owner_account_id FROM oauth_clients WHERE client_id = ?", [CLI]))[0]?.owner_account_id).toBe(KEEP);
  expect(await rowsIn(f, "SELECT 1 FROM oauth_client_redirect_uris WHERE client_id = ?", [CLI])).toHaveLength(1);
  expect(await rowsIn(f, "SELECT 1 FROM oauth_clients WHERE client_id = ?", [RECIPIENT])).toHaveLength(1);
  // re-running is harmless (narrowing, idempotent)
  expect((await applyRestore({ fork: f, records: recs, meta: w.meta(), since: w.R, lostAt: T0 + 200 })).applied).toBe(true);
});

test("JR1 the fork's journal sequence continues the journal's: new records get fresh seqs and the checkpoint proves them", async () => {
  const w = await scenario();
  const recs = await decryptAll(w.rows(), K1);
  const top = Math.max(...recs.map((r) => r.seq));
  await applyRestore({ fork: w.fork, records: recs, meta: w.meta(), since: w.R, lostAt: T0 + 200 });
  const seqs = (await rowsIn(w.fork, "SELECT seq FROM journal_pending ORDER BY seq")).map((r) => Number(r.seq));
  expect(Math.min(...seqs)).toBeGreaterThan(top); // the replayed deletion's own record, above the journal's top
  // the live Worker on the fork flushes into the SAME journal DB and the checkpoint advances (no 'regressed')
  await flushJournal(w.fork, w.s.env as never);
  expect(await advanceCheckpoint(w.fork, w.s.env as never, T0 + 300)).toBe("advanced");
  expect(w.meta().complete_seq).toBeGreaterThan(top);
});

// ---- JR2: completeness fails closed -------------------------------------------------------------------------------------------------

test("JR2 lag, stale checkpoint, no checkpoint and a missing record all REFUSE with nothing written; --accept-gap marks an incident", async () => {
  const w = await scenario();
  const recs = await decryptAll(w.rows(), K1);
  const meta = w.meta();
  const before = JSON.stringify(await rowsIn(w.fork, "SELECT * FROM accounts ORDER BY id"));
  const refuse = async (m: JournalMeta, r = recs, lostAt = T0 + 200) => {
    const res = await applyRestore({ fork: w.fork, records: r, meta: m, since: w.R, lostAt });
    expect(res.applied).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(JSON.stringify(await rowsIn(w.fork, "SELECT * FROM accounts ORDER BY id"))).toBe(before);
    expect(await rowsIn(w.fork, "SELECT 1 FROM sessions WHERE revoked_at IS NOT NULL")).toHaveLength(0);
    return res.refused.join(" ");
  };
  expect(await refuse(meta, recs, T0 + 200 + 901)).toContain("lags the loss time");
  expect(await refuse({ ...meta, complete_through: w.R - 1 })).toContain("older than the restore point");
  expect(await refuse({ ...meta, present: false, complete_seq: 0, complete_through: 0 })).toContain("no checkpoint");
  const gapped = recs.filter((r) => r.seq !== 3);
  expect(await refuse(meta, gapped)).toContain("1 record(s) missing inside the checkpointed range");
  expect(await refuse(meta, recs.filter((r) => r.seq !== Math.max(...recs.map((x) => x.seq))))).toContain("record at the checkpoint is missing"); // M1
  expect(await refuse(meta, [])).toContain("record at the checkpoint is missing"); // M1: every record deleted
  expect(checkCompleteness(recs, meta, w.R, T0 + 200 + 900).ok).toBe(true); // exactly 15 minutes is inside the budget
  // a quiet period before R: the export holds only the anchor record and what followed it, and nothing is missing: no false incident
  expect(checkCompleteness(recs.filter((r) => r.seq >= 4), meta, w.R, T0 + 200).ok).toBe(true);
  expect(checkCompleteness([], { ...meta, complete_seq: 0 }, w.R, T0 + 200).ok).toBe(true); // nothing was ever journaled
  const forced = await applyRestore({ fork: w.fork, records: gapped, meta, since: w.R, lostAt: T0 + 200, acceptGap: "INC-1" });
  expect(forced).toMatchObject({ applied: true, incident: true });
  expect((await rowsIn(w.fork, "SELECT 1 FROM audit_log WHERE event = 'restore.journal_incident'"))).toHaveLength(1);
});

test("M4/M6: apply without (or with a stale) counts file is refused; a swallowed flag is not an incident reference", async () => {
  const w = await scenario();
  const recs = await decryptAll(w.rows(), K1);
  const base = { fork: w.fork, records: recs, meta: w.meta(), since: w.R, lostAt: T0 + 200 };
  await expect(journalOnlyRestore({ ...base, apply: true })).rejects.toThrow("counts_required");
  const dry = await journalOnlyRestore(base);
  await expect(journalOnlyRestore({ ...base, apply: true, countsFile: { fork: "fork", since: w.R, lostAt: T0 + 201, counts: dry.counts } })).rejects.toThrow("counts_file_is_for_a_different");
  await expect(journalOnlyRestore({ ...base, apply: true, countsFile: { fork: "fork", since: w.R, lostAt: T0 + 200, counts: { ...dry.counts, sessions_revoked: 99 } } })).rejects.toThrow("counts_changed_since_dry_run: sessions_revoked");
  for (const bad of ["--apply", "", "x", "has space", "-x"]) await expect(journalOnlyRestore({ ...base, acceptGap: bad })).rejects.toThrow("accept_gap_ref_invalid");
  expect(await rowsIn(w.fork, "SELECT 1 FROM sessions WHERE revoked_at IS NOT NULL")).toHaveLength(0); // nothing was written
});

test("I1: records the source legitimately no longer holds (8 d revocation retention) are not 'unmatched'; deletions still are", async () => {
  const w = await scenario();
  const recs = await decryptAll(w.rows(), K1);
  await w.s.raw.execute("DELETE FROM account_revocations");
  await w.s.raw.execute("DELETE FROM rp_session_revocations"); // what housekeeping does after REVOCATION_RETENTION_S
  const tenDaysLater = T0 + 200 + 10 * 86400; // restore point R = 10 d back
  expect(await crossCheck(w.s.raw, recs, w.R, tenDaysLater)).toBe(0);
  expect(await crossCheck(w.s.raw, recs, w.R, T0 + 200)).toBeGreaterThan(0); // inside the retention they must still match
  await w.s.raw.execute({ sql: "DELETE FROM account_tombstones WHERE account_id = ?", args: [X] });
  expect(await crossCheck(w.s.raw, recs, w.R, tenDaysLater)).toBe(1); // a tombstone persists: still caught
});

test("I2: after a restore with a hole above the checkpoint the checkpoint stalls until floor_seq (= floor_seq_required) is set, then advances", async () => {
  const w = await scenario();
  const top0 = w.meta().complete_seq;
  // three more changes reach D1, but the middle one is lost before the checkpoint covers them
  for (const t of [1, 2, 3]) await w.s.raw.execute({ sql: "INSERT INTO journal_pending (id, at, kind, body) VALUES (?, ?, 'client_deleted', '{\"c\":\"h\"}')", args: [`jr_h${t}`, T0 + 210 + t] });
  await flushJournal(w.s.db, w.s.env as never);
  w.j.db.exec(`DELETE FROM journal WHERE seq = ${top0 + 2}`);
  const recs = await decryptAll(w.rows(), K1);
  const r = await applyRestore({ fork: w.fork, records: recs, meta: w.meta(), since: w.R, lostAt: T0 + 220 });
  expect(r.applied).toBe(true);
  expect(r.floorSeqRequired).toBe(top0 + 3);
  // the restored Worker keeps journaling above the journal's top...
  await flushJournal(w.fork, w.s.env as never);
  expect(await advanceCheckpoint(w.fork, w.s.env as never, T0 + 300)).toBe("gap"); // ...but the old hole blocks the proof
  w.j.db.exec(`INSERT INTO journal_meta (k, v) VALUES ('floor_seq', ${r.floorSeqRequired})`); // the mandatory post-restore step
  expect(await advanceCheckpoint(w.fork, w.s.env as never, T0 + 300)).toBe("advanced");
  expect(w.meta().complete_seq).toBeGreaterThan(top0 + 3);
});

// ---- JR3: source mode cross-check ------------------------------------------------------------------------------------------------------

test("JR3 source cross-check: a source missing a journaled tombstone is the wrong/corrupt source: unmatched > 0, merge refuses", async () => {
  const w = await scenario();
  const recs = await decryptAll(w.rows(), K1);
  expect(await crossCheck(w.s.raw, recs, w.R)).toBe(0); // the real source reflects everything
  const wrong = await newFork(); // an older copy: no tombstone, no checkpoints
  await copyAll(w.fork, wrong);
  expect(await crossCheck(wrong, recs, w.R)).toBeGreaterThan(0);
  await w.s.raw.execute({ sql: "DELETE FROM account_tombstones WHERE account_id = ?", args: [X] });
  expect(await crossCheck(w.s.raw, recs, w.R)).toBe(1);
  await expect(mergeRun({ source: w.s.raw, fork: w.fork, sourceLabel: "s", forkLabel: "f", since: w.R, journal: recs })).rejects.toThrow(/journal_unmatched: 1/);
  expect(await rowsIn(w.fork, "SELECT 1 FROM audit_log WHERE event = 'restore.merge'")).toHaveLength(0);
});

test("JR3 source mode with a consistent journal merges, and bumps the fork's journal sequence", async () => {
  const w = await scenario();
  const recs = await decryptAll(w.rows(), K1);
  const dry = await mergeRun({ source: w.s.raw, fork: w.fork, sourceLabel: "s", forkLabel: "f", since: w.R, journal: recs });
  const applied = await mergeRun({ source: w.s.raw, fork: w.fork, sourceLabel: "s", forkLabel: "f", since: w.R, journal: recs, apply: true, countsFile: { source: "s", fork: "f", since: w.R, counts: dry.counts } });
  expect(applied.applied).toBe(true);
  expect(dry.floorSeqRequired).toBe(Math.max(...recs.map((r) => r.seq))); // I2: printed as floor_seq_required=<n> by the CLI
  expect(applied.floorSeqRequired).toBe(dry.floorSeqRequired);
  expect((await rowsIn(w.fork, "SELECT seq FROM sqlite_sequence WHERE name = 'journal_pending'"))[0]?.seq).toBeGreaterThanOrEqual(Math.max(...recs.map((r) => r.seq)));
});

// ---- JR4: keys ---------------------------------------------------------------------------------------------------------------------------

test("JR4 wrong or absent kid / tampered record: exit != 0 before any write; rotation: old and new kids decrypt together", async () => {
  const w = await scenario();
  const rows = w.rows();
  await expect(decryptAll(rows, K2)).rejects.toThrow("journal_decrypt_failed"); // unknown kid
  await expect(decryptAll(rows, "")).rejects.toThrow("journal_key_missing");
  await expect(decryptAll([{ ...rows[0]!, at: Number(rows[0]!.at) + 1 }, ...rows.slice(1)], K1)).rejects.toThrow("journal_decrypt_failed");
  expect(await decryptAll(rows, `${K2},${K1}`)).toHaveLength(rows.length);
  // rotation: a record sealed by k2 next to the k1 ones
  Object.assign(w.s.env, { JOURNAL_KEY: K2 });
  await w.s.raw.execute({ sql: "INSERT INTO journal_pending (id, at, kind, body) VALUES ('jr_new', ?, 'client_deleted', '{\"c\":\"zz\"}')", args: [T0 + 250] });
  await flushJournal(w.s.db, w.s.env as never);
  const mixed = await decryptAll(w.rows(), `${K1},${K2}`);
  expect(new Set(w.rows().map((r) => r.kid))).toEqual(new Set(["k1", "k2"]));
  expect(mixed.at(-1)?.body).toEqual({ c: "zz" });
  await expect(decryptAll(w.rows(), K1)).rejects.toThrow("journal_decrypt_failed");
});

// ---- CLI -----------------------------------------------------------------------------------------------------------------------------------

test("CLI: wrangler-shaped export files, reconcile file mode 0600, no ids or keys on stdout/stderr, usage and failure exit codes", async () => {
  const w = await scenario();
  const dir = mkdtempSync(join(tmpdir(), "jr-"));
  const jf = join(dir, "j.json"), mf = join(dir, "m.json"), rf = join(dir, "r.json");
  writeFileSync(jf, JSON.stringify([{ results: w.rows(), success: true }]));
  writeFileSync(mf, JSON.stringify([{ results: w.j.q("SELECT k, v FROM journal_meta"), success: true }]));
  expect(rowsOf(readFileSync(jf, "utf8"))).toHaveLength(w.rows().length);
  expect(rowsOf("{}")).toEqual([]);
  const forkFile = join(dir, "fork.db");
  const fk = createClient({ url: "file:" + forkFile }) as unknown as DbClient;
  for (const st of [...SCHEMA, ...SEED]) await fk.execute(st);
  await copyAll(w.fork, fk);
  const out: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((m) => void out.push(String(m)));
  const err = vi.spyOn(console, "error").mockImplementation((m) => void out.push(String(m)));
  const base = ["--journal-only", "--fork", "file:" + forkFile, "--journal", jf, "--meta", mf, "--since", String(w.R), "--lost-at", String(T0 + 200)];
  const cf = join(dir, "counts.json");
  expect(await main([...base, "--counts-out", cf], { JOURNAL_KEYS: K1 })).toBe(0); // dry run
  expect(out.join("\n")).toMatch(/floor_seq_required=\d+/);
  expect(await main([...base, "--apply"], { JOURNAL_KEYS: K1 })).toBe(2); // M4: --apply needs --counts
  writeFileSync(rf, "old", { mode: 0o644 }); // M7: an EXISTING reconcile file is tightened too
  expect(await main([...base, "--apply", "--counts", cf, "--reconcile-out", rf], { JOURNAL_KEYS: K1 })).toBe(0);
  expect(statSync(rf).mode & 0o777).toBe(0o600);
  expect(out.join("\n")).toContain("MANDATORY NEXT STEP: set journal_meta.floor_seq");
  expect(await main([...base, "--apply", "--counts", cf], { JOURNAL_KEYS: K1 })).toBe(1); // counts_changed_since_dry_run: the dry run is stale after an apply
  expect(await main([...base, "--accept-gap", "--apply"], { JOURNAL_KEYS: K1 })).toBe(2); // M6: a swallowed flag is not an incident ref (and --apply needs --counts)
  expect(await main(base.map((a) => (a === "file:" + forkFile ? "file:/nonexistent-dir/x.db" : a)), { JOURNAL_KEYS: K1 })).toBe(1);
  expect(out.join("\n")).toContain("journal_restore_failed: restore_error");
  expect(out.join("\n")).not.toContain("nonexistent"); // M7: driver text is never echoed
  expect(JSON.parse(readFileSync(rf, "utf8")).accounts_locked_out.sort()).toEqual([LOCK, Z].sort());
  expect(await main(base, { JOURNAL_KEYS: K2 })).toBe(1);
  expect(await main(base, {})).toBe(1);
  expect(await main(["--journal-only"], {})).toBe(2);
  expect(await main(base.map((a) => (a === String(T0 + 200) ? String(T0 + 200 + 5000) : a)), { JOURNAL_KEYS: K1 })).toBe(1); // lag refusal
  log.mockRestore(); err.mockRestore();
  const text = out.join("\n");
  expect(text).not.toMatch(/acct_[a-z]+[0-9]{5}/);
  expect(text).not.toContain(K1.slice(3));
  expect(text).toContain("journal_incomplete");
});

test("M5: restore-merge refuses to run unless the journal decision is explicit (--journal or --no-journal)", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(await mergeMain(["--source", "file:/x", "--fork", "file:/y", "--since", "5"], {})).toBe(2);
  expect(err.mock.calls.join()).toContain("--no-journal");
  err.mockRestore();
});

test("journal-only recovery enqueues both purges once for a signup deleted after the backup", async () => {
  const w = await scenario();
  const id = "mw_1659b4776b90452887c1b7ee8992af02";
  await w.fork.execute({ sql: `INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes)
    VALUES (?, 'quiz', 'acct_system', 'confidential', '["openid"]')`, args: [id] });
  await w.fork.execute({ sql: "INSERT INTO oauth_client_redirect_uris VALUES (?, 'https://quiz.alxnko.dev/api/auth/callback')", args: [id] });
  await w.fork.execute({ sql: `INSERT INTO lifecycle_recipients (client_id, logout_uri, events_uri, status, created_at)
    VALUES (?, 'https://quiz-lc.alxnko.dev/oidc/backchannel-logout', 'https://quiz-lc.alxnko.dev/oidc/security-events', 'verified', 1)`, args: [id] });
  const records = await decryptAll(w.rows(), K1);
  const sub = "acct_postbackup1";
  records[0]!.body.a = sub;
  const input = { fork: w.fork, records, meta: w.meta(), since: w.R, lostAt: T0 + 200 };
  for (let i = 0; i < 2; i++) {
    expect((await applyRestore(input)).exitCode).toBe(0);
    const rows = await rowsIn(w.fork, "SELECT recipient FROM lifecycle_outbox WHERE kind='purge' AND sub=?", [sub]);
    expect(rows.map((r) => r.recipient).sort()).toEqual([RECIPIENT, id].sort());
  }
});
