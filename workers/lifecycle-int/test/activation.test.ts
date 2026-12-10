import { afterEach, describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { makeWorld, statements, type World } from "../src/world";

const ALICE = "acct_alice0000001";
let w: World;
afterEach(async () => { await w?.close(); });
const file = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const mwTables = () => new Set(w.rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => String(r.name)));
const authTables = async () => new Set((await w.q("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => String(r.name)));

// H0 (part 1): activation from the shipped .sql files, in runbook order. C1's preflight functions are NOT merged yet: the schema
// check below is an inline sqlite_master/table_info stand-in for them (listed as unresolved in the PR body).
describe("H0 activation from the real files", () => {
  test("Meowsenger: the new code fails closed on a pre-activation D1; the shipped files (ALTER re-run harmless) fix it", async () => {
    w = await makeWorld({ mwPre: true, mwFlags: { LIFECYCLE_RECEIVER: "1" } });
    await w.account(ALICE, "alice", "alice-password-1");
    expect([...mwTables()].filter((t) => ["erased_subjects", "rp_logout_outbox", "lifecycle_job_items"].includes(t))).toEqual([]);
    expect(w.rows("PRAGMA table_info(lifecycle_jobs)").some((c) => c.name === "parked_at")).toBe(false);

    // Login: never a session (the callback guard reads erased_subjects and fails closed).
    const pre = await w.signIn((await w.authSession(ALICE)).raw);
    expect(pre.res.status).not.toBe(200);
    expect(pre.res.status).not.toBe(302);
    expect(pre.cookie).toBeNull();
    expect(w.nM("sessions")).toBe(0);

    // Runbook order (deploy order 1-3). Every file is idempotent; the ALTER re-run raises only "duplicate column name".
    for (const f of ["schema-lifecycle.sql", "schema-lifecycle-2.sql"]) for (const s of statements(file(`../../meowsenger/${f}`))) w.sql.exec(s);
    const alter = statements(file("../../meowsenger/schema-lifecycle-2-alter.sql"));
    for (const s of alter) w.sql.exec(s);
    for (const f of ["schema-lifecycle.sql", "schema-lifecycle-2.sql"]) for (const s of statements(file(`../../meowsenger/${f}`))) w.sql.exec(s);
    for (const s of alter) expect(() => w.sql.exec(s)).toThrow(/duplicate column name/);
    // Verify step (runbook step 4).
    expect(w.rows("PRAGMA table_info(lifecycle_jobs)").some((c) => c.name === "parked_at")).toBe(true);
    expect(w.rows("SELECT name FROM sqlite_master WHERE name IN ('erased_subjects','rp_logout_outbox','lifecycle_job_items')")).toHaveLength(3);

    const post = await w.signIn((await w.authSession(ALICE)).raw);
    expect(post.cookie).toBeTruthy();
    // The logout path (outbox) and the job runner now work.
    expect((await w.mwCall("/auth/logout", { method: "POST", cookie: post.cookie!, body: {} })).status).toBeLessThan(300);
    expect(w.nM("rp_logout_outbox")).toBe(1);
    await w.crons.mw();
    expect(await w.nA("rp_session_revocations")).toBe(1);
  });

  test("Auth: sign-out-everywhere errors atomically without the checkpoint tables; the shipped file (re-run harmless) fixes it", async () => {
    w = await makeWorld({ authPre: true });
    await w.account(ALICE, "alice", "alice-password-1");
    const s1 = await w.authSession(ALICE);
    const s2 = await w.authSession(ALICE);
    expect((await authTables()).has("account_revocations")).toBe(false);
    expect((await authTables()).has("rp_session_revocations")).toBe(false);
    const live = () => w.nA("sessions WHERE account_id = ? AND revoked_at IS NULL", [ALICE]);
    expect(await live()).toBe(2);

    // The checkpoint is written in the same batch: with the table missing the whole revoke fails, nothing is half done.
    const r = await w.authCall("/api/account/sessions/revoke-all", { sess: s1.raw, body: { csrf: s1.csrf } }).catch((e) => e as Error);
    expect(r instanceof Response ? r.status : 500).toBeGreaterThanOrEqual(500);
    expect(await live()).toBe(2);
    expect(await w.nA("sessions WHERE account_id = ? AND id_hash IN (?, ?)", [ALICE, s1.hash, s2.hash])).toBe(2);

    const sqlFile = statements(file("../../auth/schema-lifecycle-checkpoint.sql"));
    for (const s of sqlFile) await w.raw.execute(s);
    for (const s of sqlFile) await w.raw.execute(s); // idempotent re-run
    expect((await w.q("SELECT name FROM sqlite_master WHERE name IN ('account_revocations','rp_session_revocations','account_tombstones')")).length).toBe(3);
    // STOP CHECK 2: the PROBE body answers 200 as the Meowsenger client.
    const probe = await w.bridge("https://auth.test/lifecycle/subject-status", {
      method: "POST", headers: { Authorization: "Basic " + btoa("mw_meowsenger:mws_harness_secret"), "Content-Type": "application/json" },
      body: JSON.stringify({ subs: ["acct_probe00001"], sessions: ["0".repeat(64)] }),
    });
    expect(probe.status).toBe(200);
    const ok = await w.authCall("/api/account/sessions/revoke-all", { sess: s1.raw, body: { csrf: s1.csrf } });
    expect(ok.status).toBe(200);
    expect(await w.nA("account_revocations WHERE account_id = ?", [ALICE])).toBe(1);
  });
});
