/**
 * Operator tooling for the Meowsenger lifecycle (design 2026-12-10 sections 4 and 5, C1). Every D1 call goes through
 * `d1Args`, which ALWAYS passes `--remote` (without it wrangler silently reads local state, which proves nothing).
 *
 *   bun workers/meowsenger/scripts/lifecycle-ops.ts schema [--allow-missing a,b]   schema.sql vs the remote D1 + remote proof (users > 0)
 *   bun workers/meowsenger/scripts/lifecycle-ops.ts counts                         pending / parked / completed erasure jobs, outbox, erased_subjects
 *   bun workers/meowsenger/scripts/lifecycle-ops.ts drain-status                   logout outbox unsent/total at read time
 *   bun workers/meowsenger/scripts/lifecycle-ops.ts requeue <job_id>               requeue ONE parked job (prints counts before and after)
 *
 * Output is counts and enum categories only: no subject ids. Cloudflare credentials come from the environment (wrangler).
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { schemaDiff, schemaOf } from "../../../scripts/schema-diff";

const dir = new URL("..", import.meta.url).pathname;
export const JOB_ID = /^job_(?:[A-Za-z0-9_-]{22}|[0-9a-f]{32})$/;

export const d1Args = (sql: string) => ["wrangler", "d1", "execute", "meowsenger", "--remote", "--json", "--command", sql];

/** Runs one remote D1 command and returns its result rows. Throws with wrangler's own first error line. */
export type D1 = (sql: string) => Record<string, unknown>[];
export const realD1: D1 = (sql) => {
  const r = spawnSync("bunx", d1Args(sql), { cwd: dir, encoding: "utf8" });
  const text = r.stdout || "";
  if (r.status !== 0) throw new Error(`d1: ${(`${r.stderr}${text}`.match(/no such (table|column)[^\n"]*/i)?.[0]) ?? "wrangler failed"}`);
  return (JSON.parse(text) as { results?: Record<string, unknown>[] }[]).flatMap((x) => x.results ?? []);
};

const n = (rows: Record<string, unknown>[], k = "n") => Number(rows[0]?.[k] ?? 0);
/** A missing table or column (A4 state: lifecycle DDL applied, the ALTER not yet) is reported as `absent`; any other failure propagates. */
function orAbsent<T>(f: () => T): T | "absent" {
  try { return f(); } catch (e) { if (/no such (table|column)/i.test(String(e))) return "absent"; throw e; }
}

export function schema(d1: D1, out: (l: string) => void, allow: string[], wranglerJsonc = readFileSync(`${dir}wrangler.jsonc`, "utf8"), schemaSql = readFileSync(`${dir}schema.sql`, "utf8")): number {
  out(`database_id=${/"database_id"\s*:\s*"([^"]+)"/.exec(wranglerJsonc)?.[1] ?? "<unknown>"}`);
  const users = n(d1("SELECT COUNT(*) AS n FROM users"));
  out(`users=${users}`);
  if (users === 0) { out("STOP: users is empty, this is not the production database"); return 1; }
  const diff = schemaDiff(schemaOf([schemaSql]), schemaOf(d1("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index') AND name NOT LIKE 'sqlite_%'").map((r) => String(r.sql))));
  const bad = diff.filter((x) => !allow.includes(x));
  out(`schema_diff=${diff.length ? diff.join(",") : "none"}`);
  if (bad.length) { out(`schema_unexpected=${bad.join(",")}`); return 1; }
  return 0;
}

