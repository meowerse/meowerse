/**
 * Security-journal restore (design 2026-12-10 §1.5 + owner Addendum 7). BREAK-GLASS, owner-run, DRY-RUN BY DEFAULT, FAILS CLOSED.
 *
 * Two modes, one record loader:
 *  - SOURCE READABLE: restore-merge.ts calls `crossCheck()` (a journal record the source does not reflect = wrong or corrupt source = STOP).
 *  - SOURCE LOST (`--journal-only`): rebuild the security state of a fork (a Turso restore at R) from the journal alone:
 *      bun workers/auth/scripts/journal-restore.ts --fork <url> --journal journal.json --meta meta.json --since <R> --lost-at <L> [--apply]
 *    Export (ciphertext only, SELECT only; anchored on the last record BEFORE the window, so the contiguity proof has no lower-boundary hole):
 *      bunx wrangler d1 execute meowerse-auth-journal --remote --json --command "SELECT id, seq, at, kind, kid, iv, ct FROM journal WHERE seq >= (SELECT COALESCE(MAX(seq), 0) FROM journal WHERE at < <R-300>) ORDER BY seq" > journal.json
 *      bunx wrangler d1 execute meowerse-auth-journal --remote --json --command "SELECT k, v FROM journal_meta" > meta.json
 *    Tokens: FORK_AUTH_TOKEN, JOURNAL_KEYS (`k1:…,k2:…`, pasted by the owner from the password manager; never printed or stored).
 *
 * "Recent" is not "authoritative". The restore REFUSES (`journal_incomplete` / `journal_gap`, exit 1, nothing written) unless
 *  (a) complete_through >= R and >= L - 900 s (the 15 minute lag budget), AND
 *  (b) the exported seqs up to complete_seq are contiguous (no record deleted or never copied), AND
 *  (c) every record decrypts (unknown kid / bad tag => STOP, never a partial replay).
 * `--accept-gap <incident-ref>` proceeds anyway, marks the run as an INCIDENT in the output, and authenticated access must not
 * reopen until the owner signs off the reconciliation of the unproven window.
 *
 * Journal-mode restore ALWAYS applies the global invalidation (sessions, tokens, codes, tickets, management tokens) and deletes
 * every OAuth client SECRET while keeping the registrations, ownership and redirect URIs: a secret rotated inside the unproven
 * window cannot be told apart, so system clients are re-provisioned by the owner and third-party owners rotate in the dashboard.
 *
 * Output is COUNTS ONLY. Account ids needing support reconciliation (password disabled, locked out) go ONLY to `--reconcile-out`
 * (mode 0600). Replay is narrowing-only and idempotent: records are replayed from `at > R - 120 s` (the commit-skew margin).
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { REVOCATION_RETENTION_S } from "@meowerse/auth-shared";
import { createClient } from "@libsql/client";
import { SCHEMA } from "../src/db";
import { restoreRecipients } from "./restore-recipients";
import { eraseAccountStatements } from "../src/accounts";
import { checkpointStmt, replayPurgeStmt } from "../src/lifecycle";
import { JOURNAL_KINDS, openRecord, parseKeyRing, type SealedRecord } from "../src/journalCrypto";
import type { DbClient } from "../src/types";

type Stmt = { sql: string; args: unknown[] };
type Row = Record<string, unknown>;

/** Lag budget: three cron intervals (design §1.5). */
export const LAG_BUDGET_S = 900;
/** `at` is taken before commit: replay reaches this far before R. */
export const SKEW_S = 120;

export interface JournalRecord {
  id: string;
  seq: number;
  at: number;
  kind: string;
  body: Record<string, unknown>;
}
export interface JournalMeta {
  complete_seq: number;
  complete_through: number;
  floor_seq: number;
  present: boolean;
}

/** wrangler `d1 execute --json` prints `[{results:[…]}]`; also accept a bare array. */
export function rowsOf(text: string): Row[] {
  const j = JSON.parse(text) as unknown;
  if (Array.isArray(j) && j.length > 0 && typeof j[0] === "object" && j[0] !== null && "results" in (j[0] as object)) return ((j as { results: Row[] }[]).flatMap((x) => x.results ?? []));
  return Array.isArray(j) ? (j as Row[]) : [];
}

