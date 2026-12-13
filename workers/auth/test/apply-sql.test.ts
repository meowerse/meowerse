import { test, expect } from "vitest";
import { createClient } from "@libsql/client";
import { readFileSync } from "node:fs";
import { SCHEMA } from "../src/db";
import { splitStatements, isAdditive, applySql, registerRecipient, main, type WriteDb } from "../scripts/apply-sql";

const CHECKPOINT = new URL("../schema-lifecycle-checkpoint.sql", import.meta.url).pathname;
const CLIENT = "mw_3r2h7kHnfV_tOLGTTND4Yw";

/** Prod before the checkpoint DDL: every SCHEMA statement except the two checkpoint tables and their indexes. */
async function pre(withClient = true) {
  const db = createClient({ url: ":memory:" });
  for (const s of SCHEMA.filter((x) => !/account_revocations|rp_session_revocations|idx_acct_rev_at|idx_rp_sess_rev_at/.test(x))) await db.execute(s);
  await db.execute("INSERT OR IGNORE INTO accounts (id, username) VALUES ('acct_system', 'meowerse')");
  if (withClient) await db.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes, first_party) VALUES (?, 'mw', 'acct_system', 'confidential', '[\"openid\",\"profile\",\"verified\"]', 0)", args: [CLIENT] });
  if (withClient) await db.execute({ sql: "INSERT INTO oauth_client_redirect_uris VALUES (?, 'https://meowsenger.alxnko.dev/auth/callback')", args: [CLIENT] });
  return db;
}
const run = async (f: (out: (l: string) => void) => Promise<number>) => { const l: string[] = []; const code = await f((x) => l.push(x)); return { code, text: l.join("\n") }; };
const tables = async (db: WriteDb) => (await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map((r) => String(r.name));

test("splitStatements drops comments (even with apostrophes) and splits on semicolons outside strings", () => {
  expect(splitStatements("-- it's a comment; with semicolon\nCREATE TABLE IF NOT EXISTS a (x TEXT DEFAULT 'a;b'); -- trailing\nCREATE INDEX IF NOT EXISTS i ON a(x);")).toEqual([
    "CREATE TABLE IF NOT EXISTS a (x TEXT DEFAULT 'a;b')",
    "CREATE INDEX IF NOT EXISTS i ON a(x)",
  ]);
});

test("only additive DDL is accepted", () => {
  for (const ok of ["CREATE TABLE IF NOT EXISTS t (a)", "create unique index if not exists i on t(a)", "ALTER TABLE t ADD COLUMN c TEXT"]) expect(isAdditive(ok)).toBe(true);
  for (const bad of ["DROP TABLE t", "DELETE FROM t", "UPDATE t SET a=1", "INSERT INTO t VALUES (1)", "CREATE TABLE t (a)", "CREATE INDEX i ON t(a)", "ALTER TABLE t DROP COLUMN c", "ALTER TABLE t RENAME TO u", "PRAGMA writable_schema=1"]) expect(isAdditive(bad)).toBe(false);
});

test("a file with one forbidden statement runs NOTHING", async () => {
  const db = await pre();
  const r = await run((o) => applySql(db as unknown as WriteDb, "CREATE TABLE IF NOT EXISTS z1 (a);\nDROP TABLE accounts;", true, o));
  expect(r.code).toBe(1);
  expect(r.text).toContain("refused: DROP TABLE accounts");
  expect(await tables(db as unknown as WriteDb)).not.toContain("z1");
});

test("STOP CHECK 0: refuses when a WP3 table is missing", async () => {
  const db = await pre();
  await db.execute("DROP TABLE lifecycle_outbox");
  const r = await run((o) => applySql(db as unknown as WriteDb, "CREATE TABLE IF NOT EXISTS z1 (a)", true, o));
  expect(r.code).toBe(1);
  expect(r.text).toContain("STOP CHECK 0");
});

test("the shipped checkpoint file: dry run writes nothing; --apply creates the tables; a re-run is idempotent", async () => {
  const db = await pre();
  const w = db as unknown as WriteDb;
  const dry = await run((o) => main([CHECKPOINT], w, o));
  expect(dry.code).toBe(0);
  expect(dry.text).toContain("would run: CREATE TABLE IF NOT EXISTS account_revocations");
  expect(dry.text).toContain("dry run: 4 additive statement(s)");
  expect(await tables(w)).not.toContain("account_revocations");
  const a = await run((o) => main([CHECKPOINT, "--apply"], w, o));
  expect(a.text).toBe("applied 4 statement(s), 0 already present");
  expect(await tables(w)).toEqual(expect.arrayContaining(["account_revocations", "rp_session_revocations"]));
  expect((await run((o) => main([CHECKPOINT, "--apply"], w, o))).code).toBe(0);
});

test("a duplicate-column ALTER is ok, any other failure stops and says re-run", async () => {
  const db = await pre();
  const w = db as unknown as WriteDb;
  const alter = "ALTER TABLE refresh_tokens ADD COLUMN revoked_at TEXT;";
  expect((await run((o) => applySql(w, alter, true, o))).text).toBe("applied 0 statement(s), 1 already present");
  const r = await run((o) => applySql(w, "ALTER TABLE no_such_table ADD COLUMN c TEXT;", true, o));
  expect(r.code).toBe(1);
  expect(r.text).toContain("statement 1/1 failed");
});

test("--register-recipient: inserts once, idempotent, never prints verify_state", async () => {
  const db = await pre();
  const w = db as unknown as WriteDb;
  expect((await run((o) => registerRecipient(w, CLIENT, "meowsenger.alxnko.dev", false, o))).text).toContain("dry run");
  expect((await db.execute("SELECT COUNT(*) AS n FROM lifecycle_recipients")).rows[0]!.n).toBe(0);
  const a = await run((o) => registerRecipient(w, CLIENT, "meowsenger.alxnko.dev", true, o));
  expect(a).toEqual({ code: 0, text: "inserted 1" });
  const row = (await db.execute("SELECT * FROM lifecycle_recipients")).rows[0]!;
  expect(row.status).toBe("pending");
  expect(row.logout_uri).toBe("https://meowsenger.alxnko.dev/oidc/backchannel-logout");
  expect(String(row.verify_state).length).toBeGreaterThanOrEqual(43);
  const b = await run((o) => registerRecipient(w, CLIENT, "meowsenger.alxnko.dev", true, o));
  expect(b).toEqual({ code: 0, text: "exists status=pending" });
  expect(a.text + b.text).not.toContain(String(row.verify_state));
});

test("--register-recipient: ineligible client inserts 0 and fails (STOP); bad input is refused", async () => {
  const db = await pre(false);
  const w = db as unknown as WriteDb;
  const r = await run((o) => registerRecipient(w, CLIENT, "meowsenger.alxnko.dev", true, o));
  expect(r).toEqual({ code: 1, text: "refused: ineligible client" });
  await db.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes, first_party) VALUES (?, 'mw', 'acct_system', 'public', '[]', 1)", args: [CLIENT] });
  expect((await run((o) => registerRecipient(w, CLIENT, "meowsenger.alxnko.dev", true, o))).code).toBe(1); // public client
  expect((await run((o) => registerRecipient(w, "x'; DROP", "h", true, o))).text).toContain("refused");
  expect((await run((o) => registerRecipient(w, CLIENT, "evil.com/x", true, o))).text).toContain("refused");
  expect((await run((o) => main([], w, o))).code).toBe(1);
});

test("the shipped checkpoint file contains only additive statements", () => {
  for (const s of splitStatements(readFileSync(CHECKPOINT, "utf8"))) expect(isAdditive(s), s).toBe(true);
});

test("registration rejects cross-service, callback and existing endpoint drift, even on dry run", async () => {
  const db = await pre();
  const register = (host: string, apply = false) => run((o) => registerRecipient(db as unknown as WriteDb, CLIENT, host, apply, o));
  const host = "meowsenger.alxnko.dev";
  expect((await register("quiz-lc.alxnko.dev")).code).toBe(1);
  expect((await register(host, true)).code).toBe(0);
  await db.execute("UPDATE lifecycle_recipients SET events_uri = 'https://meowsenger.alxnko.dev/wrong'");
  expect((await register(host)).code).toBe(1);
  await db.execute("DELETE FROM lifecycle_recipients");
  await db.execute({ sql: "INSERT INTO oauth_client_redirect_uris VALUES (?, 'https://other.test/cb')", args: [CLIENT] });
  expect((await register(host)).code).toBe(1);
  expect((await register(host, true)).code).toBe(1);
});
