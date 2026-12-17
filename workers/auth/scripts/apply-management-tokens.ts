/**
 * Owner-run, additive, interruption-safe migration for management_tokens (production runs SKIP_MIGRATIONS=1).
 * Connection comes from the environment and is never printed: DATABASE_URL, DATABASE_AUTH_TOKEN (same names as
 * schema-preflight.ts). DRY BY DEFAULT: without `--apply` it only reads the schema and prints the plan.
 *
 *   bun workers/auth/scripts/apply-management-tokens.ts           # dry-run / read-only check
 *   bun workers/auth/scripts/apply-management-tokens.ts --apply   # apply missing pieces, then verify postconditions
 *
 * Never drops anything. Checks pragma_table_info before each ADD COLUMN so existing columns are skipped (safe after a
 * partial apply), backfills NULL public ids, creates the two indexes and AFTER INSERT trigger IF NOT EXISTS, and
 * verifies 4 columns, 2 indexes, the trigger and 0 NULL ids before exiting 0.
 */
import { createClient } from "@libsql/client";

export interface WriteDb {
  execute(q: string | { sql: string; args?: unknown[] }): Promise<{ rows: Record<string, unknown>[]; rowsAffected?: number }>;
}

const COLUMNS: { name: string; ddl: string }[] = [
  { name: "id", ddl: "ALTER TABLE management_tokens ADD COLUMN id TEXT" },
  { name: "scopes", ddl: 'ALTER TABLE management_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT \'["clients:write"]\'' },
  { name: "expires_at", ddl: "ALTER TABLE management_tokens ADD COLUMN expires_at INTEGER" },
  { name: "last_used_at", ddl: "ALTER TABLE management_tokens ADD COLUMN last_used_at INTEGER" },
];
const INDEXES: { name: string; ddl: string }[] = [
  { name: "idx_mgmt_tokens_id", ddl: "CREATE UNIQUE INDEX IF NOT EXISTS idx_mgmt_tokens_id ON management_tokens(id)" },
  { name: "idx_mgmt_tokens_owner", ddl: "CREATE INDEX IF NOT EXISTS idx_mgmt_tokens_owner ON management_tokens(owner_account_id, revoked_at)" },
];
const TRIGGER_NAME = "trg_mgmt_tokens_id";
const TRIGGER_DDL = `CREATE TRIGGER IF NOT EXISTS trg_mgmt_tokens_id
AFTER INSERT ON management_tokens
WHEN NEW.id IS NULL
BEGIN
  UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE token_hash = NEW.token_hash;
END`;
const BACKFILL = "UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE id IS NULL";

function firstLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";
}

