/**
 * Activation preflight for Auth (design 2026-12-10 section 5, C1). READ-ONLY: the database handle is wrapped so any statement
 * that is not a single SELECT throws before it is sent. Connection comes from the environment and is never printed:
 * DATABASE_URL, DATABASE_AUTH_TOKEN (the same names the Worker secrets use; whether they name the SAME database the live
 * Worker uses is proven by `--account`, see runbook phase 0.7).
 *
 *   bun workers/auth/scripts/schema-preflight.ts [--expect-missing a,b,t.c]   every SCHEMA table/column/index vs prod, + Meowsenger client
 *   bun workers/auth/scripts/schema-preflight.ts --deploy-check                diff only; exit 1 on ANY difference (deploy-auth.sh)
 *   ... --probe                       the exact SELECTs POST /lifecycle/subject-status runs against the three checkpoint tables
 *   ... --account <id> [--require-session]   counts for one test identity (sessions created <10 min, revocation rows, tombstones)
 *   ... --rp-revocations <client_id>  count of rp_session_revocations for a client
 *   ... --post-deploy <issuer>        openid-configuration 200 and unauthenticated session-revocations answers 401 invalid_client
 *   ... --journal                     security journal (design 2026-12-10 §1 + Addendum 7): D1 binding present with a REAL database_id and bound by no other Worker,
 *                                     JOURNAL_KEY secret name present, remote journal D1 schema equals journal-d1.sql (SELECT only), checkpoint age,
 *                                     and (with DATABASE_URL) the Turso journal_pending count / oldest age. Fails on a placeholder id.
 *   ... --versions | --flags | --secrets   deployed versions, wrangler.jsonc flags on HEAD, Worker secret NAMES (no database needed)
 */
import { eligibleClient, approvedEndpoints, serviceFor, services } from "../src/lifecycle-policy";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createClient } from "@libsql/client";
import { parse, type ParseError } from "jsonc-parser";
import { SCHEMA } from "../src/db";
import { schemaDiff, schemaOf } from "../../../scripts/schema-diff";

export const MEOWSENGER_CLIENT = services[0].id;
const PROBE_SUB = "acct_probe00001";
const PROBE_SESSION = "0".repeat(64);
const root = new URL("../../../", import.meta.url).pathname;

export interface ReadDb { execute(q: string | { sql: string; args?: unknown[] }): Promise<{ rows: Record<string, unknown>[] }> }

/** Only a single SELECT passes. Everything else (writes, PRAGMA, multi-statement) throws before reaching the database. */
export function readOnly(db: ReadDb): ReadDb {
  return {
    execute(q) {
      const sql = typeof q === "string" ? q : q.sql;
      if (!/^\s*select\b/i.test(sql) || sql.replace(/;\s*$/, "").includes(";")) throw new Error("preflight_read_only: refused a non-SELECT statement");
      return db.execute(q);
    },
  };
}

async function remoteSchema(db: ReadDb) {
  const rows = (await db.execute("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index') AND name NOT LIKE 'sqlite_%'")).rows;
  return schemaOf(rows.map((r) => String(r.sql)));
}

export async function authSchemaDiff(db: ReadDb): Promise<string[]> {
  return schemaDiff(schemaOf(SCHEMA), await remoteSchema(db));
}

async function count(db: ReadDb, sql: string, args: unknown[] = []): Promise<number> {
  return Number((await db.execute({ sql, args })).rows[0]?.n ?? 0);
}

export function wranglerVar(file: string, name: string): string | undefined {
  const errors: ParseError[] = [];
  const config = parse(readFileSync(file, "utf8"), errors, { allowTrailingComma: true }) as { vars?: Record<string, unknown> } | null;
  const value = config?.vars?.[name];
  return errors.length === 0 && typeof value === "string" ? value : undefined;
}