export function parseMeta(text: string): JournalMeta {
  const m = new Map(rowsOf(text).map((r) => [String(r.k), Number(r.v)]));
  return { complete_seq: m.get("complete_seq") ?? 0, complete_through: m.get("complete_through") ?? 0, floor_seq: m.get("floor_seq") ?? 0, present: m.has("complete_seq") && m.has("complete_through") };
}

/** Decrypt EVERY record or throw (no partial replay). Also validates kind and the id-only body shape. */
export async function decryptAll(rows: Row[], keys: string): Promise<JournalRecord[]> {
  const ring = await parseKeyRing(keys);
  const out: JournalRecord[] = [];
  for (const r of rows) {
    const sealed: SealedRecord = { id: String(r.id), seq: Number(r.seq), at: Number(r.at), kind: String(r.kind), kid: String(r.kid), iv: String(r.iv), ct: String(r.ct) };
    const body = await openRecord(ring, sealed);
    if (!(JOURNAL_KINDS as readonly string[]).includes(sealed.kind) || !Number.isInteger(sealed.seq) || !Number.isInteger(sealed.at)) throw new Error("journal_decrypt_failed");
    out.push({ id: sealed.id, seq: sealed.seq, at: sealed.at, kind: sealed.kind, body });
  }
  return out.sort((a, b) => a.seq - b.seq || a.at - b.at);
}

export interface Completeness {
  ok: boolean;
  reasons: string[];
}

