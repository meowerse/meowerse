import { test, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main, d1Args, JOB_ID, type D1 } from "../scripts/lifecycle-ops";

const SCHEMA_SQL = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const JOB = "job_" + "a".repeat(32); // legacy manual-SQL 32-hex id
const generatedJobId = () => "job_" + Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");

/** A fake remote D1: node:sqlite seeded from the shipped schema.sql, recording every command sent. */
function remote(opts: { users?: number; ddl?: string } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(opts.ddl ?? SCHEMA_SQL);
  for (let i = 0; i < (opts.users ?? 1); i++) db.exec(`INSERT INTO users (id, username, updated_at) VALUES ('u${i}', 'n${i}', 1)`);
  const sent: string[] = [];
  const d1: D1 = (sql) => {
    sent.push(sql);
    if (/^\s*select/i.test(sql)) return db.prepare(sql).all() as Record<string, unknown>[];
    db.exec(sql);
    return [];
  };
  return { db, d1, sent };
}
const go = (argv: string[], d1: D1) => { const l: string[] = []; const code = main(argv, d1, (x) => l.push(x)); return { code, text: l.join("\n") }; };
const now = Date.now();

test("every wrangler d1 invocation is --remote (a local read proves nothing)", () => {
  expect(d1Args("SELECT 1")).toEqual(["wrangler", "d1", "execute", "meowsenger", "--remote", "--json", "--command", "SELECT 1"]);
});

test("schema: matching DB passes and proves the remote database (database_id, users > 0)", () => {
  const r = go(["schema"], remote().d1);
  expect(r.code).toBe(0);
  expect(r.text).toMatch(/^database_id=[0-9a-f-]{36}\nusers=1\nschema_diff=none$/);
});

test("schema: users = 0 is not prod -> exit 1 before any diff", () => {
  const r = go(["schema"], remote({ users: 0 }).d1);
  expect(r.code).toBe(1);
  expect(r.text).toContain("STOP: users is empty");
});

test("schema: a missing table, column and index are reported; --allow-missing must cover them exactly or be a superset", () => {
  const t = remote();
  t.db.exec("DROP TABLE rp_logout_outbox; DROP INDEX idx_sessions_user; ALTER TABLE lifecycle_jobs DROP COLUMN parked_at");
  const r = go(["schema"], t.d1);
  expect(r.code).toBe(1);
  expect(r.text).toContain("schema_diff=idx_rp_logout_due,idx_sessions_user,lifecycle_jobs.parked_at,rp_logout_outbox");
  expect(go(["schema", "--allow-missing", "idx_rp_logout_due,idx_sessions_user,lifecycle_jobs.parked_at,rp_logout_outbox,lifecycle_inbox"], t.d1).code).toBe(0);
  expect(go(["schema", "--allow-missing", "rp_logout_outbox"], t.d1).code).toBe(1) // subset: not enough;
});

test("counts: pending / parked / completed / outbox, no subject ids", () => {
  const t = remote();
  const ins = (id: string, kind: string, extra: string) => t.db.exec(`INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at${extra ? ", " + extra.split("=")[0] : ""}) VALUES ('${id}', '${kind}', 'acct_secretsub_${id}', 'A', 1, 1${extra ? ", " + extra.split("=")[1] : ""})`);
  ins("job_p1", "purge", "");
  ins("job_p2", "revoke", "");
  ins(JOB, "purge", "parked_at=5");
  ins("job_d1", "purge", `done_at=${now - 3600_000}`);
  ins("job_d2", "revoke", `done_at=${now - 10 * 86400_000}`);
  t.db.exec(`INSERT INTO lifecycle_job_items (job_id, chat_id, op, next_attempt_at, category, dead_at) VALUES ('${JOB}', 'c1', 'erase', 1, 'do_unavailable', 9), ('job_p1', 'c2', 'erase', 1, NULL, NULL)`);
  t.db.exec("INSERT INTO erased_subjects (sub, erased_at, source) VALUES ('acct_secretsub01', 1, 'event')");
  t.db.exec("INSERT INTO rp_logout_outbox (session_id, revoked_at, sent_at) VALUES ('s1', 1, NULL), ('s2', 1, 2)");
  const r = go(["counts"], t.d1);
  expect(r.text).toBe([
    "pending_jobs=purge/A:1 revoke/A:1",
    "parked_jobs=purge/A:1",
    "dead_items=erase/do_unavailable:1",
    "live_items=1",
    "completed=last24h:1 last30d:2",
    "erased_subjects=1",
    "outbox=total:2 unsent:1",
  ].join("\n"));
  expect(r.text).not.toContain("acct_secretsub01");
});

test("counts: A4 state (schema-lifecycle.sql applied, the ALTER not yet) prints erased_subjects and exits 0", () => {
  const ddl = readFileSync(new URL("../schema-lifecycle.sql", import.meta.url), "utf8");
  const t = remote({ ddl: SCHEMA_SQL.slice(0, 0) + "CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT, avatar_url TEXT, verified INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT);" + ddl });
  const r = go(["counts"], t.d1);
  expect(r.code).toBe(0);
  expect(r.text).toContain("pending_jobs=absent");
  expect(r.text).toContain("parked_jobs=absent");
  expect(r.text).toContain("erased_subjects=0");
  expect(r.text).toContain("dead_items=absent");
  expect(r.text).toContain("outbox=absent");
});