const FLAGS: [string, string, string, string][] = [
  ["auth", "workers/auth/wrangler.jsonc", "LIFECYCLE_EVENTS", "1"],
  ["meowsenger", "workers/meowsenger/wrangler.jsonc", "LIFECYCLE_RECEIVER", "1"],
  ["meowsenger", "workers/meowsenger/wrangler.jsonc", "LIFECYCLE_RECONCILE", "0"],
  ["meowsenger", "workers/meowsenger/wrangler.jsonc", "LIFECYCLE_ORPHAN_CLEANUP", "0"],
  ["meowsenger", "workers/meowsenger/wrangler.jsonc", "LIFECYCLE_RESTORE_GATE", ""],
];
const SECRETS: [string, string][] = [["auth", "STATE_SECRET"], ["meowsenger", "OIDC_CLIENT_SECRET"]];

export const JOURNAL_DB_NAME = "meowerse-auth-journal";
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
/** The D1 database may be bound by the Auth Worker ONLY (design §1.1). Pure: takes the config texts. */
export function journalBindingProblems(authConfig: string, others: { file: string; text: string }[]): string[] {
  const out: string[] = [];
  const m = /"d1_databases"\s*:\s*\[([^\]]*)\]/.exec(authConfig.replace(/\/\/[^\n]*/g, ""));
  const entry = m ? /\{[^}]*"binding"\s*:\s*"JOURNAL_DB"[^}]*\}/.exec(m[1]!)?.[0] : undefined;
  if (!entry) out.push("journal_binding=MISSING");
  else {
    if (!new RegExp(`"database_name"\\s*:\\s*"${JOURNAL_DB_NAME}"`).test(entry)) out.push("journal_binding=WRONG_DATABASE_NAME");
    const id = /"database_id"\s*:\s*"([^"]*)"/.exec(entry)?.[1];
    if (!id || id === PLACEHOLDER_ID) out.push("journal_binding=PLACEHOLDER_ID (owner creates the database and puts the real id in wrangler.jsonc)");
  }
  for (const o of others) if (o.text.includes(JOURNAL_DB_NAME)) out.push(`journal_bound_elsewhere=${o.file}`);
  return out;
}

/** SELECT-only wrapper for the remote journal database (the only statements an agent may send there, runbook agent rule). */
function d1Select(d: Deps, sql: string): Record<string, unknown>[] {
  if (!/^\s*select\b/i.test(sql) || sql.includes(";")) throw new Error("preflight_read_only: refused a non-SELECT statement");
  const raw = JSON.parse(d.wrangler("auth", ["d1", "execute", JOURNAL_DB_NAME, "--remote", "--json", "--command", sql])) as { results?: Record<string, unknown>[] }[] | Record<string, unknown>[];
  return Array.isArray(raw) && raw[0] && "results" in raw[0] ? (raw as { results?: Record<string, unknown>[] }[]).flatMap((x) => x.results ?? []) : (raw as Record<string, unknown>[]);
}

async function journalChecks(d: Deps, out: (l: string) => void, fail: (l: string) => void): Promise<void> {
  const authCfg = readFileSync(`${d.rootDir}workers/auth/wrangler.jsonc`, "utf8");
  const others = readdirSync(`${d.rootDir}workers`, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== "auth")
    .flatMap((e) => ["wrangler.jsonc", "wrangler.toml", "wrangler.json"].map((f) => `workers/${e.name}/${f}`))
    .filter((f) => existsSync(`${d.rootDir}${f}`))
    .map((f) => ({ file: f, text: readFileSync(`${d.rootDir}${f}`, "utf8") }));
  const problems = journalBindingProblems(authCfg, others);
  if (problems.length) for (const p of problems) fail(p);
  else out("journal_binding=ok (bound only by auth)");
  const listed = /"name"\s*:\s*"JOURNAL_KEY"/.test(d.wrangler("auth", ["secret", "list"]));
  (listed ? out : fail)(`secret auth.JOURNAL_KEY ${listed ? "present" : "MISSING"}`);
  const ddl = readFileSync(`${d.rootDir}workers/auth/journal-d1.sql`, "utf8").replace(/--[^\n]*/g, "").split(";").map((s) => s.trim()).filter(Boolean);
  const remote = schemaOf(d1Select(d, "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").map((r) => String(r.sql)));
  const diff = schemaDiff(schemaOf(ddl), remote);
  (diff.length ? fail : out)(`journal_d1_schema_diff=${diff.length ? diff.join(",") : "none"}`);
  const meta = new Map(d1Select(d, "SELECT k, v FROM journal_meta").map((r) => [String(r.k), Number(r.v)]));
  const through = meta.get("complete_through");
  const age = through === undefined ? undefined : Math.floor(Date.now() / 1000) - through;
  (age !== undefined && age <= 900 ? out : fail)(`journal_checkpoint complete_seq=${meta.get("complete_seq") ?? "none"} age_s=${age ?? "none"}${age !== undefined && age <= 900 ? "" : " STALE (> 15 min) or never advanced"}`);
  if (d.db) {
    const p = (await d.db.execute("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM journal_pending")).rows[0];
    const n = Number(p?.n ?? 0);
    const lag = n > 0 ? Math.floor(Date.now() / 1000) - Number(p?.oldest) : 0;
    (lag <= 1800 ? out : fail)(`journal_pending=${n} oldest_age_s=${lag}`);
  }
}

