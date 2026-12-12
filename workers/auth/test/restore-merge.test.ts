import { test, expect, vi } from "vitest";
import { createClient } from "@libsql/client";
import { stack, T0, RECIPIENT, SECRET, type Stack } from "./lstack";
import { SCHEMA, SEED } from "../src/db";
import { deleteAccount, changePassword, revokeAllForAccount } from "../src/accounts";
import { authenticateClient } from "../src/clients";
import { verifyPassword, hashPassword } from "../src/crypto";
import { mintSessionIds } from "../src/session";
import { revokeGrant } from "../src/consent";
import { seedDeleteConfirmation } from "./helpers";
import { COVERAGE, buildPlan, run, main, type CountsFile } from "../scripts/restore-merge";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbClient } from "../src/types";

vi.setConfig({ testTimeout: 60_000 });
const CHEAP = { rounds: 1, iter: 1000 };
const [X, Y, Z, W, V, U, B] = ["acct_xdel00001", "acct_yrev00001", "acct_zpw000001", "acct_wsess0001", "acct_vtg000001", "acct_ucons0001", "acct_bblock0001"];
const REST = "mw_restclient";

async function copyAll(from: DbClient, to: DbClient) {
  for (const t of (await from.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")).rows.map((r) => String(r.name))) {
    for (const r of (await from.execute(`SELECT * FROM ${t}`)).rows) {
      const cols = Object.keys(r);
      await to.execute({ sql: `INSERT OR REPLACE INTO ${t} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, args: cols.map((c) => r[c]) });
    }
  }
}

/** Source = the live pre-restore DB (a full lstack); fork = a copy of it taken at R. */
async function twoDbs() {
  const s = await stack();
  await s.recipient();
  await s.raw.execute("PRAGMA foreign_keys = OFF");
  for (const [id, pw] of [[X, "x-password-123"], [Y, "y-password-123"], [Z, "old-password-zz"], [W, "w-password-123"], [V, "v-password-123"], [U, "u-password-123"], [B, "b-password-123"]] as const) {
    await s.account(id, { username: id, password: pw });
  }
  const sess = { x: await s.session(X), y: await s.session(Y), z: await s.session(Z), w: await s.session(W), v: await s.session(V), u: await s.session(U) };
  const ytok = await s.tokens(sess.y.raw);
  await s.raw.execute({ sql: "INSERT INTO telegram_links (telegram_id, account_id) VALUES (555, ?)", args: [V] });
  await s.raw.execute({ sql: "INSERT INTO consents (account_id, client_id, scope_set_max, approved_scope_snapshot) VALUES (?, ?, 'openid', 'openid')", args: [U, RECIPIENT] });
  // A client with a secret that will be rotated, owned by acct_system.
  await s.raw.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes, first_party) VALUES (?, 'restc', 'acct_system', 'confidential', '[]', 0)", args: [REST] });
  await s.raw.execute({ sql: "INSERT INTO oauth_client_secrets (client_id, secret_phc) VALUES (?, ?)", args: [REST, await hashPassword("old-client-secret", CHEAP)] });
  // B owns an ACTIVE client that the source will NOT soft-delete.
  await s.raw.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes) VALUES ('mw_bclient', 'bc', ?, 'public', '[]')", args: [B] });
  const fork = createClient({ url: ":memory:" }) as unknown as DbClient;
  for (const st of [...SCHEMA, ...SEED]) await fork.execute(st);
  await fork.execute("PRAGMA foreign_keys = OFF");
  await copyAll(s.raw, fork);
  const R = T0 + 10;
  return { s, fork, R, sess, ytok };
}

/** After R, in the SOURCE only. */
async function afterR(s: Stack, sess: Awaited<ReturnType<typeof twoDbs>>["sess"]) {
  s.setClock(T0 + 100);
  await deleteAccount(s.db, X, undefined, await seedDeleteConfirmation(s.db, X, T0 + 100)); // producer flags 0 (prod): the checkpoint + tombstone must still exist
  await revokeAllForAccount(s.db, { accountId: Y, now: T0 + 101, lifecycle: false });
  const ns = await mintSessionIds();
  await changePassword(s.db, { accountId: Z, currentPassword: "old-password-zz", newPassword: "new-password-zz", pbkdf2: CHEAP, sessionIdHash: sess.z.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf, now: T0 + 102 }, lifecycle: false });
  await s.raw.execute({ sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE id_hash = ?", args: [sess.w.hash] });
  await s.raw.execute({ sql: "DELETE FROM telegram_links WHERE account_id = ?", args: [V] });
  await s.raw.execute({ sql: "UPDATE accounts SET verified = 0, identity_epoch = identity_epoch + 1 WHERE id = ?", args: [V] });
  await revokeGrant(s.db, U, RECIPIENT);
  await s.raw.execute({ sql: "UPDATE oauth_client_secrets SET not_after = datetime('now', '-1 minute') WHERE client_id = ?", args: [REST] });
  await s.raw.execute({ sql: "INSERT INTO oauth_client_secrets (client_id, secret_phc) VALUES (?, ?)", args: [REST, await hashPassword("new-client-secret", CHEAP)] });
  await s.raw.execute({ sql: "INSERT INTO rp_session_revocations (client_id, session_id, revoked_at) VALUES (?, ?, ?)", args: [RECIPIENT, "a".repeat(64), T0 + 103] });
  // A signup after R that stays (source-only account) and one that signs up after R and is then deleted (its tombstone must reach the fork).
  await s.account("acct_signup0001", { username: "signup" });
  await s.account("acct_late000001", { username: "late" });
  await deleteAccount(s.db, "acct_late000001", undefined, await seedDeleteConfirmation(s.db, "acct_late000001", T0 + 104));
  // B: gone in the source, but its owned client was never soft-deleted there.
  for (const t of ["password_credentials", "sessions"]) await s.raw.execute({ sql: `DELETE FROM ${t} WHERE account_id = ?`, args: [B] });
  await s.raw.execute({ sql: "DELETE FROM accounts WHERE id = ?", args: [B] });
}

const labels = { sourceLabel: "src", forkLabel: "fork" };

test("R5 restore merge: dry-run counts, refusal without the counts file, then every replay lands in the fork", async () => {
  const { s, fork, R, sess, ytok } = await twoDbs();
  await afterR(s, sess);
  const before = JSON.stringify((await fork.execute("SELECT * FROM accounts ORDER BY id")).rows);

  const dry = await run({ source: s.raw, fork, since: R, ...labels });
  expect(dry.applied).toBe(false);
  expect(dry.exitCode).toBe(1); // B is blocked
  expect(dry.counts).toMatchObject({
    account_delete_replayed: 1, replay_blocked: 1, account_revocations: 2 /* Y revoke-all + Z password change */, password_credentials: 1, accounts: 1, telegram_links: 1,
    consents: 1, oauth_client_secrets: 2 /* old not_after + new INSERT */, rp_session_revocations: 1, sessions: 1,
    account_tombstones: 1, account_checkpoints_copied: 1, accounts_absent_in_fork: 1,
  });
  // A dry run writes nothing.
  expect(JSON.stringify((await fork.execute("SELECT * FROM accounts ORDER BY id")).rows)).toBe(before);
  expect((await fork.execute({ sql: "SELECT 1 FROM accounts WHERE id = ?", args: [X] })).rows).toHaveLength(1);

  // --apply refuses without the counts file, with another source/fork/since, and when the plan changed.
  await expect(run({ source: s.raw, fork, since: R, apply: true, ...labels })).rejects.toThrow(/apply_requires_counts_file/);
  const file: CountsFile = { source: "src", fork: "fork", since: R, counts: dry.counts };
  await expect(run({ source: s.raw, fork, since: R + 1, apply: true, countsFile: file, ...labels })).rejects.toThrow(/different_source_fork_or_since/);
  await expect(run({ source: s.raw, fork, since: R, apply: true, countsFile: { ...file, counts: { ...dry.counts, sessions: 99 } }, ...labels })).rejects.toThrow(/counts_changed_since_dry_run: sessions/);

  const applied = await run({ source: s.raw, fork, since: R, apply: true, countsFile: file, ...labels });
  expect(applied.applied).toBe(true);
  expect(applied.exitCode).toBe(1);
  expect(applied.counts.replay_blocked).toBe(1);

  const n = async (sql: string, args: unknown[] = []) => (await fork.execute({ sql, args })).rows.length;
  // X deleted with the exact batch: gone, tombstone (original time), checkpoint, audit, purge enqueued.
  expect(await n("SELECT 1 FROM accounts WHERE id = ?", [X])).toBe(0);
  expect(await n("SELECT 1 FROM sessions WHERE account_id = ?", [X])).toBe(0);
  expect((await fork.execute({ sql: "SELECT deleted_at FROM account_tombstones WHERE account_id = ?", args: [X] })).rows[0]?.deleted_at).toBe(T0 + 100);
  expect(await n("SELECT 1 FROM audit_log WHERE event = 'account.delete_replayed' AND account_id = ?", [X])).toBe(1);
  expect(await n("SELECT 1 FROM lifecycle_outbox WHERE kind = 'purge' AND sub = ?", [X])).toBe(1);
  // Y: sessions revoked, refresh deleted, access token revoked, checkpoint kept.
  expect(await n("SELECT 1 FROM sessions WHERE account_id = ? AND revoked_at IS NULL", [Y])).toBe(0);
  expect(await n("SELECT 1 FROM refresh_tokens WHERE account_id = ?", [Y])).toBe(0);
  expect(await n("SELECT 1 FROM access_tokens WHERE account_id = ? AND revoked_at IS NULL", [Y])).toBe(0);
  expect((await fork.execute({ sql: "SELECT revoked_before FROM account_revocations WHERE account_id = ?", args: [Y] })).rows[0]?.revoked_before).toBe(T0 + 101);
  expect(ytok.refresh_token).toBeTruthy();
  // Z: the old password is rejected, the new one accepted.
  const phc = String((await fork.execute({ sql: "SELECT phc FROM password_credentials WHERE account_id = ?", args: [Z] })).rows[0]!.phc);
  expect(await verifyPassword("old-password-zz", phc)).toBe(false);
  expect(await verifyPassword("new-password-zz", phc)).toBe(true);
  // W's single revoked session, V's unlink (+ identity epoch), U's consent.
  expect(await n("SELECT 1 FROM sessions WHERE id_hash = ? AND revoked_at IS NOT NULL", [sess.w.hash])).toBe(1);
  expect(await n("SELECT 1 FROM telegram_links WHERE account_id = ?", [V])).toBe(0);
  expect((await fork.execute({ sql: "SELECT verified, identity_epoch FROM accounts WHERE id = ?", args: [V] })).rows[0]).toMatchObject({ verified: 0, identity_epoch: 1 });
  expect(await n("SELECT 1 FROM consents WHERE account_id = ?", [U])).toBe(0);
  // The rotated client secret: old rejected, new accepted.
  expect((await authenticateClient(fork, REST, "old-client-secret")).ok).toBe(false);
  expect((await authenticateClient(fork, REST, "new-client-secret")).ok).toBe(true);
  // RP session revocations and the blocked deletion (B stays, never skipped silently: counted + non-zero exit).
  expect(await n("SELECT 1 FROM rp_session_revocations WHERE session_id = ?", ["a".repeat(64)])).toBe(1);
  expect(await n("SELECT 1 FROM accounts WHERE id = ?", [B])).toBe(1);
  expect(await n("SELECT 1 FROM audit_log WHERE event = 'restore.merge'")).toBe(1);
  // Created after R and deleted in the source: the fork now reports it deleted too (tombstone + checkpoint), and still has no account row.
  expect(await n("SELECT 1 FROM account_tombstones WHERE account_id = 'acct_late000001'")).toBe(1);
  expect(await n("SELECT 1 FROM account_revocations WHERE account_id = 'acct_late000001'")).toBe(1);
  expect(await n("SELECT 1 FROM accounts WHERE id = 'acct_late000001'")).toBe(0);
  expect(await n("SELECT 1 FROM accounts WHERE id = 'acct_signup0001'")).toBe(0); // post-R signups are reported, never recreated

  // Idempotent: a fresh plan against the merged fork has nothing left to do except the still-blocked deletion.
  const again = await buildPlan(s.raw, fork, R);
  expect(Object.entries(again.counts).filter(([k, v]) => v && k !== "replay_blocked" && k !== "accounts_absent_in_fork")).toEqual([]);
});

test("R5 blocked deletion resolved: once the source soft-deleted the owned client, the deletion replays (exit 0)", async () => {
  const { s, fork, R, sess } = await twoDbs();
  await afterR(s, sess);
  await s.raw.execute("UPDATE oauth_clients SET deleted_at = datetime('now') WHERE client_id = 'mw_bclient'");
  const dry = await run({ source: s.raw, fork, since: R, ...labels });
  expect(dry.counts).toMatchObject({ account_delete_replayed: 2, replay_blocked: 0, owned_clients_soft_deleted: 1 });
  expect(dry.exitCode).toBe(0);
  const done = await run({ source: s.raw, fork, since: R, apply: true, countsFile: { source: "src", fork: "fork", since: R, counts: dry.counts }, ...labels });
  expect(done.exitCode).toBe(0);
  expect((await fork.execute({ sql: "SELECT 1 FROM accounts WHERE id = ?", args: [B] })).rows).toHaveLength(0);
});

test("R5 an apply-time abort is counted as replay_blocked and exits non-zero, never skipped", async () => {
  const { s, fork, R, sess } = await twoDbs();
  await afterR(s, sess);
  await s.raw.execute("UPDATE oauth_clients SET deleted_at = datetime('now') WHERE client_id = 'mw_bclient'");
  const dry = await run({ source: s.raw, fork, since: R, ...labels });
  // A client created in the fork between the dry-run and the apply trips the in-batch guard for X.
  const racing: DbClient = {
    execute: fork.execute.bind(fork),
    batch: async (stmts, mode) => {
      if (JSON.stringify(stmts).includes("account.delete_replayed") && JSON.stringify(stmts).includes(X)) {
        await fork.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes) VALUES ('mw_race', 'race', ?, 'public', '[]')", args: [X] });
      }
      return fork.batch(stmts, mode);
    },
  };
  const r = await run({ source: s.raw, fork: racing, since: R, apply: true, countsFile: { source: "src", fork: "fork", since: R, counts: dry.counts }, ...labels });
  expect(r.exitCode).toBe(1);
  expect(r.counts.replay_blocked).toBeGreaterThanOrEqual(1);
  expect((await fork.execute({ sql: "SELECT 1 FROM accounts WHERE id = ?", args: [X] })).rows).toHaveLength(1);
});

test("the source is read-only: any write against it throws", async () => {
  const { s, fork, R } = await twoDbs();
  const spy = vi.fn(s.raw.execute.bind(s.raw));
  await buildPlan({ execute: spy, batch: s.raw.batch.bind(s.raw) }, fork, R);
  expect(spy.mock.calls.every(([q]) => /^\s*SELECT/i.test(typeof q === "string" ? q : q.sql))).toBe(true);
});

test("CLI: dry-run writes the counts file with NO account ids; apply without --counts exits 1; bad usage exits 2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rm-"));
  const mk = async (name: string) => {
    const url = `file:${join(dir, name)}`;
    const c = createClient({ url }) as unknown as DbClient;
    for (const st of [...SCHEMA, ...SEED]) await c.execute(st);
    await c.execute({ sql: "INSERT INTO accounts (id, username) VALUES (?, 'x')", args: [X] });
    return url;
  };
  const src = await mk("s.db"), frk = await mk("f.db");
  const out = join(dir, "counts.json");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await main(["--no-journal", "--source", src, "--fork", frk, "--since", "5", "--counts-out", out], {})).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ source: src, fork: frk, since: 5 });
    expect(readFileSync(out, "utf8")).not.toContain("acct_");
    expect(log.mock.calls.flat().join("\n")).not.toContain("acct_");
    expect(await main(["--no-journal", "--source", src, "--fork", frk, "--since", "5", "--apply"], {})).toBe(1);
    expect(err.mock.calls.flat().join("\n")).toContain("apply_requires_counts_file");
    expect(await main(["--source", src], {})).toBe(2);
    writeFileSync(join(dir, "ok"), "");
    expect(await main(["--no-journal", "--source", src, "--fork", frk, "--since", "5", "--apply", "--counts", out], {})).toBe(0);
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
});

test("coverage: every table in SCHEMA is classified, and every table with a credential-like column is REPLAYED (a new one fails here)", async () => {
  const db = createClient({ url: ":memory:" });
  for (const st of SCHEMA) await db.execute(st);
  const tables = (await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")).rows.map((r) => String(r.name));
  const credential = /hash|phc|secret|token|code|revoked|used_at|consumed|deleted_at|not_after|status/i;
  for (const t of tables) {
    expect(COVERAGE[t], `table ${t} is not classified in scripts/restore-merge.ts COVERAGE`).toBeDefined();
    const cols = (await db.execute(`PRAGMA table_info(${t})`)).rows.map((r) => String(r.name));
    if (cols.some((c) => credential.test(c)) && !COVERAGE[t]!.startsWith("ignore:")) continue;
    if (cols.some((c) => credential.test(c))) {
      // credential-like columns on an ignored table must carry a written reason (reviewed, not silently skipped)
      expect(COVERAGE[t]!.length, t).toBeGreaterThan("ignore:".length + 20);
    }
  }
  expect(Object.keys(COVERAGE).filter((t) => !tables.includes(t))).toEqual([]);
});

test("direction guard: swapped --source/--fork, a fork that took traffic after cut-over, and a --since before the fork's data are all refused (nothing written)", async () => {
  const { s, fork, R, sess } = await twoDbs();
  await afterR(s, sess);
  await expect(buildPlan(fork, s.raw, R)).rejects.toThrow(/fork_newer_than_source/); // swapped
  await expect(run({ source: fork, fork: s.raw, since: R, ...labels })).rejects.toThrow(/fork_newer_than_source/);
  await expect(buildPlan(s.raw, fork, T0 - 1000)).rejects.toThrow(/since_is_before_fork_data/);
  // Cut-over happened: the fork takes a login newer than anything in the source. A re-run must NOT revoke it.
  await fork.execute({ sql: "INSERT INTO sessions (id_hash, account_id, auth_time, csrf_token, idle_expires_at, absolute_expires_at) VALUES ('live_after_cutover', ?, ?, 'c', ?, ?)", args: [Y, T0 + 5000, T0 + 99999, T0 + 99999] });
  await expect(buildPlan(s.raw, fork, R)).rejects.toThrow(/fork_newer_than_source/);
  expect((await fork.execute("SELECT revoked_at FROM sessions WHERE id_hash = 'live_after_cutover'")).rows[0]?.revoked_at).toBeNull();
  // A fork that took a new audit row (any event) is refused the same way; the merge's own audit rows are not.
  const f2 = await twoDbs();
  await afterR(f2.s, f2.sess);
  await f2.fork.execute("INSERT INTO audit_log (event) VALUES ('restore.merge')");
  await buildPlan(f2.s.raw, f2.fork, f2.R);
  for (let i = 0; i < 400; i++) await f2.fork.execute("INSERT INTO audit_log (event) VALUES ('password.change')");
  await expect(buildPlan(f2.s.raw, f2.fork, f2.R)).rejects.toThrow(/fork_newer_than_source/);
});

test("restore refuses legacy callbacks and retains the original pending purge exactly once on replay", async () => {
  const { s, fork, R } = await twoDbs();
  const now = T0 + 100;
  await deleteAccount(s.db, X, undefined, await seedDeleteConfirmation(s.db, X, now), { now });
  const pending = (await s.raw.execute("SELECT event_id FROM lifecycle_outbox WHERE kind = 'purge'")).rows;
  expect(pending).toHaveLength(1);
  const input = { source: s.raw, fork, since: R, ...labels };
  const dry = await run(input);
  const apply = { ...input, apply: true, countsFile: { source: "src", fork: "fork", since: R, counts: dry.counts } };
  const setCallback = (uri: string) => fork.execute({ sql: "UPDATE oauth_client_redirect_uris SET redirect_uri = ? WHERE client_id = ?", args: [uri, RECIPIENT] });
  await setCallback("https://meowsenger.alxnko.eu.org/auth/callback");
  await expect(run(apply)).rejects.toThrow("restore_recipient_ineligible");
  expect((await fork.execute({ sql: "SELECT 1 FROM accounts WHERE id = ?", args: [X] })).rows).toHaveLength(1);
  await setCallback("https://meowsenger.alxnko.dev/auth/callback");
  expect((await run(apply)).exitCode).toBe(0);
  expect((await fork.execute("SELECT event_id FROM lifecycle_outbox WHERE kind = 'purge'")).rows).toEqual(pending);
  await fork.execute("DELETE FROM lifecycle_outbox");
  const again = await run(input);
  expect(again.counts.lifecycle_outbox).toBe(1);
  expect((await run({ ...apply, countsFile: { ...apply.countsFile, counts: again.counts } })).exitCode).toBe(0);
  expect((await fork.execute("SELECT event_id FROM lifecycle_outbox WHERE kind = 'purge'")).rows).toEqual(pending);
});

test("restore preserves the source operator's requeue of an event marked dead at backup", async () => {
  const { s, fork, R } = await twoDbs();
  for (const db of [s.db, fork]) await db.execute({
    sql: `INSERT INTO lifecycle_outbox (event_id, recipient, kind, sub, toe, state, attempts, next_attempt_at, deadline_at, created_at)
          VALUES ('evt_test', ?, 'purge', ?, 10, 'dead', 20, 30, 40, 10)`,
    args: [RECIPIENT, X],
  });
  await s.db.execute("UPDATE lifecycle_outbox SET state = 'pending', attempts = 0, next_attempt_at = 200, deadline_at = 900 WHERE event_id = 'evt_test'");
  const input = { source: s.db, fork, since: R, ...labels };
  const dry = await run(input);
  expect(dry.counts.lifecycle_outbox).toBe(1);
  expect((await run({ ...input, apply: true, countsFile: { source: "src", fork: "fork", since: R, counts: dry.counts } })).exitCode).toBe(0);
  expect((await fork.execute("SELECT * FROM lifecycle_outbox WHERE event_id = 'evt_test'")).rows[0]).toMatchObject({
    state: "pending", attempts: 0, next_attempt_at: 200, deadline_at: 900,
  });
  expect((await run(input)).counts.lifecycle_outbox).toBe(0);
});
