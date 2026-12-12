import { test, expect, vi } from "vitest";
import { stack, T0, RECIPIENT, SECRET, type Stack } from "./lstack";
import { minimiseDeletedAudit, AUDIT_MINIMISE_AFTER } from "../src/lifecycle";
import { scheduledHousekeeping } from "../src/housekeeping";
import { seedDeleteConfirmation } from "./helpers";
import { STATEMENTS } from "../src/db";
import { deleteAccount } from "../src/accounts";
import { createClient } from "@libsql/client";

vi.setConfig({ testTimeout: 60_000 });
const status = (s: Stack, body: unknown, basic: [string, string] | null = [RECIPIENT, SECRET]) =>
  s.call("/lifecycle/subject-status", { method: "POST", rawBody: JSON.stringify(body), ...(basic ? { basic } : {}) });
const A = "acct_alice0001", B = "acct_bob000001", G = "acct_gone00001";

async function world() {
  const s = await stack({ env: { OPS_ALERT_CHAT_ID: "42", TELEGRAM_BOT_TOKEN: "t" } });
  await s.recipient();
  await s.account(A, { username: "alice" });
  await s.account(B, { username: "bob" });
  return s;
}

test("subject-status: exact gone list; empty subs -> []; present accounts never listed", async () => {
  const s = await world();
  expect(await (await status(s, { subs: [A, G, B] })).json()).toEqual({ gone: [G], deleted_at: {}, revoked_before: {}, revoked_sessions: [] });
  expect(await (await status(s, { subs: [] })).json()).toEqual({ gone: [], deleted_at: {}, revoked_before: {}, revoked_sessions: [] });
  const r = await status(s, { subs: [A] });
  expect(r.headers.get("Cache-Control")).toBe("no-store");
});

test("subject-status: public client, wrong secret, non-recipient, no auth, non-Basic -> 401; pending/disabled recipients are accepted (A5)", async () => {
  const s = await world();
  expect((await status(s, { subs: [A] }, null)).status).toBe(401);
  expect((await status(s, { subs: [A] }, [RECIPIENT, "wrong"])).status).toBe(401);
  const bearer = await s.call("/lifecycle/subject-status", { method: "POST", rawBody: "{}", cookie: "" });
  expect(bearer.status).toBe(401);
  // Disabling event delivery (the documented rollback) must not disable restore protection.
  for (const st of ["pending", "disabled", "verified"]) {
    await s.raw.execute({ sql: "UPDATE lifecycle_recipients SET status = ?", args: [st] });
    expect((await status(s, { subs: [A] })).status, st).toBe(200);
  }
  for (const mut of ["UPDATE oauth_clients SET status = 'disabled'", "UPDATE oauth_clients SET owner_account_id = 'acct_alice0001'", "UPDATE oauth_clients SET deleted_at = datetime('now')"]) {
    await s.raw.execute(mut);
    expect((await status(s, { subs: [A] })).status, mut).toBe(401);
    await s.raw.execute({ sql: "UPDATE oauth_clients SET status = 'active', owner_account_id = 'acct_system', deleted_at = NULL WHERE client_id = ?", args: [RECIPIENT] });
  }
  await s.raw.execute({ sql: "UPDATE oauth_clients SET client_type = 'public' WHERE client_id = ?", args: [RECIPIENT] });
  expect((await status(s, { subs: [A] })).status).toBe(401);
  await s.raw.execute({ sql: "UPDATE oauth_clients SET client_type = 'confidential' WHERE client_id = ?", args: [RECIPIENT] });
  // a confidential client that is NOT a registered recipient
  await s.raw.execute("DELETE FROM lifecycle_recipients");
  expect((await status(s, { subs: [A] })).status).toBe(401);
});

test("subject-status: malformed bodies are 400 (101 subs, bad sub, extra keys, bad health)", async () => {
  const s = await world();
  expect((await status(s, { subs: Array.from({ length: 101 }, (_, i) => `acct_x${String(i).padStart(8, "0")}`) })).status).toBe(400);
  expect((await status(s, { subs: ["not a sub"] })).status).toBe(400);
  expect((await status(s, { subs: [], extra: 1 })).status).toBe(400);
  expect((await status(s, { subs: [], health: { open_jobs: -1, oldest_open_job_age_s: 0 } })).status).toBe(400);
  expect((await status(s, null)).status).toBe(400);
  expect((await status(s, { subs: Array.from({ length: 100 }, (_, i) => `acct_x${String(i).padStart(8, "0")}`) })).status).toBe(200);
});

test("subject-status: receiver health older than 24 h alerts once per day; fresh health never alerts", async () => {
  const s = await world();
  const tg: string[] = [];
  s.state.fetch = (u, i) => { if (u.includes("api.telegram.org")) tg.push(String(i.body)); return new Response('{"ok":true}'); };
  await status(s, { subs: [], health: { open_jobs: 3, oldest_open_job_age_s: 3600 } });
  expect(tg).toHaveLength(0);
  await status(s, { subs: [], health: { open_jobs: 3, oldest_open_job_age_s: 90000 } });
  await status(s, { subs: [], health: { open_jobs: 3, oldest_open_job_age_s: 90000 } });
  expect(tg).toHaveLength(1);
  expect(tg[0]).not.toContain("acct_");
  s.advance(86400 + 5);
  await status(s, { subs: [], health: { open_jobs: 4, oldest_open_job_age_s: 99000 } });
  expect(tg).toHaveLength(2);
});

