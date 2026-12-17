/**
 * Encrypted independent security journal (design 2026-12-10 §1 + owner Addendum 7). The ONLY module that touches the
 * JOURNAL_DB (D1 `meowerse-auth-journal`) binding.
 *
 * Model (transactional outbox + completeness proof):
 *  1. Every security change commits `journalStmt(...)` in the SAME Turso batch (journal_pending). `seq` is an AUTOINCREMENT
 *     key: assigned inside the write transaction, so it is monotonic in commit order, rolled back with an aborted batch and
 *     never reused. A record therefore exists iff the change committed, and the committed seqs are gapless.
 *  2. Best-effort post-commit copy (`flushJournal` via waitUntil) and the 5-minute cron backstop copy pending rows to D1:
 *     encrypted (AES-256-GCM, metadata as AAD), `INSERT OR IGNORE` on the record id (idempotent), then the Turso row is deleted.
 *  3. The checkpoint (`journal_meta.complete_seq`, + `complete_through` = time proof) advances ONLY when nothing at or below the
 *     current max seq is still pending AND D1 itself holds every seq in (previous checkpoint, new checkpoint] (checked, not
 *     assumed). A hole, a seq regression (restore that rolled the counter back) or a failed write leaves it where it was.
 *  4. Nothing here is awaited by a user-facing operation: a journal outage never blocks a password change, logout or deletion.
 *
 * D1 statements issued by this module are a closed set (INSERT OR IGNORE journal, SELECT, journal_meta upsert, one retention
 * DELETE bounded by `at`); test/journal.test.ts records every statement and fails on anything else.
 */
import type { Deps } from "./db";
import type { DbClient, Env } from "./types";
import type { Guard } from "./codeguard";
import { parseJournalKey, sealRecord, type JournalKind } from "./journalCrypto";
import { dailyAlert } from "./lifecycle";

export const JOURNAL_RETENTION_S = 30 * 86400;
export const JOURNAL_LAG_ALERT_S = 30 * 60;
/** Restore refuses when the checkpoint lags the loss by more than this; alert before an operator discovers it at restore time. */
export const CHECKPOINT_STALE_S = 900;
export const FLUSH_BATCH = 100;
const MAX_BATCHES_PER_RUN = 5;

/** The slice of D1Database this module needs (a recording fake implements it in tests). */
export interface D1Stmt {
  bind(...args: unknown[]): D1Stmt;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}
export interface D1Like {
  prepare(sql: string): D1Stmt;
  batch(stmts: D1Stmt[]): Promise<unknown[]>;
}
const d1Of = (env: Env): D1Like | undefined => env.JOURNAL_DB as unknown as D1Like | undefined;

const hex = (n: number): string => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The in-batch record. `guard` conditions it exactly like the change it describes (batches that do not abort as a whole).
 * Bodies carry identifiers only, never credential material (design §1.2).
 */
let stmtsBuilt = 0;
/** Monotone count of journal statements built in this isolate: the router flushes only when a request built one (M2). */
export const journalStmtCount = (): number => stmtsBuilt;

export function journalStmt(kind: JournalKind, body: Record<string, unknown>, now: number, guard?: Guard): { sql: string; args: unknown[] } {
  stmtsBuilt++;
  return {
    sql: `INSERT INTO journal_pending (id, at, kind, body) SELECT ?, ?, ?, ? WHERE ${guard ? guard.sql : "1"}`,
    args: ["jr_" + hex(16), now, kind, JSON.stringify(body), ...(guard?.args ?? [])],
  };
}

interface Pending {
  seq: number;
  id: string;
  at: number;
  kind: string;
  body: string;
}

/** Safe error tag: code or class name only, never raw driver message/stack (which may carry secrets or PII). */
function errorTag(e: unknown): string {
  const x = e as { code?: unknown; name?: unknown; message?: unknown } | null;
  const code = typeof x?.code === "string" || typeof x?.code === "number" ? String(x.code) : "";
  if (/^[A-Za-z0-9_.:-]{1,64}$/.test(code)) return code;
  const message = typeof x?.message === "string" ? x.message : "";
  if (/^journal_[a-z0-9_]{1,48}$/.test(message)) return message;
  const name = typeof x?.name === "string" ? x.name : "";
  return /^[A-Za-z0-9_$]{1,64}$/.test(name) ? name : "unknown";
}

const logFail = (what: string, e: unknown): void => console.error(`journal_${what}_failed`, errorTag(e));

