import { test, expect, vi } from "vitest";
import { createClient } from "@libsql/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA, SEED } from "../src/db";
import { sha256Hex } from "../src/crypto";
import { listManagementTokens, verifyManagementToken } from "../src/dashboard";
import { main, type WriteDb } from "../scripts/apply-management-tokens";
import { authSchemaDiff, readOnly, run as preflightRun, MEOWSENGER_CLIENT, type ReadDb } from "../scripts/schema-preflight";
import type { DbClient } from "../src/types";

const ROOT = new URL("../../../", import.meta.url).pathname;
const OWNER = "acct_migration01";
const LEGACY_TOKEN = "mgmt_rehearsal_legacy";
const NOW = 1_800_000_000;

vi.setConfig({ testTimeout: 60_000 });

async function baseDb() {
  const dir = mkdtempSync(join(tmpdir(), "mgmt-migration-"));
  const db = createClient({ url: `file:${join(dir, "auth.db")}` });
  for (const stmt of SCHEMA.filter((s) => !/management_tokens|idx_mgmt_tokens/.test(s))) await db.execute(stmt);
  for (const stmt of SEED) await db.execute(stmt);
  await db.execute(`CREATE TABLE management_tokens (
    token_hash TEXT PRIMARY KEY, owner_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    label TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), revoked_at TEXT
  )`);
  await db.execute({ sql: "INSERT INTO accounts (id, username) VALUES (?, 'legacy')", args: [OWNER] });
  await db.execute({
    sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes, first_party) VALUES (?, 'mw', 'acct_system', 'confidential', '[\"openid\",\"profile\",\"verified\"]', 0)",
    args: [MEOWSENGER_CLIENT],
  });
  await db.execute({ sql: "INSERT INTO oauth_client_redirect_uris VALUES (?, 'https://meowsenger.alxnko.dev/auth/callback')", args: [MEOWSENGER_CLIENT] });
  await db.execute({
    sql: "INSERT INTO management_tokens (token_hash, owner_account_id, label) VALUES (?, ?, 'existing ci')",
    args: [await sha256Hex(LEGACY_TOKEN), OWNER],
  });
  return db;
}

const run = async (f: (out: (l: string) => void) => Promise<number>) => {
  const lines: string[] = [];
  const code = await f((l) => lines.push(l));
  return { code, text: lines.join("\n") };
};

const objects = async (db: ReturnType<typeof createClient>, type: string) =>
  (await db.execute({ sql: "SELECT name FROM sqlite_master WHERE type = ? AND name IN ('idx_mgmt_tokens_id','idx_mgmt_tokens_owner','trg_mgmt_tokens_id')", args: [type] })).rows.map((r) => String(r.name));