export function counts(d1: D1, out: (l: string) => void): number {
  const q = (name: string, sql: string, fmt: (r: Record<string, unknown>[]) => string) => out(`${name}=${(() => { const r = orAbsent(() => d1(sql)); return r === "absent" ? r : fmt(r); })()}`);
  const group = (r: Record<string, unknown>[]) => (r.length ? r.map((x) => `${x.kind ?? x.op}/${x.phase ?? x.category ?? ""}:${x.n}`).join(" ") : "0");
  q("pending_jobs", "SELECT kind, phase, COUNT(*) AS n FROM lifecycle_jobs WHERE done_at IS NULL AND parked_at IS NULL GROUP BY 1, 2", group);
  q("parked_jobs", "SELECT kind, phase, COUNT(*) AS n FROM lifecycle_jobs WHERE done_at IS NULL AND parked_at IS NOT NULL GROUP BY 1, 2", group);
  q("dead_items", "SELECT op, COALESCE(category, '') AS category, COUNT(*) AS n FROM lifecycle_job_items WHERE dead_at IS NOT NULL GROUP BY 1, 2", group);
  q("live_items", "SELECT COUNT(*) AS n FROM lifecycle_job_items WHERE dead_at IS NULL", (r) => String(n(r)));
  q("completed", "SELECT COALESCE(SUM(done_at >= (unixepoch() - 86400) * 1000), 0) AS d1, COALESCE(SUM(done_at >= (unixepoch() - 2592000) * 1000), 0) AS d30 FROM lifecycle_jobs WHERE done_at IS NOT NULL", (r) => `last24h:${r[0]?.d1 ?? 0} last30d:${r[0]?.d30 ?? 0}`);
  q("erased_subjects", "SELECT COUNT(*) AS n FROM erased_subjects", (r) => String(n(r)));
  q("outbox", "SELECT COUNT(*) AS total, COALESCE(SUM(sent_at IS NULL), 0) AS unsent FROM rp_logout_outbox", (r) => `total:${r[0]?.total ?? 0} unsent:${r[0]?.unsent ?? 0}`);
  return 0;
}

export function drainStatus(d1: D1, out: (l: string) => void, now = () => Date.now()): number {
  const r = d1("SELECT COUNT(*) AS total, COALESCE(SUM(sent_at IS NULL), 0) AS unsent FROM rp_logout_outbox");
  out(`unsent=${r[0]?.unsent ?? 0} total=${r[0]?.total ?? 0} read_at_ms=${now()}`);
  return 0;
}

export function requeue(d1: D1, id: string, out: (l: string) => void): number {
  if (!JOB_ID.test(id)) { out("refused: job id must match job_<22 base64url> or job_<32 hex>"); return 1; }
  const state = () => d1(`SELECT j.parked_at, j.done_at, (SELECT COUNT(*) FROM lifecycle_job_items i WHERE i.job_id = j.id AND i.dead_at IS NOT NULL) AS dead FROM lifecycle_jobs j WHERE j.id = '${id}'`)[0];
  const show = (tag: string, s: Record<string, unknown>) => out(`${tag}: parked=${s.parked_at != null} done=${s.done_at != null} dead_items=${s.dead}`);
  const before = state();
  if (!before) { out("refused: no such job"); return 1; }
  show("before", before);
  if (before.done_at != null) { out("refused: job is already done"); return 1; }
  if (before.parked_at == null && Number(before.dead) === 0) { out("refused: job is neither parked nor has dead items"); return 1; }
  d1(`UPDATE lifecycle_job_items SET dead_at = NULL, attempts = 0, next_attempt_at = unixepoch() * 1000 WHERE job_id = '${id}'; UPDATE lifecycle_jobs SET parked_at = NULL, attempts = 0, lease_owner = NULL, lease_until = NULL, last_error = NULL WHERE id = '${id}'`);
  const after = state();
  if (after) show("after", after);
  return 0;
}

export function main(argv: string[], d1: D1, out: (l: string) => void): number {
  const [cmd, arg] = argv;
  if (cmd === "schema") return schema(d1, out, (argv[argv.indexOf("--allow-missing") + 1] ?? "").split(",").filter((s) => argv.includes("--allow-missing") && s));
  if (cmd === "counts") return counts(d1, out);
  if (cmd === "drain-status") return drainStatus(d1, out);
  if (cmd === "requeue") return requeue(d1, arg ?? "", out);
  out("usage: lifecycle-ops.ts schema [--allow-missing a,b] | counts | drain-status | requeue <job_id>");
  return 1;
}

if (import.meta.main) {
  try { process.exit(main(process.argv.slice(2), realD1, console.log)); } catch (e) { console.error(e instanceof Error ? e.message.split("\n")[0] : "failed"); process.exit(2); }
}