/** Copy up to FLUSH_BATCH oldest pending rows to D1, then delete them from Turso. Returns rows copied. Never throws. */
export async function flushJournal(db: DbClient, env: Env, limit = FLUSH_BATCH, opts: { bumpAttempts?: boolean } = {}): Promise<number> {
  const d1 = d1Of(env);
  if (!d1 || !env.JOURNAL_KEY) return 0; // unconfigured: rows stay pending; the cron raises journal_stalled
  let rows: Pending[] = [];
  try {
    const key = await parseJournalKey(env.JOURNAL_KEY);
    rows = (await db.execute({ sql: "SELECT seq, id, at, kind, body FROM journal_pending ORDER BY seq LIMIT ?", args: [Math.min(limit, FLUSH_BATCH)] })).rows as unknown as Pending[];
    if (rows.length === 0) return 0;
    const stmts: D1Stmt[] = [];
    for (const r of rows) {
      const sealed = await sealRecord(key, { id: String(r.id), seq: Number(r.seq), at: Number(r.at), kind: String(r.kind) }, String(r.body));
      stmts.push(d1.prepare("INSERT OR IGNORE INTO journal (id, seq, at, kind, kid, iv, ct) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(sealed.id, sealed.seq, sealed.at, sealed.kind, sealed.kid, sealed.iv, sealed.ct));
    }
    await d1.batch(stmts);
    // A crash between the two steps leaves a pending row whose id already exists in D1: the retry is ignored there.
    await db.execute({ sql: `DELETE FROM journal_pending WHERE seq IN (${rows.map(() => "?").join(",")})`, args: rows.map((r) => r.seq) });
    return rows.length;
  } catch (e) {
    logFail("flush", e);
    // The fast path (request-time) skips this write so a D1 outage does not also burn Turso write quota on every request; the cron counts attempts.
    if (rows.length && opts.bumpAttempts !== false) {
      try {
        await db.execute({ sql: `UPDATE journal_pending SET attempts = attempts + 1 WHERE seq IN (${rows.map(() => "?").join(",")})`, args: rows.map((r) => r.seq) });
      } catch { /* the rows stay pending either way */ }
    }
    return 0;
  }
}

export type Advance = "advanced" | "pending" | "gap" | "regressed" | "failed" | "unconfigured";

/**
 * Advance the checkpoint iff everything up to the current max seq is accounted for (in D1, not merely "recent").
 * `t0` is taken BEFORE the reads: every change committed before t0 has seq <= S, so `complete_through = t0` is exact with no
 * skew margin (the margin of a time-only watermark is replaced by the seq proof).
 */
export async function advanceCheckpoint(db: DbClient, env: Env, t0: number, alert?: (key: string, text: string) => Promise<void>): Promise<Advance> {
  const d1 = d1Of(env);
  if (!d1) return "unconfigured";
  try {
    const seqRow = (await db.execute("SELECT seq FROM sqlite_sequence WHERE name = 'journal_pending'")).rows[0];
    const S = seqRow ? Number(seqRow.seq) : 0;
    const open = Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM journal_pending WHERE seq <= ?", args: [S] })).rows[0]?.n ?? 0);
    if (open > 0) return "pending";
    const meta = new Map((await d1.prepare("SELECT k, v FROM journal_meta").all<{ k: string; v: number }>()).results.map((r) => [String(r.k), Number(r.v)]));
    const complete = meta.get("complete_seq") ?? 0;
    const prev = Math.max(complete, meta.get("floor_seq") ?? 0);
    if (S < complete) {
      await alert?.("journal_seq_regressed", `lifecycle_alert journal_seq_regressed`);
      return "regressed";
    }
    if (S > prev) {
      const have = Number((await d1.prepare("SELECT COUNT(DISTINCT seq) AS n FROM journal WHERE seq > ? AND seq <= ?").bind(prev, S).all<{ n: number }>()).results[0]?.n ?? 0);
      if (have !== S - prev) {
        await alert?.("journal_gap", `lifecycle_alert journal_gap missing=${S - prev - have}`);
        return "gap";
      }
    }
    await d1.batch([
      d1.prepare("INSERT INTO journal_meta (k, v) VALUES ('complete_seq', ?) ON CONFLICT(k) DO UPDATE SET v = MAX(v, excluded.v)").bind(S),
      d1.prepare("INSERT INTO journal_meta (k, v) VALUES ('complete_through', ?) ON CONFLICT(k) DO UPDATE SET v = MAX(v, excluded.v)").bind(t0),
    ]);
    return "advanced";
  } catch (e) {
    logFail("checkpoint", e);
    return "failed";
  }
}

/** Daily bounded retention of the journal itself (30 days; the bound is computed here, never caller-supplied). */
export async function purgeJournal(env: Env, now: number): Promise<void> {
  const d1 = d1Of(env);
  if (!d1) return;
  try {
    // The newest record is always kept: the restore requires the record at complete_seq (a quiet month must not look like a deletion).
    await d1.prepare("DELETE FROM journal WHERE at < ? AND seq < (SELECT MAX(seq) FROM journal)").bind(now - JOURNAL_RETENTION_S).run();
  } catch (e) {
    logFail("retention", e);
  }
}

/** The 5-minute cron backstop (independent of LIFECYCLE_EVENTS): flush, prove completeness, alert on stalls. Never throws. */
export async function scheduledJournal(deps: Deps, env: Env): Promise<void> {
  try {
    const db = deps.getDb();
    const now = deps.clock ? deps.clock() : Math.floor(Date.now() / 1000);
    const alert = (key: string, text: string) => dailyAlert(deps, env, `lcalert:${key}`, `⚠ ${text}`, text);
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) if ((await flushJournal(db, env)) < FLUSH_BATCH) break;
    const res = await advanceCheckpoint(db, env, now, alert);
    if (res !== "advanced") {
      // M3: the checkpoint itself is stale (a gap, regression or failed write keeps it from advancing while rows may not even be pending).
      try {
        const ct = (await d1Of(env)?.prepare("SELECT k, v FROM journal_meta").all<{ k: string; v: number }>())?.results.find((r) => r.k === "complete_through");
        if (ct && now - Number(ct.v) > CHECKPOINT_STALE_S) await alert("journal_checkpoint_stale", `lifecycle_alert journal_checkpoint_stale age_s=${now - Number(ct.v)} state=${res}`);
      } catch { /* D1 unreadable: journal_stalled below covers it */ }
    }
    const pend = (await db.execute("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM journal_pending")).rows[0];
    const n = Number(pend?.n ?? 0);
    if (n > 0 && now - Number(pend?.oldest) > JOURNAL_LAG_ALERT_S) await alert("journal_lag", `lifecycle_alert journal_lag pending=${n}`);
    else if (res === "failed" || res === "unconfigured") await alert("journal_stalled", `lifecycle_alert journal_stalled state=${res}`);
  } catch (e) {
    logFail("cron", e);
  }
}
