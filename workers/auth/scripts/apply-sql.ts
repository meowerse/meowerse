/**
 * Owner-run, additive-only DDL applier and recipient registrar for prod Turso (design 2026-12-10 section 5 A1/A2).
 * Production runs SKIP_MIGRATIONS=1, so schema changes are applied by hand. Connection: DATABASE_URL / DATABASE_AUTH_TOKEN
 * (env; never printed). DRY BY DEFAULT: without `--apply` it validates and prints what it would run.
 *
 *   bun workers/auth/scripts/apply-sql.ts <file.sql> [--apply]
 *   bun workers/auth/scripts/apply-sql.ts --register-recipient <client_id> <host> [--apply]
 *
 * Accepted statements (anything else is refused BEFORE the first one runs): CREATE TABLE IF NOT EXISTS,
 * CREATE [UNIQUE] INDEX IF NOT EXISTS, ALTER TABLE <t> ADD COLUMN. A "duplicate column name" error is treated as already applied.
 * STOP CHECK 0 runs first: the three WP3 tables must exist.
 */
import { eligibleClient, approvedEndpoints, serviceFor } from "../src/lifecycle-policy";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createClient } from "@libsql/client";

export interface WriteDb { execute(q: string | { sql: string; args?: unknown[] }): Promise<{ rows: Record<string, unknown>[]; rowsAffected: number }> }

/** Strips `--` comments (outside single-quoted strings) and splits on `;`. shortcut: no slash-star block comment handling, a statement containing one is refused by isAdditive or fails loudly; upgrade if a DDL file needs them. */
export function splitStatements(text: string): string[] {
  const out: string[] = [];
  let cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (!q && ch === "-" && text[i + 1] === "-") { while (i < text.length && text[i] !== "\n") i++; cur += "\n"; continue; }
    if (ch === "'") q = !q;
    // shortcut: a trigger body is kept intact until its trailing END; a CASE ... END inside one would need real tokenizing.
    const inTrigger = /^\s*create\s+trigger\b/i.test(cur) && !/\bend\s*$/i.test(cur);
    if (ch === ";" && !q && !inTrigger) { if (cur.trim()) out.push(cur.trim()); cur = ""; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const ALLOWED = [
  /^create\s+table\s+if\s+not\s+exists\s+\w+\s*\(/i,
  /^create\s+(unique\s+)?index\s+if\s+not\s+exists\s+\w+\s+on\s+\w+\s*\(/i,
  /^alter\s+table\s+\w+\s+add\s+column\s+\w+/i,
];
export const isAdditive = (stmt: string) => ALLOWED.some((r) => r.test(stmt));

export async function applySql(db: WriteDb, text: string, apply: boolean, out: (l: string) => void): Promise<number> {
  const stmts = splitStatements(text);
  const refused = stmts.filter((s) => !isAdditive(s));
  if (refused.length) { for (const r of refused) out(`refused: ${r.replace(/\s+/g, " ").slice(0, 100)}`); out(`${refused.length} non-additive statement(s); nothing was run`); return 1; }
  const wp3 = (await db.execute("SELECT name FROM sqlite_master WHERE name IN ('lifecycle_recipients','lifecycle_outbox','account_tombstones')")).rows.length;
  if (wp3 !== 3) { out(`STOP CHECK 0 failed: ${wp3}/3 WP3 tables exist; apply the WP3 one-shot first`); return 1; }
  if (!apply) {
    for (const s of stmts) out(`would run: ${s.replace(/\s+/g, " ").slice(0, 100)}`);
    out(`dry run: ${stmts.length} additive statement(s); re-run with --apply`);
    return 0;
  }
  let ok = 0, dup = 0;
  for (const [i, s] of stmts.entries()) {
    try { await db.execute(s); ok++; } catch (e) {
      if (/duplicate column name/i.test(String(e instanceof Error ? e.message : e))) { dup++; continue; }
      out(`statement ${i + 1}/${stmts.length} failed: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}; re-run the file (idempotent)`);
      return 1;
    }
  }
  out(`applied ${ok} statement(s), ${dup} already present`);
  return 0;
}

/** Idempotent. Prints `inserted 1`, `exists status=<s>` or fails; never the verify_state. */
export async function registerRecipient(db: WriteDb, clientId: string, host: string, apply: boolean, out: (l: string) => void): Promise<number> {
  if (!/^mw_[A-Za-z0-9_-]{4,64}$/.test(clientId) || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) { out("refused: bad client id or host"); return 1; }
  if (serviceFor(clientId)?.host !== host) { out("refused: unapproved service or host"); return 1; }
  const have = (await db.execute({
    sql: `SELECT r.status, ${approvedEndpoints} AS approved FROM oauth_clients c
          LEFT JOIN lifecycle_recipients r ON r.client_id = c.client_id WHERE c.client_id = ? AND ${eligibleClient}`,
    args: [clientId],
  })).rows[0];
  if (!have) { out("refused: ineligible client"); return 1; }
  if (have.status != null) {
    if (Number(have.approved) !== 1) { out("refused: recipient endpoints differ"); return 1; }
    out(`exists status=${String(have.status)}`);
    return 0;
  }
  if (!apply) { out("dry run: would insert 1 pending recipient; re-run with --apply"); return 0; }
  const r = await db.execute({
    sql: `INSERT INTO lifecycle_recipients (client_id, logout_uri, events_uri, status, verify_state, created_at)
          SELECT client_id, ?, ?, 'pending', ?, unixepoch() FROM oauth_clients c
          WHERE c.client_id = ? AND ${eligibleClient}`,
    args: [`https://${host}/oidc/backchannel-logout`, `https://${host}/oidc/security-events`, randomBytes(32).toString("base64url"), clientId],
  });
  out(`inserted ${r.rowsAffected}`);
  return r.rowsAffected === 1 ? 0 : 1; // 0 rows = eligibility changed during registration: STOP
}

export async function main(argv: string[], db: WriteDb, out: (l: string) => void): Promise<number> {
  const apply = argv.includes("--apply");
  const i = argv.indexOf("--register-recipient");
  if (i >= 0) return registerRecipient(db, argv[i + 1] ?? "", argv[i + 2] ?? "", apply, out);
  const file = argv.find((a) => !a.startsWith("--"));
  if (!file) { out("usage: apply-sql.ts <file.sql> [--apply] | --register-recipient <client_id> <host> [--apply]"); return 1; }
  return applySql(db, readFileSync(file, "utf8"), apply, out);
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("set DATABASE_URL and DATABASE_AUTH_TOKEN"); process.exit(1); }
  const db = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN }) as unknown as WriteDb;
  main(process.argv.slice(2), db, console.log).then((c) => process.exit(c), (e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : "apply_failed"); process.exit(1); });
}
