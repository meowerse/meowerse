import { test, expect } from "vitest";
import { createClient } from "@libsql/client";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA, SEED } from "../src/db";
import { run, readOnly, journalBindingProblems, type ReadDb, type Deps } from "../scripts/schema-preflight";
import { d1Fake } from "./journalD1";

const REAL_ROOT = new URL("../../../", import.meta.url).pathname;
const REAL_ID = "11111111-2222-3333-4444-555555555555";
const SHIPPED_ID = "147d9f84-ffec-4f43-ac57-e0fdadb8e322";
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const now = () => Math.floor(Date.now() / 1000);

/** A temp repo root with Auth's real config (journal database_id replaced), the shipped journal DDL, and one other worker. */
function root(o: { id?: string; other?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jpf-"));
  for (const d of ["workers/auth", "workers/meowsenger"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "workers/auth/wrangler.jsonc"), readFileSync(join(REAL_ROOT, "workers/auth/wrangler.jsonc"), "utf8").replace(SHIPPED_ID, o.id ?? REAL_ID));
  writeFileSync(join(dir, "workers/auth/journal-d1.sql"), readFileSync(join(REAL_ROOT, "workers/auth/journal-d1.sql"), "utf8"));
  writeFileSync(join(dir, "workers/meowsenger/wrangler.jsonc"), o.other ?? '{ "name": "meowsenger" }');
  return dir + "/";
}

async function exec(rootDir: string, o: { secrets?: boolean; meta?: Record<string, number>; dropTable?: string; pending?: { n: number; oldest: number } } = {}) {
  const j = d1Fake();
  if (o.dropTable) j.db.exec(`DROP TABLE ${o.dropTable}`);
  for (const [k, v] of Object.entries(o.meta ?? { complete_seq: 5, complete_through: now() - 60 })) j.db.exec(`INSERT INTO journal_meta VALUES ('${k}', ${v})`);
  const sent: string[][] = [];
  const wrangler: Deps["wrangler"] = (_w, args) => {
    sent.push(args);
    if (args[0] === "secret") return o.secrets === false ? "[]" : '[{"name":"JOURNAL_KEY","type":"secret_text"}]';
    return JSON.stringify([{ results: j.db.prepare(args[args.length - 1]!).all(), success: true }]);
  };
  const raw = createClient({ url: ":memory:" });
  for (const s of [...SCHEMA, ...SEED]) await raw.execute(s);
  if (o.pending) await raw.execute({ sql: "INSERT INTO journal_pending (id, at, kind, body) VALUES ('jr_p', ?, 'client_deleted', '{}')", args: [o.pending.oldest] });
  const lines: string[] = [];
  const code = await run(["--journal"], { db: o.pending ? readOnly(raw as unknown as ReadDb) : undefined, fetch, wrangler, out: (l) => lines.push(l), rootDir });
  return { code, text: lines.join("\n"), sent };
}

test("a config still carrying the placeholder id: --journal fails (synthetic fixture)", async () => {
  const r = await exec(root({ id: PLACEHOLDER_ID }));
  expect(r.code).toBe(1);
  expect(r.text).toContain("journal_binding=PLACEHOLDER_ID");
});

test("the shipped config has a real (non-placeholder, UUID-shaped) journal database_id", () => {
  const cfg = readFileSync(join(REAL_ROOT, "workers/auth/wrangler.jsonc"), "utf8");
  const id = /"binding":\s*"JOURNAL_DB"[^}]*"database_id":\s*"([^"]*)"/.exec(cfg)?.[1];
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(id).not.toBe(PLACEHOLDER_ID);
});

test("a provisioned journal passes: binding, secret NAME, remote schema, fresh checkpoint; only SELECT/secret-list reach wrangler", async () => {
  const r = await exec(root());
  expect(r.text).toContain("journal_binding=ok");
  expect(r.text).toContain("secret auth.JOURNAL_KEY present");
  expect(r.text).toContain("journal_d1_schema_diff=none");
  expect(r.text).toMatch(/journal_checkpoint complete_seq=5 age_s=\d+/);
  expect(r.code).toBe(0);
  for (const a of r.sent.filter((x) => x[0] === "d1")) {
    expect(a).toContain("--remote");
    expect(a[a.length - 1]).toMatch(/^SELECT /);
  }
});

test("each failure is reported: missing key, missing journal table, stale or absent checkpoint, lagging pending, second binder", async () => {
  expect((await exec(root(), { secrets: false })).text).toContain("secret auth.JOURNAL_KEY MISSING");
  expect((await exec(root(), { dropTable: "journal" })).text).toContain("journal_d1_schema_diff=idx_journal_at,idx_journal_seq,journal");
  expect((await exec(root(), { meta: { complete_seq: 5, complete_through: now() - 3600 } })).text).toContain("STALE");
  expect((await exec(root(), { meta: {} })).text).toContain("age_s=none STALE");
  const lag = await exec(root(), { pending: { n: 1, oldest: now() - 7200 } });
  expect(lag.code).toBe(1);
  expect(lag.text).toMatch(/journal_pending=1 oldest_age_s=\d+/);
  const two = await exec(root({ other: '{ "d1_databases": [{ "binding": "J", "database_name": "meowerse-auth-journal", "database_id": "x" }] }' }));
  expect(two.code).toBe(1);
  expect(two.text).toContain("journal_bound_elsewhere=workers/meowsenger/wrangler.jsonc");
});

test("journalBindingProblems: missing binding, wrong database name", () => {
  expect(journalBindingProblems('{ "name": "x" }', [])).toEqual(["journal_binding=MISSING"]);
  expect(journalBindingProblems('{ "d1_databases": [{ "binding": "JOURNAL_DB", "database_name": "other", "database_id": "abc" }] }', [])).toEqual(["journal_binding=WRONG_DATABASE_NAME"]);
});