test("subject-status: rate limit 30/h answers 429; 503 when the DB fails (never an empty gone list)", async () => {
  const s = await world();
  for (let i = 0; i < 30; i++) expect((await status(s, { subs: [A] })).status).toBe(200);
  const lim = await status(s, { subs: [A] });
  expect(lim.status).toBe(429);
  expect(lim.headers.get("Retry-After")).toBe("3600");
  s.advance(3601);
  s.ctl.fault = (kind, stmts) => { if (stmts.some((x) => x.sql.includes("FROM accounts WHERE id IN"))) throw new Error("db down"); };
  const r = await status(s, { subs: [A] });
  expect(r.status).toBe(503);
  expect(await r.json()).toEqual({ error: "temporarily_unavailable" });
});

test("subject-status: table absent (flag never on / pre-DDL) -> 401 or 503, never a false 'gone: []' for a verified recipient", async () => {
  const s = await world();
  await s.raw.execute("DROP TABLE lifecycle_recipients");
  const r = await status(s, { subs: [G] });
  expect([401, 503]).toContain(r.status);
});

// ---- audit minimisation (spec 6.3) -----------------------------------------------------------------------------------------

async function seedAudit(s: Stack, account: string, deletedAt: number) {
  await s.raw.execute({ sql: "INSERT INTO account_tombstones (account_id, deleted_at) VALUES (?, ?)", args: [account, deletedAt] });
  await s.raw.execute({ sql: "INSERT INTO audit_log (event, account_id, ip_trunc, ua_hash) VALUES ('login', ?, '203.0.113.0', 'uahash')", args: [account] });
  await s.raw.execute({ sql: "INSERT INTO audit_log (event, account_id, ip_trunc, ua_hash) VALUES ('account.delete', ?, '203.0.113.0', 'uahash')", args: [account] });
}

test("audit minimisation: day 29 untouched; day 31 IP/UA NULL, event rows remain; other accounts untouched; idempotent", async () => {
  const s = await stack();
  await seedAudit(s, A, T0);
  await seedAudit(s, B, T0 + 20 * 86400);
  await s.raw.execute("INSERT INTO audit_log (event, account_id, ip_trunc, ua_hash) VALUES ('login', 'acct_live00001', '198.51.100.0', 'keep')");
  expect(await minimiseDeletedAudit(s.db, T0 + 29 * 86400)).toBe(0);
  expect(await s.n("audit_log WHERE ip_trunc IS NOT NULL")).toBe(5);
  expect(await minimiseDeletedAudit(s.db, T0 + AUDIT_MINIMISE_AFTER + 86400)).toBe(1);
  expect(await s.n("audit_log WHERE account_id = ? AND ip_trunc IS NULL AND ua_hash IS NULL", [A])).toBe(2);
  expect(await s.n("audit_log WHERE account_id = ?", [A])).toBe(2); // the events themselves stay
  expect(await s.n("audit_log WHERE account_id = ? AND ip_trunc IS NOT NULL", [B])).toBe(2);
  expect(await s.n("audit_log WHERE account_id = 'acct_live00001' AND ip_trunc IS NOT NULL")).toBe(1);
  expect(await minimiseDeletedAudit(s.db, T0 + 40 * 86400)).toBe(0); // A is not picked again
  expect(await minimiseDeletedAudit(s.db, T0 + 60 * 86400)).toBe(1); // B is due now
});

test("audit minimisation runs from housekeeping and survives a missing table", async () => {
  const s = await stack();
  await seedAudit(s, A, T0);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await scheduledHousekeeping(s.deps, T0 + 31 * 86400);
  expect(await s.n("audit_log WHERE account_id = ? AND ip_trunc IS NULL", [A])).toBe(2);
  await s.raw.execute("DROP TABLE account_tombstones");
  expect(await minimiseDeletedAudit(s.db, T0 + 99 * 86400)).toBe(0);
});

// ---- schema parity (spec 11): the production DDL list must create every table deleteAccount touches ------------------------------

test("every table deleteAccount names exists in the production schema, and a recovery code is erased with the account", async () => {
  const created = new Set<string>();
  const fresh = createClient({ url: ":memory:" });
  for (const st of STATEMENTS) await fresh.execute(st);
  for (const r of (await fresh.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows) created.add(String(r.name));

  const s = await stack();
  const named = new Set<string>();
  s.ctl.fault = (_k, stmts) => { for (const st of stmts) for (const m of st.sql.matchAll(/\b(?:FROM|INTO|UPDATE|JOIN)\s+([a-z_]+)/gi)) named.add(m[1]!.toLowerCase()); };
  await s.recipient();
  await s.account(A, { username: "alice" });
  await s.raw.execute({ sql: "INSERT INTO recovery_codes (account_id, code_hash) VALUES (?, 'h')", args: [A] });
  await deleteAccount(s.db, A, undefined, await seedDeleteConfirmation(s.db, A, T0), { now: T0 });
  const missing = [...named].filter((t) => !["select", "sqlite_master", "set"].includes(t) && !created.has(t));
  expect(missing).toEqual([]);
  expect(named.has("recovery_codes")).toBe(true);
  expect(await s.n("recovery_codes WHERE account_id = ?", [A])).toBe(0);
});

test("receiver health: a failed Telegram send does not burn the day's slot", async () => {
  const s = await world();
  let ok = false;
  const tg: string[] = [];
  s.state.fetch = (u, i) => { if (u.includes("api.telegram.org")) { tg.push(String(i.body)); return new Response("{}", { status: ok ? 200 : 500 }); } return new Response("{}"); };
  const h = { subs: [], health: { open_jobs: 3, oldest_open_job_age_s: 90000 } };
  await status(s, h);
  ok = true;
  await status(s, h);
  await status(s, h);
  expect(tg).toHaveLength(2); // failed once, delivered once, then the daily limit holds
});
