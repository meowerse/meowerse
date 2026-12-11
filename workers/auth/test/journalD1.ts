import { journalOnlyRestore, type JournalRestoreInput, type JournalRestoreResult } from "../scripts/journal-restore";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1Like, D1Stmt } from "../src/journal";

/** D1's bound-parameter cap per statement; the fake throws like D1 so prod-only failures show up here. */
export const D1_MAX_PARAMS = 100;
export const journalDdl = (): string[] =>
  readFileSync(new URL("../journal-d1.sql", import.meta.url), "utf8").replace(/--[^\n]*/g, "").split(";").map((s) => s.trim()).filter(Boolean);

/**
 * A local D1 stand-in on node:sqlite (the D1 engine) for the journal database, built from the SHIPPED journal-d1.sql. Records every
 * statement text sent to it (JW6 whitelist) and can be failed on demand (outage).
 */
export function d1Fake() {
  const db = new DatabaseSync(":memory:");
  for (const s of journalDdl()) db.exec(s);
  const ctl = { down: false, onRun: undefined as undefined | ((sql: string) => void) };
  const sent: string[] = [];
  const guard = (sql: string, args: unknown[]) => {
    if (ctl.down) throw new Error("D1_DOWN");
    if (args.length > D1_MAX_PARAMS) throw new Error("D1_TOO_MANY_PARAMS");
    sent.push(sql);
    ctl.onRun?.(sql);
  };
  const mk = (sql: string, args: unknown[]): D1Stmt & { _sql: string; _args: unknown[] } => ({
    _sql: sql,
    _args: args,
    bind: (...a: unknown[]) => mk(sql, a),
    run: async () => { guard(sql, args); return db.prepare(sql).run(...(args as never[])); },
    all: async <T,>() => { guard(sql, args); return { results: db.prepare(sql).all(...(args as never[])) as unknown as T[] }; },
  });
  const d1: D1Like = {
    prepare: (sql) => mk(sql, []),
    batch: async (stmts) => {
      const list = stmts as unknown as { _sql: string; _args: unknown[] }[];
      for (const s of list) guard(s._sql, s._args);
      db.exec("BEGIN");
      try {
        const out = list.map((s) => db.prepare(s._sql).run(...(s._args as never[])));
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const q = (sql: string, ...a: unknown[]) => db.prepare(sql).all(...(a as never[])) as Record<string, unknown>[];
  return { d1, db, ctl, sent, q };
}

/** The operator flow: dry run, then apply with that dry run's counts file (journal-restore refuses `apply` without it). */
export async function applyRestore(i: Omit<JournalRestoreInput, "apply" | "countsFile">): Promise<JournalRestoreResult> {
  const dry = await journalOnlyRestore(i);
  return journalOnlyRestore({ ...i, apply: true, countsFile: { fork: i.forkLabel ?? "fork", since: i.since, lostAt: i.lostAt, counts: dry.counts } });
}