/** The proof, not the vibe: time coverage AND seq contiguity up to the checkpoint. */
export function checkCompleteness(records: JournalRecord[], meta: JournalMeta, since: number, lostAt: number): Completeness {
  const reasons: string[] = [];
  if (!meta.present) reasons.push("journal_incomplete: no checkpoint (complete_seq/complete_through) in the journal");
  else {
    if (meta.complete_through < since) reasons.push("journal_incomplete: checkpoint older than the restore point");
    if (meta.complete_through < lostAt - LAG_BUDGET_S) reasons.push("journal_incomplete: checkpoint lags the loss time by more than 15 minutes");
    const seqs = [...new Set(records.map((r) => r.seq).filter((q) => q > meta.floor_seq && q <= meta.complete_seq))];
    // M1: the record AT the checkpoint must be present (retention always keeps the newest record), so deleting the newest/all records is refused.
    if (meta.complete_seq > meta.floor_seq && !seqs.includes(meta.complete_seq)) reasons.push("journal_gap: the record at the checkpoint is missing");
    if (seqs.length > 0) {
      const lo = Math.min(...seqs);
      const hi = Math.max(...seqs);
      if (seqs.length !== hi - lo + 1) reasons.push(`journal_gap: ${hi - lo + 1 - seqs.length} record(s) missing inside the checkpointed range`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

// ---- source-readable cross-check ---------------------------------------------------------------------------------------------

async function one(db: DbClient, sql: string, args: unknown[]): Promise<Row | undefined> {
  try {
    return (await db.execute({ sql, args })).rows[0];
  } catch (e) {
    if (/no such table/i.test(String((e as { message?: unknown })?.message ?? e))) return undefined;
    throw e;
  }
}

/** Number of records after R that the (readable) source does NOT reflect: wrong or corrupt source. */
export async function crossCheck(source: DbClient, records: JournalRecord[], since: number, now: number = Math.floor(Date.now() / 1000)): Promise<number> {
  let unmatched = 0;
  for (const r of records) {
    if (r.at <= since) continue;
    // Housekeeping purges account_revocations / rp_session_revocations after REVOCATION_RETENTION_S (8 d) while the journal keeps 30 d:
    // an older record cannot be matched against a live source and is skipped (a tombstone, unlink, consent and client deletion persist).
    if ((r.kind === "acct_revoked" || r.kind === "rp_session_revoked") && r.at < now - REVOCATION_RETENTION_S) continue;
    const a = String(r.body.a ?? "");
    const c = String(r.body.c ?? "");
    let ok = true;
    if (r.kind === "acct_deleted") ok = !!(await one(source, "SELECT 1 AS x FROM account_tombstones WHERE account_id = ?", [a]));
    else if (r.kind === "acct_revoked") ok = Number((await one(source, "SELECT revoked_before FROM account_revocations WHERE account_id = ?", [a]))?.revoked_before ?? -1) >= Number(r.body.rb);
    else if (r.kind === "telegram_unlinked") {
      const l = await one(source, "SELECT CAST(strftime('%s', linked_at) AS INTEGER) AS la FROM telegram_links WHERE account_id = ?", [a]);
      ok = !l || Number(l.la) > r.at;
    } else if (r.kind === "consent_revoked") {
      const l = await one(source, "SELECT CAST(strftime('%s', granted_at) AS INTEGER) AS ga FROM consents WHERE account_id = ? AND client_id = ?", [a, c]);
      ok = !l || Number(l.ga) > r.at;
    } else if (r.kind === "client_deleted") ok = (await one(source, "SELECT deleted_at FROM oauth_clients WHERE client_id = ?", [c]))?.deleted_at != null;
    else if (r.kind === "rp_session_revoked") {
      for (const sid of (r.body.s as unknown[]) ?? []) if (!(await one(source, "SELECT 1 AS x FROM rp_session_revocations WHERE client_id = ? AND session_id = ?", [c, String(sid)]))) ok = false;
    }
    // password_changed: not checkable from the source (the hash is not comparable); skipped by design.
    if (!ok) unmatched++;
  }
  return unmatched;
}

// ---- journal-only restore ------------------------------------------------------------------------------------------------------

export const COUNT_KEYS = [
  "journal_records", "journal_replayed", "sessions_revoked", "refresh_tokens_deleted", "access_tokens_revoked", "oauth_codes_deleted", "login_requests_deleted",
  "login_tickets_deleted", "login_ticket_ctx_deleted", "account_delete_confirmations_deleted", "management_tokens_revoked", "oauth_client_secrets_deleted",
  "acct_deleted_replayed", "acct_deleted_tombstoned", "acct_revoked", "password_disabled", "accounts_locked_out", "telegram_unlinked", "consent_revoked", "client_deleted", "rp_sessions",
] as const;
export type Counts = Record<(typeof COUNT_KEYS)[number], number>;

/** Tables the fork may predate (DDL not yet applied there) read as empty. */
async function count(db: DbClient, sql: string, args: unknown[] = []): Promise<number> {
  try {
    return Number((await db.execute({ sql, args })).rows[0]?.n ?? 0);
  } catch (e) {
    if (/no such table/i.test(String((e as { message?: unknown })?.message ?? e))) return 0;
    throw e;
  }
}

const GLOBAL: { key: keyof Counts; count: string; stmt: string }[] = [
  { key: "sessions_revoked", count: "SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL", stmt: "UPDATE sessions SET revoked_at = datetime('now') WHERE revoked_at IS NULL" },
  { key: "refresh_tokens_deleted", count: "SELECT COUNT(*) AS n FROM refresh_tokens", stmt: "DELETE FROM refresh_tokens" },
  { key: "access_tokens_revoked", count: "SELECT COUNT(*) AS n FROM access_tokens WHERE revoked_at IS NULL", stmt: "UPDATE access_tokens SET revoked_at = datetime('now') WHERE revoked_at IS NULL" },
  { key: "oauth_codes_deleted", count: "SELECT COUNT(*) AS n FROM oauth_codes", stmt: "DELETE FROM oauth_codes" },
  { key: "login_requests_deleted", count: "SELECT COUNT(*) AS n FROM login_requests", stmt: "DELETE FROM login_requests" },
  { key: "login_tickets_deleted", count: "SELECT COUNT(*) AS n FROM login_tickets", stmt: "DELETE FROM login_tickets" },
  { key: "login_ticket_ctx_deleted", count: "SELECT COUNT(*) AS n FROM login_ticket_ctx", stmt: "DELETE FROM login_ticket_ctx" },
  { key: "account_delete_confirmations_deleted", count: "SELECT COUNT(*) AS n FROM account_delete_confirmations", stmt: "DELETE FROM account_delete_confirmations" },
  { key: "management_tokens_revoked", count: "SELECT COUNT(*) AS n FROM management_tokens WHERE revoked_at IS NULL", stmt: "UPDATE management_tokens SET revoked_at = datetime('now') WHERE revoked_at IS NULL" },
  // OQ3 (owner, Addendum 7): uncertain client secrets are revoked/rotated; registrations, ownership and redirect URIs stay.
  { key: "oauth_client_secrets_deleted", count: "SELECT COUNT(*) AS n FROM oauth_client_secrets", stmt: "DELETE FROM oauth_client_secrets" },
];

/**
 * A fork is a backup at R: its AUTOINCREMENT counter is behind the journal's. Move it to the journal's top (monotone, idempotent) so
 * new records continue the proven sequence instead of reusing seqs (which the Worker's checkpoint would refuse as `regressed`).
 */
export async function bumpJournalSeq(fork: DbClient, top: number): Promise<void> {
  for (const st of SCHEMA.filter((x) => x.includes("journal_pending"))) await fork.execute(st);
  await fork.execute({ sql: "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'journal_pending'", args: [top] });
  await fork.execute({ sql: "INSERT INTO sqlite_sequence (name, seq) SELECT 'journal_pending', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'journal_pending')", args: [top] });
}

export interface JournalRestoreInput {
  fork: DbClient;
  records: JournalRecord[];
  meta: JournalMeta;
  since: number;
  lostAt: number;
  apply?: boolean;
  /** `--accept-gap <incident-ref>`: proceed despite an unproven window. */
  acceptGap?: string;
  /** M4: the dry-run counts file, required with `apply` (same discipline as restore-merge). */
  countsFile?: CountsFile;
  /** Identity of the fork for the counts-file binding (URL, never a token). */
  forkLabel?: string;
}
export interface CountsFile {
  fork: string;
  since: number;
  lostAt: number;
  counts: Counts;
}
/** An incident reference: a ticket-like token. Anything starting with `-` (a swallowed flag such as `--apply`) is refused. */
export const INCIDENT_REF = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{2,63}$/;
export interface JournalRestoreResult {
  counts: Counts;
  applied: boolean;
  incident: boolean;
  /** Fixed-string refusal reasons (empty when the proof held). */
  refused: string[];
  exitCode: number;
  /** I2: the journal's top seq. After ANY restore the owner MUST set journal_meta.floor_seq to it (holes above complete_seq otherwise stall the checkpoint forever). */
  floorSeqRequired: number;
  /** Account ids for support reconciliation: written ONLY to --reconcile-out. */
  reconcile: { password_disabled: string[]; accounts_locked_out: string[] };
}

export async function journalOnlyRestore(i: JournalRestoreInput): Promise<JournalRestoreResult> {
  if (i.acceptGap !== undefined && !INCIDENT_REF.test(i.acceptGap)) throw new Error("accept_gap_ref_invalid");
  const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as Counts;
  const floorSeqRequired = Math.max(i.meta.complete_seq, ...i.records.map((r) => r.seq), 0);
  const reconcile = { password_disabled: [] as string[], accounts_locked_out: [] as string[] };
  const proof = checkCompleteness(i.records, i.meta, i.since, i.lostAt);
  counts.journal_records = i.records.length;
  if (!proof.ok && !i.acceptGap) return { counts, applied: false, incident: false, refused: proof.reasons, exitCode: 1, floorSeqRequired, reconcile };
  const incident = !proof.ok;

  const plan: { key: keyof Counts | null; stmts: Stmt[] }[] = [];
  const f = i.fork;
  const registrations = await restoreRecipients(f);
  for (const g of GLOBAL) {
    counts[g.key] = await count(f, g.count);
    plan.push({ key: null, stmts: [{ sql: g.stmt, args: [] }] });
  }
  // Fork's seq counter must continue ABOVE the journal's, or new records would collide with / hide behind existing seqs.
  const top = Math.max(i.meta.complete_seq, ...i.records.map((r) => r.seq), 0);
  const disabled = new Set<string>();

  const fAcct = new Set((await f.execute("SELECT id FROM accounts")).rows.map((r) => String(r.id)));
  const deletes: { accountId: string; at: number; unblock: Stmt[] }[] = [];
  const handled = new Set<string>();
  for (const r of i.records) {
    if (r.at <= i.since - SKEW_S) continue;
    const a = String(r.body.a ?? "");
    const c = String(r.body.c ?? "");
    counts.journal_replayed++;
    if (r.kind === "acct_deleted") {
      if (fAcct.has(a)) {
        const owned = (await f.execute({ sql: "SELECT client_id FROM oauth_clients WHERE owner_account_id = ? AND deleted_at IS NULL", args: [a] })).rows;
        deletes.push({ accountId: a, at: r.at, unblock: owned.map((o) => ({ sql: "UPDATE oauth_clients SET deleted_at = datetime('now') WHERE client_id = ? AND deleted_at IS NULL", args: [o.client_id] })) });
        counts.acct_deleted_replayed++;
        handled.add(a);
      } else {
        plan.push({ key: "acct_deleted_tombstoned", stmts: [{ sql: "INSERT OR IGNORE INTO account_tombstones (account_id, deleted_at) VALUES (?, ?)", args: [a, r.at] }, checkpointStmt(a, r.at), replayPurgeStmt(a, r.at)] });
        counts.acct_deleted_tombstoned++;
      }
    } else if (r.kind === "acct_revoked") {
      plan.push({ key: "acct_revoked", stmts: [checkpointStmt(a, Number(r.body.rb))] });
      counts.acct_revoked++;
    } else if (r.kind === "password_changed") {
      // The old password must never work again: disable it (the owner reconciles support for the listed accounts).
      if (fAcct.has(a) && !disabled.has(a) && (await count(f, "SELECT COUNT(*) AS n FROM password_credentials WHERE account_id = ?", [a])) > 0) {
        disabled.add(a);
        plan.push({ key: "password_disabled", stmts: [{ sql: "DELETE FROM password_credentials WHERE account_id = ?", args: [a] }] });
        counts.password_disabled++;
        reconcile.password_disabled.push(a);
      }
    } else if (r.kind === "telegram_unlinked") {
      plan.push({ key: "telegram_unlinked", stmts: [{ sql: "DELETE FROM telegram_links WHERE account_id = ?", args: [a] }, { sql: "UPDATE accounts SET verified = 0, identity_epoch = identity_epoch + 1 WHERE id = ?", args: [a] }] });
      counts.telegram_unlinked++;
    } else if (r.kind === "consent_revoked") {
      plan.push({ key: "consent_revoked", stmts: [{ sql: "DELETE FROM consents WHERE account_id = ? AND client_id = ?", args: [a, c] }] });
      counts.consent_revoked++;
    } else if (r.kind === "client_deleted") {
      plan.push({ key: "client_deleted", stmts: [
        { sql: "UPDATE oauth_clients SET status = 'disabled', deleted_at = datetime('now') WHERE client_id = ? AND deleted_at IS NULL", args: [c] },
        { sql: "DELETE FROM consents WHERE client_id = ?", args: [c] },
        { sql: "UPDATE access_tokens SET revoked_at = datetime('now') WHERE client_id = ?", args: [c] },
      ] });
      counts.client_deleted++;
    } else if (r.kind === "rp_session_revoked") {
      const sids = ((r.body.s as unknown[]) ?? []).map(String);
      plan.push({ key: "rp_sessions", stmts: sids.map((s) => ({ sql: "INSERT OR IGNORE INTO rp_session_revocations (client_id, session_id, revoked_at) VALUES (?, ?, ?)", args: [c, s, r.at] })) });
      counts.rp_sessions += sids.length;
    }
  }
  // Accounts left with neither a password nor a Telegram link cannot sign in at all: support reconciliation (ids -> file only).
  for (const a of new Set(reconcile.password_disabled)) {
    if (handled.has(a)) continue;
    const tg = await count(f, "SELECT COUNT(*) AS n FROM telegram_links WHERE account_id = ?", [a]);
    const unlinked = i.records.some((r) => r.kind === "telegram_unlinked" && r.body.a === a && r.at > i.since - SKEW_S);
    if (tg === 0 || unlinked) {
      counts.accounts_locked_out++;
      reconcile.accounts_locked_out.push(a);
    }
  }

  if (!i.apply) return { counts, applied: false, incident, refused: proof.ok ? [] : proof.reasons, exitCode: 0, floorSeqRequired, reconcile };

  const c = i.countsFile;
  if (!c) throw new Error("counts_required: run the dry-run first and pass its --counts file");
  if (c.fork !== (i.forkLabel ?? "fork") || c.since !== i.since || c.lostAt !== i.lostAt) throw new Error("counts_file_is_for_a_different_fork_or_window");
  const diff = COUNT_KEYS.filter((k) => c.counts[k] !== counts[k]);
  if (diff.length) throw new Error(`counts_changed_since_dry_run: ${diff.join(",")}`);
  await bumpJournalSeq(f, top);
  for (const p of plan) await f.batch(p.stmts, "write");
  for (const d of deletes) {
    if (d.unblock.length) await f.batch(d.unblock, "write");
    // The exact deleteAccount batch (guards, tombstone, checkpoint, purge event, journal record), as restore-merge replays it.
    await f.batch(eraseAccountStatements(d.accountId, { ipTrunc: null, uaHash: null }, d.at, true, "account.delete_replayed"), "write");
  }
  if (registrations !== await restoreRecipients(f)) throw new Error("restore_recipient_mismatch");
  await f.execute({ sql: "INSERT INTO audit_log (event) VALUES (?)", args: [incident ? "restore.journal_incident" : "restore.journal"] });
  return { counts, applied: true, incident, refused: proof.ok ? [] : proof.reasons, exitCode: 0, floorSeqRequired, reconcile };
}

// ---- CLI ------------------------------------------------------------------------------------------------------------------------

const arg = (argv: string[], name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  const fork = arg(argv, "fork");
  const jf = arg(argv, "journal");
  const mf = arg(argv, "meta");
  const since = Number(arg(argv, "since"));
  const lostAt = Number(arg(argv, "lost-at"));
  const apply = argv.includes("--apply");
  const countsPath = arg(argv, "counts");
  if (!argv.includes("--journal-only") || !fork || !jf || !mf || !Number.isInteger(since) || since <= 0 || !Number.isInteger(lostAt) || lostAt <= 0 || (apply && !countsPath)) {
    console.error("usage: journal-restore.ts --journal-only --fork <url> --journal j.json --meta m.json --since <R> --lost-at <L> [--accept-gap <incident-ref>] [--reconcile-out f] [--counts-out c.json | --apply --counts c.json]");
    return 2;
  }
  try {
    if (!env.JOURNAL_KEYS) throw new Error("journal_key_missing");
    const records = await decryptAll(rowsOf(readFileSync(jf, "utf8")), env.JOURNAL_KEYS);
    const r = await journalOnlyRestore({
      fork: createClient({ url: fork, authToken: env.FORK_AUTH_TOKEN }) as unknown as DbClient,
      forkLabel: fork, records, meta: parseMeta(readFileSync(mf, "utf8")), since, lostAt, apply, acceptGap: arg(argv, "accept-gap"),
      countsFile: countsPath ? (JSON.parse(readFileSync(countsPath, "utf8")) as CountsFile) : undefined,
    });
    console.log(JSON.stringify({ mode: r.applied ? "applied" : "dry-run", incident: r.incident, refused: r.refused, counts: r.counts }, null, 2));
    console.log(`floor_seq_required=${r.floorSeqRequired}`);
    const out = arg(argv, "reconcile-out");
    if (out && r.exitCode === 0) {
      writeFileSync(out, JSON.stringify(r.reconcile, null, 2), { mode: 0o600 });
      chmodSync(out, 0o600); // `mode` only applies when the file is created
    }
    const cout = arg(argv, "counts-out");
    if (cout && !r.applied && r.exitCode === 0) writeFileSync(cout, JSON.stringify({ fork, since, lostAt, counts: r.counts } satisfies CountsFile, null, 2));
    if (r.refused.length && r.exitCode !== 0) console.error("journal_restore_refused: nothing was written; see `refused`. Declare an incident with --accept-gap <ref> only after the owner decided.");
    if (r.incident) console.error("INCIDENT: the journal could not prove completeness. Do NOT reopen authenticated access until the owner signs off the reconciliation of the unproven window.");
    if (r.applied) console.error(`MANDATORY NEXT STEP: set journal_meta.floor_seq to ${r.floorSeqRequired} on the journal D1 (docs/runbooks/security-journal.md); without it the checkpoint can stall forever.`);
    return r.exitCode;
  } catch (e) {
    // Fixed codes only: a libSQL/driver message could carry a URL or SQL, and key errors must never echo input.
    const code = /^(journal_[a-z0-9_]+|counts_[a-z_]+|accept_gap_ref_invalid)/.exec((e as Error).message)?.[0] ?? "restore_error";
    console.error(`journal_restore_failed: ${code}`);
    return 1;
  }
}

if (process.argv[1] && /journal-restore\.[tj]s$/.test(process.argv[1])) process.exit(await main(process.argv.slice(2), process.env));