export type Wrangler = (worker: "auth" | "meowsenger", args: string[]) => string;
export const realWrangler: Wrangler = (worker, args) => {
  const r = spawnSync("bunx", ["wrangler", ...args], { cwd: `${root}workers/${worker}`, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`wrangler ${args[0]} failed for ${worker}`); // stderr may echo config: not printed
  return r.stdout;
};

export interface Deps { db?: ReadDb; fetch: typeof fetch; wrangler: Wrangler; out: (l: string) => void; rootDir: string }

const flagVal = (a: string[], f: string) => (a.includes(f) ? a[a.indexOf(f) + 1] : undefined);

export async function run(argv: string[], d: Deps): Promise<number> {
  const { out } = d;
  let bad = 0;
  const fail = (l: string) => { bad++; out(l); };
  const expect = flagVal(argv, "--expect-missing");
  const account = flagVal(argv, "--account");
  const rpClient = flagVal(argv, "--rp-revocations");
  const issuer = flagVal(argv, "--post-deploy");
  const dbSide = argv.includes("--probe") || !!account || !!rpClient;
  const noDb = !!issuer || ["--versions", "--flags", "--secrets", "--journal"].some((f) => argv.includes(f));
  const needDb = dbSide || !noDb;

  if (issuer) {
    const cfg = await d.fetch(`${issuer}/.well-known/openid-configuration`);
    out(`openid_configuration status=${cfg.status}`);
    if (cfg.status !== 200) bad++;
    const r = await d.fetch(`${issuer}/lifecycle/session-revocations`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const err = ((await r.json().catch(() => ({}))) as { error?: string }).error;
    out(`session_revocations_unauthenticated status=${r.status} error=${err}`);
    if (r.status !== 401 || err !== "invalid_client") bad++;
  }
  if (argv.includes("--flags")) {
    for (const [w, file, name, want] of FLAGS) {
      const got = wranglerVar(`${d.rootDir}${file}`, name);
      (got === want ? out : fail)(`flag ${w}.${name}=${got === undefined ? "<missing>" : JSON.stringify(got)} ${got === want ? "ok" : `DIFFERS (want ${JSON.stringify(want)})`}`);
    }
  }
  if (argv.includes("--secrets")) {
    for (const [w, name] of SECRETS) {
      const listed = new RegExp(`"name"\\s*:\\s*"${name}"`).test(d.wrangler(w as "auth", ["secret", "list"]));
      (listed ? out : fail)(`secret ${w}.${name} ${listed ? "present" : "MISSING"}`);
    }
  }
  if (argv.includes("--journal")) await journalChecks(d, out, fail);
  if (argv.includes("--versions")) {
    for (const w of ["auth", "meowsenger"] as const) {
      const list = JSON.parse(d.wrangler(w, ["deployments", "list", "--json"])) as { id: string; created_on: string; versions?: { version_id: string }[] }[];
      for (const x of [...list].sort((a, b) => b.created_on.localeCompare(a.created_on)).slice(0, 3)) {
        out(`${w} deployment=${x.id.slice(0, 8)} version=${(x.versions?.[0]?.version_id ?? "?").slice(0, 8)} at=${x.created_on}`);
      }
    }
  }
  if (needDb) {
    if (!d.db) throw new Error("preflight_no_db: set DATABASE_URL and DATABASE_AUTH_TOKEN");
    const db = d.db;
    if (argv.includes("--probe")) {
      const probes: [string, unknown[]][] = [
        ["SELECT account_id, deleted_at FROM account_tombstones WHERE account_id IN (?)", [PROBE_SUB]],
        ["SELECT account_id, revoked_before FROM account_revocations WHERE account_id IN (?)", [PROBE_SUB]],
        ["SELECT session_id FROM rp_session_revocations WHERE client_id = ? AND session_id IN (?)", [MEOWSENGER_CLIENT, PROBE_SESSION]],
      ];
      for (const [sql, args] of probes) {
        try { await db.execute({ sql, args }); out(`probe ok ${sql.split(" FROM ")[1]?.split(" ")[0]}`); } catch { fail(`probe FAILED ${sql.split(" FROM ")[1]?.split(" ")[0]}`); }
      }
    }
    if (account) {
      const s = await count(db, "SELECT COUNT(*) AS n FROM sessions WHERE account_id = ? AND created_at >= datetime('now','-10 minutes')", [account]);
      out(`sessions_last10m=${s} account_revocations=${await count(db, "SELECT COUNT(*) AS n FROM account_revocations WHERE account_id = ?", [account])} tombstones=${await count(db, "SELECT COUNT(*) AS n FROM account_tombstones WHERE account_id = ?", [account])}`);
      if (argv.includes("--require-session") && s === 0) fail("no_fresh_session: DATABASE_URL is not the database the live Worker writes. STOP.");
    }
    if (rpClient) out(`rp_session_revocations=${await count(db, "SELECT COUNT(*) AS n FROM rp_session_revocations WHERE client_id = ?", [rpClient])}`);
    if (!dbSide) {
      const diff = await authSchemaDiff(db);
      const want = expect ? expect.split(",").filter(Boolean).sort() : [];
      out(`schema_diff=${diff.length ? diff.join(",") : "none"}`);
      if (JSON.stringify(diff) !== JSON.stringify(want)) fail(expect ? `schema_diff_unexpected expected=${want.join(",")}` : "schema_differs");
      if (!diff.includes("management_tokens") && !diff.includes("management_tokens.id")) {
        const missing = await count(db, "SELECT COUNT(*) AS n FROM management_tokens WHERE id IS NULL");
        out(`mgmt_token_missing_ids=${missing}`);
        if (missing > 0) fail("mgmt_token_missing_ids_nonzero");
        const trigger = (await db.execute("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_mgmt_tokens_id'")).rows.length;
        out(`mgmt_token_id_trigger=${trigger ? "present" : "missing"}`);
        if (!trigger) fail("mgmt_token_id_trigger_missing");
      }
      if (!argv.includes("--deploy-check")) {
        const client = flagVal(argv, "--client") ?? MEOWSENGER_CLIENT;
        const service = serviceFor(client);
        const c = (await db.execute({ sql: `SELECT 1 FROM oauth_clients c WHERE c.client_id = ? AND ${eligibleClient}`, args: [client] })).rows[0];
        const rec = (await db.execute({ sql: `SELECT r.status, ${approvedEndpoints} AS approved FROM lifecycle_recipients r WHERE r.client_id = ?`, args: [client] })).rows[0];
        const ok = !!c && (!rec || Number(rec.approved) === 1);
        const hostsVar = wranglerVar(`${d.rootDir}workers/auth/wrangler.jsonc`, "LIFECYCLE_RECIPIENT_HOSTS") ?? "";
        const hostOk = !!service && hostsVar.split(",").map((h) => h.trim()).includes(service.host);
        out(`client=${ok ? "eligible" : "NOT_ELIGIBLE"} recipient=${rec ? String(rec.status) : "none"} recipient_hosts_ok=${hostOk}`);
        if (!ok || !hostOk) bad++;
      }
    }
  }
  return bad ? 1 : 0;
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  const db = url ? readOnly(createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN }) as unknown as ReadDb) : undefined;
  run(process.argv.slice(2), { db, fetch, wrangler: realWrangler, out: console.log, rootDir: root }).then(
    (c) => process.exit(c),
    (e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : "preflight_failed"); process.exit(1); },
  );
}