async function tableExists(db: WriteDb): Promise<boolean> {
  return (await db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'management_tokens'")).rows.length > 0;
}

async function columns(db: WriteDb): Promise<Set<string>> {
  const rows = (await db.execute("SELECT name FROM pragma_table_info('management_tokens')")).rows;
  return new Set(rows.map((r) => String(r.name)));
}

async function objects(db: WriteDb, type: "index" | "trigger", names: string[]): Promise<Set<string>> {
  const sql = `SELECT name FROM sqlite_master WHERE type = ? AND name IN (${names.map(() => "?").join(",")})`;
  const rows = (await db.execute({ sql, args: [type, ...names] })).rows;
  return new Set(rows.map((r) => String(r.name)));
}

async function objectSql(db: WriteDb, type: "index" | "trigger", name: string): Promise<string> {
  const rows = (await db.execute({ sql: "SELECT sql FROM sqlite_master WHERE type = ? AND name = ?", args: [type, name] })).rows;
  return String(rows[0]?.sql ?? "");
}

async function columnMetadata(db: WriteDb): Promise<Map<string, { type: string; notnull: number; dflt: string }>> {
  const rows = (await db.execute("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('management_tokens')")).rows;
  return new Map(
    rows.map((r) => [String(r.name), { type: String(r.type ?? "").toUpperCase(), notnull: Number(r.notnull ?? 0), dflt: String(r.dflt_value ?? "") }]),
  );
}

async function metadataProblems(db: WriteDb): Promise<string[]> {
  const problems: string[] = [];
  const cols = await columnMetadata(db);
  const expected: { name: string; type: string; notnull?: number; dfltIncludes?: string }[] = [
    { name: "id", type: "TEXT" },
    { name: "scopes", type: "TEXT", notnull: 1, dfltIncludes: '["clients:write"]' },
    { name: "expires_at", type: "INTEGER" },
    { name: "last_used_at", type: "INTEGER" },
  ];
  for (const col of expected) {
    const actual = cols.get(col.name);
    if (!actual) continue;
    if (actual.type !== col.type) problems.push(`column ${col.name} type=${actual.type || "?"} expected ${col.type}`);
    if (col.notnull !== undefined && actual.notnull !== col.notnull) problems.push(`column ${col.name} notnull=${actual.notnull} expected ${col.notnull}`);
    if (col.dfltIncludes && !actual.dflt.includes(col.dfltIncludes)) problems.push(`column ${col.name} default=${actual.dflt || "none"} expected ${col.dfltIncludes}`);
  }
  const idIndex = await objectSql(db, "index", "idx_mgmt_tokens_id");
  if (idIndex && !/CREATE\s+UNIQUE\s+INDEX\s+\S+\s+ON\s+management_tokens\s*\(\s*id\s*\)/i.test(idIndex)) {
    problems.push("index idx_mgmt_tokens_id is not a unique index on management_tokens(id)");
  }
  const ownerIndex = await objectSql(db, "index", "idx_mgmt_tokens_owner");
  if (ownerIndex && !/ON\s+management_tokens\s*\(\s*owner_account_id\s*,\s*revoked_at\s*\)/i.test(ownerIndex)) {
    problems.push("index idx_mgmt_tokens_owner does not cover (owner_account_id, revoked_at)");
  }
  const triggerSql = await objectSql(db, "trigger", TRIGGER_NAME);
  if (
    triggerSql &&
    !(
      /AFTER\s+INSERT\s+ON\s+management_tokens/i.test(triggerSql) &&
      /WHEN\s+NEW\.id\s+IS\s+NULL/i.test(triggerSql) &&
      /UPDATE\s+management_tokens\s+SET\s+id\s*=\s*'mt_'\s*\|\|\s*lower\(\s*hex\(\s*randomblob\(\s*12\s*\)\s*\)\s*\)\s+WHERE\s+token_hash\s*=\s*NEW\.token_hash/i.test(triggerSql)
    )
  ) {
    problems.push(`trigger ${TRIGGER_NAME} has unexpected definition`);
  }
  return problems;
}

async function nullIds(db: WriteDb): Promise<number> {
  return Number((await db.execute("SELECT COUNT(*) AS n FROM management_tokens WHERE id IS NULL")).rows[0]?.n ?? 0);
}

async function verify(db: WriteDb, out: (l: string) => void): Promise<number> {
  const haveCols = await columns(db);
  const missingCols = COLUMNS.map((c) => c.name).filter((name) => !haveCols.has(name));
  const haveIndexes = await objects(db, "index", INDEXES.map((i) => i.name));
  const missingIndexes = INDEXES.map((i) => i.name).filter((name) => !haveIndexes.has(name));
  const trigger = (await objects(db, "trigger", [TRIGGER_NAME])).has(TRIGGER_NAME);
  const missing = haveCols.has("id") ? await nullIds(db) : -1;
  const metadata = await metadataProblems(db);
  out(
    `management_tokens: columns=${COLUMNS.length - missingCols.length}/4 indexes=${INDEXES.length - missingIndexes.length}/2 ` +
      `trigger=${trigger ? "present" : "missing"} missing_ids=${missing < 0 ? "unknown" : missing}`,
  );
  if (missingCols.length || missingIndexes.length || !trigger || missing !== 0 || metadata.length) {
    if (missingCols.length) out(`FAILED postcondition: missing columns ${missingCols.join(",")}`);
    if (missingIndexes.length) out(`FAILED postcondition: missing indexes ${missingIndexes.join(",")}`);
    if (!trigger) out(`FAILED postcondition: missing trigger ${TRIGGER_NAME}`);
    if (missing !== 0) out(`FAILED postcondition: missing_ids=${missing < 0 ? "unknown" : missing}`);
    for (const problem of metadata) out(`FAILED postcondition: ${problem}`);
    return 1;
  }
  out("postconditions ok");
  return 0;
}

export async function applyManagementTokens(db: WriteDb, apply: boolean, out: (l: string) => void): Promise<number> {
  try {
    if (!(await tableExists(db))) {
      out("STOP: management_tokens table is missing; apply the base schema first");
      return 1;
    }
    const haveCols = await columns(db);
    const missingCols = COLUMNS.filter((c) => !haveCols.has(c.name));
    const haveIndexes = await objects(db, "index", INDEXES.map((i) => i.name));
    const missingIndexes = INDEXES.filter((i) => !haveIndexes.has(i.name));
    const haveTrigger = (await objects(db, "trigger", [TRIGGER_NAME])).has(TRIGGER_NAME);
    const haveId = haveCols.has("id");
    const missing = haveId ? await nullIds(db) : undefined;

    if (!apply) {
      if (!missingCols.length && !missingIndexes.length && haveTrigger && missing === 0) {
        const metadata = await metadataProblems(db);
        if (metadata.length > 0) {
          for (const problem of metadata) out(`FAILED postcondition: ${problem}`);
          return 1;
        }
        out("already applied: columns=4/4 indexes=2/2 trigger=present missing_ids=0");
        return 0;
      }
      for (const c of missingCols) out(`would add column: ${c.name}`);
      if (!haveId) out("would backfill NULL token ids");
      else if ((missing ?? 0) > 0) out(`would backfill ${missing} NULL token id row(s)`);
      for (const i of missingIndexes) out(`would create index: ${i.name}`);
      if (!haveTrigger) out(`would create trigger: ${TRIGGER_NAME}`);
      out("dry run: no changes made; re-run with --apply");
      return 0;
    }

    for (const c of COLUMNS) {
      if ((await columns(db)).has(c.name)) {
        out(`skip column ${c.name} (already present)`);
        continue;
      }
      try {
        await db.execute(c.ddl);
        out(`added column ${c.name}`);
      } catch (e) {
        if (/duplicate column name/i.test(firstLine(e))) {
          out(`skip column ${c.name} (already present)`);
          continue;
        }
        out(`FAILED adding column ${c.name}: ${firstLine(e)}`);
        return 1;
      }
    }
    try {
      const r = await db.execute(BACKFILL);
      out(`backfilled ${Number(r.rowsAffected ?? 0)} NULL id row(s)`);
    } catch (e) {
      out(`FAILED backfilling token ids: ${firstLine(e)}`);
      return 1;
    }
    for (const i of INDEXES) {
      try {
        await db.execute(i.ddl);
      } catch (e) {
        out(`FAILED creating index ${i.name}: ${firstLine(e)}`);
        return 1;
      }
    }
    try {
      await db.execute(TRIGGER_DDL);
    } catch (e) {
      out(`FAILED creating trigger ${TRIGGER_NAME}: ${firstLine(e)}`);
      return 1;
    }
    return await verify(db, out);
  } catch (e) {
    out(`FAILED management_tokens migration: ${firstLine(e)}`);
    return 1;
  }
}

export async function main(argv: string[], db: WriteDb, out: (l: string) => void): Promise<number> {
  if (argv.some((a) => a !== "--apply")) {
    out("usage: apply-management-tokens.ts [--apply]");
    return 1;
  }
  return applyManagementTokens(db, argv.includes("--apply"), out);
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("set DATABASE_URL and DATABASE_AUTH_TOKEN");
    process.exit(1);
  }
  const db = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN }) as unknown as WriteDb;
  main(process.argv.slice(2), db, console.log).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e instanceof Error ? e.message.split("\n")[0] : "apply_management_tokens_failed");
      process.exit(1);
    },
  );
}