test("dry run is read-only; --apply migrates a legacy row, old-worker inserts get an id, preflight passes, re-run is idempotent", async () => {
  const raw = await baseDb();
  const db = raw as unknown as WriteDb;
  const beforeDdl = String((await raw.execute("SELECT sql FROM sqlite_master WHERE name = 'management_tokens'")).rows[0]!.sql);

  const dry = await run((o) => main([], db, o));
  expect(dry.code).toBe(0);
  expect(dry.text).toContain("would add column: id");
  expect(dry.text).toContain("would add column: scopes");
  expect(dry.text).toContain("would add column: expires_at");
  expect(dry.text).toContain("would add column: last_used_at");
  expect(dry.text).toContain("would backfill NULL token ids");
  expect(dry.text).toContain("would create index: idx_mgmt_tokens_id");
  expect(dry.text).toContain("would create index: idx_mgmt_tokens_owner");
  expect(dry.text).toContain("would create trigger: trg_mgmt_tokens_id");
  expect(dry.text).toContain("dry run: no changes made");
  expect((await raw.execute("SELECT name FROM pragma_table_info('management_tokens')")).rows.map((r) => String(r.name))).not.toContain("id");
  expect(await objects(raw, "index")).toEqual([]);
  expect(await objects(raw, "trigger")).toEqual([]);
  expect(String((await raw.execute("SELECT sql FROM sqlite_master WHERE name = 'management_tokens'")).rows[0]!.sql)).toBe(beforeDdl);

  const applied = await run((o) => main(["--apply"], db, o));
  expect(applied.code).toBe(0);
  expect(applied.text).toContain("added column id");
  expect(applied.text).toContain("added column scopes");
  expect(applied.text).toContain("added column expires_at");
  expect(applied.text).toContain("added column last_used_at");
  expect(applied.text).toContain("backfilled 1 NULL id row(s)");
  expect(applied.text).toContain("postconditions ok");
  expect(applied.text).toContain("columns=4/4 indexes=2/2 trigger=present missing_ids=0");

  const row = (await raw.execute({ sql: "SELECT * FROM management_tokens WHERE token_hash = ?", args: [await sha256Hex(LEGACY_TOKEN)] })).rows[0]!;
  expect(row.id).toMatch(/^mt_[0-9a-f]{24}$/);
  expect(row.scopes).toBe('["clients:write"]');
  expect(row.expires_at).toBeNull();
  expect(row.last_used_at).toBeNull();
  expect(row.revoked_at).toBeNull();
  expect(await verifyManagementToken(raw as unknown as DbClient, LEGACY_TOKEN, NOW)).toBe(OWNER);
  expect(await listManagementTokens(raw as unknown as DbClient, OWNER, NOW)).toEqual([
    expect.objectContaining({ id: row.id, name: "existing ci", legacy: true, expiresAt: null, scopes: ["clients:write"] }),
  ]);

  const oldWorkerHash = await sha256Hex("mgmt_rehearsal_old_worker");
  await raw.execute({
    sql: "INSERT INTO management_tokens (token_hash, owner_account_id, label) VALUES (?, ?, 'old worker')",
    args: [oldWorkerHash, OWNER],
  });
  const inserted = (await raw.execute({ sql: "SELECT * FROM management_tokens WHERE token_hash = ?", args: [oldWorkerHash] })).rows[0]!;
  expect(inserted.id).toMatch(/^mt_[0-9a-f]{24}$/);
  expect(inserted.scopes).toBe('["clients:write"]');
  expect(inserted.expires_at).toBeNull();

  // Preflight expectations after the migration.
  expect(await authSchemaDiff(raw as unknown as ReadDb)).toEqual([]);
  const pre = await (async () => {
    const lines: string[] = [];
    const code = await preflightRun([], {
      db: readOnly(raw as unknown as ReadDb),
      fetch,
      wrangler: () => "",
      out: (l) => lines.push(l),
      rootDir: ROOT,
    });
    return { code, text: lines.join("\n") };
  })();
  expect(pre.code).toBe(0);
  expect(pre.text).toContain("schema_diff=none");
  expect(pre.text).toContain("mgmt_token_missing_ids=0");
  expect(pre.text).toContain("mgmt_token_id_trigger=present");

  const again = await run((o) => main(["--apply"], db, o));
  expect(again.code).toBe(0);
  expect(again.text).toContain("skip column id (already present)");
  expect(again.text).toContain("skip column scopes (already present)");
  expect(again.text).toContain("skip column expires_at (already present)");
  expect(again.text).toContain("skip column last_used_at (already present)");
  expect(again.text).toContain("backfilled 0 NULL id row(s)");
  expect(again.text).toContain("postconditions ok");
  const after = (await raw.execute("SELECT id FROM management_tokens ORDER BY created_at, token_hash")).rows.map((r) => String(r.id));
  expect(after).toHaveLength(2);
  expect(after.every((id) => /^mt_[0-9a-f]{24}$/.test(id))).toBe(true);

  const dryAgain = await run((o) => main([], db, o));
  expect(dryAgain.code).toBe(0);
  expect(dryAgain.text).toContain("already applied: columns=4/4 indexes=2/2 trigger=present missing_ids=0");
});