test("preflight-meowsenger.sh: schema differs (1) and wrangler/network failure (2) are distinguished; 0 passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-"));
  const run = (code: number) => {
    const f = join(dir, `ops${code}.sh`);
    writeFileSync(f, `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
    return spawnSync("bash", [fileURLToPath(new URL("../../../infra/cloudflare/preflight-meowsenger.sh", import.meta.url))], { env: { ...process.env, LIFECYCLE_OPS: f }, encoding: "utf8" });
  };
  expect(run(0).status).toBe(0);
  const diff = run(1);
  expect([diff.status, diff.stderr]).toEqual([1, expect.stringContaining("schema differs")]);
  const net = run(2);
  expect([net.status, net.stderr]).toEqual([1, expect.stringContaining("NOT a schema verdict")]);
});

test("counts: an absent table is reported, not a crash (A4 accepts absent erased_subjects)", () => {
  const t = remote();
  t.db.exec("DROP TABLE erased_subjects");
  expect(go(["counts"], t.d1).text).toContain("erased_subjects=absent");
});

test("requeue: bad id and missing job are refused before any write; generated and legacy ids accepted", () => {
  const t = remote();
  const GEN = generatedJobId();
  expect(GEN).toHaveLength(26);
  expect(JOB_ID.test(GEN)).toBe(true);
  expect(JOB_ID.test(JOB)).toBe(true);
  for (const bad of [
    "", "job_x", "job_" + "A".repeat(32), "job_" + "a".repeat(21), "job_" + "a".repeat(23),
    "job_" + "a".repeat(31), "job_" + "a".repeat(33), "job_" + "g".repeat(32),
    "job_" + "a".repeat(21) + "+", "job_" + "a".repeat(21) + "/", "job_" + "a".repeat(21) + "=",
    `${GEN}'; DROP TABLE users;--`, `${JOB}'; DROP TABLE users;--`,
  ]) {
    expect(JOB_ID.test(bad)).toBe(false);
    expect(go(["requeue", bad], t.d1).code).toBe(1);
  }
  expect(JOB_ID.test("job_" + "a".repeat(21) + "_")).toBe(true); // base64url alphabet
  for (const id of [GEN, JOB]) {
    expect(go(["requeue", id], t.d1).text).toBe("refused: no such job");
  }
  expect(t.sent).toEqual([GEN, JOB].map((id) => `SELECT j.parked_at, j.done_at, (SELECT COUNT(*) FROM lifecycle_job_items i WHERE i.job_id = j.id AND i.dead_at IS NOT NULL) AS dead FROM lifecycle_jobs j WHERE j.id = '${id}'`));
});

test("requeue: refuses a job that is neither parked nor dead, or already done", () => {
  const t = remote();
  const GEN = generatedJobId();
  t.db.exec(`INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at) VALUES ('${GEN}', 'purge', 's', 'A', 1, 1)`);
  expect(go(["requeue", GEN], t.d1).text).toContain("neither parked nor has dead items");
  t.db.exec(`UPDATE lifecycle_jobs SET parked_at = 1, done_at = 2`);
  expect(go(["requeue", GEN], t.d1).text).toContain("already done");
  expect(t.sent.every((s) => /^\s*select/i.test(s))).toBe(true);
});

test("requeue: a parked job is requeued by the two runbook UPDATEs, with counts before and after", () => {
  const t = remote();
  const GEN = generatedJobId();
  t.db.exec(`INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at, parked_at, attempts, lease_owner, lease_until, last_error) VALUES ('${GEN}', 'purge', 's', 'A', 1, 1, 5, 14, 'old-owner', 99, 'do_call')`);
  t.db.exec(`INSERT INTO lifecycle_job_items (job_id, chat_id, op, attempts, next_attempt_at, category, dead_at) VALUES ('${GEN}', 'c1', 'erase', 14, 7, 'x', 9)`);
  const r = go(["requeue", GEN], t.d1);
  expect(r).toEqual({ code: 0, text: "before: parked=true done=false dead_items=1\nafter: parked=false done=false dead_items=0" });
  expect(t.db.prepare("SELECT attempts, lease_owner, lease_until, last_error FROM lifecycle_jobs").get()).toMatchObject({ attempts: 0, lease_owner: null, lease_until: null, last_error: null });
  expect(t.db.prepare("SELECT dead_at, attempts FROM lifecycle_job_items").get()).toMatchObject({ dead_at: null, attempts: 0 });
  expect(t.sent.filter((s) => /^\s*update/i.test(s))).toHaveLength(1); // both UPDATEs in ONE command
});

test("requeue: a job-level parked job (no dead items) is allowed and cleared", () => {
  const t = remote();
  t.db.exec(`INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at, parked_at, attempts, lease_owner, lease_until, last_error) VALUES ('${JOB}', 'revoke', 's', 'A', 1, 1, 5, 14, 'old-owner', 99, 'do_call')`);
  const r = go(["requeue", JOB], t.d1);
  expect(r).toEqual({ code: 0, text: "before: parked=true done=false dead_items=0\nafter: parked=false done=false dead_items=0" });
  expect(t.db.prepare("SELECT attempts, parked_at, lease_owner, lease_until, last_error FROM lifecycle_jobs").get()).toMatchObject({ attempts: 0, parked_at: null, lease_owner: null, lease_until: null, last_error: null });
});

test("drain-status prints unsent/total with the read time", () => {
  const t = remote();
  t.db.exec("INSERT INTO rp_logout_outbox (session_id, revoked_at) VALUES ('s1', 1)");
  expect(go(["drain-status"], t.d1).text).toMatch(/^unsent=1 total=1 read_at_ms=\d+$/);
  expect(go(["bogus"], t.d1).code).toBe(1);
});
