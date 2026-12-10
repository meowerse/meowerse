/**
 * Schema diff used by the activation preflights (workers/auth/scripts/schema-preflight.ts,
 * workers/meowsenger/scripts/lifecycle-ops.ts). Pure: no network, no secrets. Both sides are reduced to the same
 * shape by replaying their DDL into a throwaway in-memory SQLite, so column lists come from SQLite itself (no SQL parsing here).
 */
import { DatabaseSync } from "node:sqlite";

export type Schema = { tables: Record<string, string[]>; indexes: string[] };

/** DDL statements or whole SQL files (tables are replayed before indexes). Rows of sqlite_master.sql are valid input. */
export function schemaOf(ddl: string[]): Schema {
  const db = new DatabaseSync(":memory:");
  try {
    const isIndex = (s: string) => /^\s*create\s+(unique\s+)?index\b/i.test(s);
    for (const s of ddl.filter((x) => !isIndex(x))) db.exec(s);
    for (const s of ddl.filter(isIndex)) db.exec(s);
    const tables: Record<string, string[]> = {};
    for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
      tables[t.name] = (db.prepare(`PRAGMA table_info(${JSON.stringify(t.name)})`).all() as { name: string }[]).map((c) => c.name);
    }
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").all() as { name: string }[]).map((i) => i.name);
    return { tables, indexes };
  } finally {
    db.close();
  }
}

/**
 * What `expected` has and `actual` lacks, as sorted ids: `table`, `index` or `table.column` (a missing table is reported once,
 * not once per column). Extras in `actual` are ignored: the live database may legitimately be ahead.
 */
export function schemaDiff(expected: Schema, actual: Schema): string[] {
  const out: string[] = [];
  for (const [t, cols] of Object.entries(expected.tables)) {
    const have = actual.tables[t];
    if (!have) out.push(t);
    else for (const c of cols) if (!have.includes(c)) out.push(`${t}.${c}`);
  }
  for (const i of expected.indexes) if (!actual.indexes.includes(i)) out.push(i);
  return out.sort();
}