test("partial application (some columns/index already present) is completed idempotently", async () => {
  const raw = await baseDb();
  await raw.execute("ALTER TABLE management_tokens ADD COLUMN id TEXT");
  await raw.execute('ALTER TABLE management_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT \'["clients:write"]\'');
  await raw.execute("CREATE INDEX idx_mgmt_tokens_owner ON management_tokens(owner_account_id, revoked_at)");

  const applied = await run((o) => main(["--apply"], raw as unknown as WriteDb, o));
  expect(applied.code).toBe(0);
  expect(applied.text).toContain("skip column id (already present)");
  expect(applied.text).toContain("skip column scopes (already present)");
  expect(applied.text).toContain("added column expires_at");
  expect(applied.text).toContain("added column last_used_at");
  expect(applied.text).toContain("backfilled 1 NULL id row(s)");
  expect(applied.text).toContain("postconditions ok");
  expect((await objects(raw, "index")).sort()).toEqual(["idx_mgmt_tokens_id", "idx_mgmt_tokens_owner"]);
  expect(await objects(raw, "trigger")).toEqual(["trg_mgmt_tokens_id"]);
  const row = (await raw.execute({ sql: "SELECT * FROM management_tokens WHERE token_hash = ?", args: [await sha256Hex(LEGACY_TOKEN)] })).rows[0]!;
  expect(row.id).toMatch(/^mt_[0-9a-f]{24}$/);
});

test("missing base table stops both dry run and --apply without creating anything", async () => {
  const raw = createClient({ url: ":memory:" });
  const out = await run((o) => main([], raw as unknown as WriteDb, o));
  expect(out.code).toBe(1);
  expect(out.text).toContain("STOP: management_tokens table is missing");
  const applied = await run((o) => main(["--apply"], raw as unknown as WriteDb, o));
  expect(applied.code).toBe(1);
  expect(applied.text).toContain("STOP: management_tokens table is missing");
  expect((await raw.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'management_tokens'")).rows).toEqual([]);
});

test("postcondition verification fails nonzero when the trigger is not created", async () => {
  const raw = await baseDb();
  const base = raw as unknown as WriteDb;
  const broken: WriteDb = {
    execute: async (q) => {
      const sql = typeof q === "string" ? q : q.sql;
      if (/^\s*CREATE\s+TRIGGER\b/i.test(sql)) return { rows: [], rowsAffected: 0 };
      return base.execute(q);
    },
  };
  const r = await run((o) => main(["--apply"], broken, o));
  expect(r.code).toBe(1);
  expect(r.text).toContain("trigger=missing");
  expect(r.text).toContain("FAILED postcondition: missing trigger trg_mgmt_tokens_id");
});

test("postcondition verification rejects malformed existing trigger or index metadata", async () => {
  const raw = await baseDb();
  const db = raw as unknown as WriteDb;
  expect((await run((o) => main(["--apply"], db, o))).code).toBe(0);
  await raw.execute("DROP TRIGGER trg_mgmt_tokens_id");
  await raw.execute("CREATE TRIGGER trg_mgmt_tokens_id AFTER INSERT ON management_tokens BEGIN SELECT 1; END");
  await raw.execute("DROP INDEX idx_mgmt_tokens_id");
  await raw.execute("CREATE INDEX idx_mgmt_tokens_id ON management_tokens(id)");
  const applied = await run((o) => main(["--apply"], db, o));
  expect(applied.code).toBe(1);
  expect(applied.text).toContain("index idx_mgmt_tokens_id is not a unique index on management_tokens(id)");
  expect(applied.text).toContain("trigger trg_mgmt_tokens_id has unexpected definition");
  const dry = await run((o) => main([], db, o));
  expect(dry.code).toBe(1);
  expect(dry.text).toContain("trigger trg_mgmt_tokens_id has unexpected definition");
});

test("usage rejects unexpected arguments", async () => {
  const raw = await baseDb();
  const r = await run((o) => main(["--drop"], raw as unknown as WriteDb, o));
  expect(r.code).toBe(1);
  expect(r.text).toContain("usage: apply-management-tokens.ts [--apply]");
});
