import { verifyLogoutToken, verifySecurityEvent, createJwksSource, LifecycleTokenError, type JwksSource } from "@meowerse/auth";
import { SUB_RE } from "@meowerse/auth-shared";
import type { Conversation } from "./conversation";
import type { UserInbox } from "./inbox";
import type { Deps } from "./deps";
import { leave } from "./members";
import { othersGuard, isGuardAbort } from "./erased";
import type { DbClient, Env } from "./types";

/**
 * Account-lifecycle CONSUMER (WP3 spec 8, 9 + completion design 2026-12-09): the receiving half of the Auth outbox.
 * - POST /oidc/backchannel-logout and /oidc/security-events (signed, replay-safe, idempotent),
 * - the job runner that closes sockets and erases a purged account in bounded, resumable steps (per-chat work items),
 * - hourly reconciliation against Auth, and the restore gate (the safety net for restored backups).
 * ENFORCEMENT is NOT behind `LIFECYCLE_RECEIVER`: erased-login refusal, the insert guards (erased.ts), logout reporting
 * and the restore gate run regardless. Only ingestion, the job runner and the health ping are receiver-gated, so a
 * rollback of the receiver never lifts a denial. Logs carry counts only (spec I8): never a sub, username, IP or token.
 */
const DAY = 86_400_000;
const INBOX_TTL_MS = 8 * DAY;
const ERASED_TTL_MS = 90 * DAY;
const JOBS_DONE_TTL_MS = 30 * DAY;
const LEASE_MS = 120_000;
const SKEW_S = 60;
const MAX_BODY = 8192;
/** Per-chat items and whole jobs: 5 min doubling to a 6 h cap; 14 attempts is about 2 days, then dead / parked (owner Q2). */
const MAX_ATTEMPTS = 14;
const BACKOFF_BASE_MS = 300_000;
const BACKOFF_CAP_MS = 6 * 3_600_000;
// Coupling: the restore gate's "unsent = 0" drain proof is only sound while OUTBOX_TTL_MS outlives a session (SESSION_TTL_MS = 7 d, fixed
// at creation, session.ts): an unsent row must outlive every session it could resurrect. Do not shorten one without the other.
export const OUTBOX_TTL_MS = 8 * DAY;
const OUTBOX_BATCH = 100;
/** Restore gate: Auth pages per cron run, and the lowered job budget while the gate is closed (see the PR body: subrequest limit). */
const GATE_PAGES = 6;
const GATE_JOB_BUDGET = 15;
const GATE_CACHE_MS = 30_000;
const GATE_SKEW_S = 60;
const HEX64 = /^[0-9a-f]{64}$/;
/**
 * Budget units one request / one cron run may spend, per Workers Free 50 subrequests (spec E9). A unit is one D1 query
 * (counted by the wrapper in runJobs) or one DO call; the cron also spends about 4 on prune + outbox and up to 14 hourly.
 */
const INLINE_BUDGET = 35;
const CRON_BUDGET = 30;
/** Budget units a per-chat step may cost (about 5 D1 queries plus its DO call): a step only starts with this much left. */
const CHAT_COST = 6;
const RECONCILE_BATCH = 100;

export const receiverOn = (env: Env): boolean => env.LIFECYCLE_RECEIVER === "1";
const flagMode = (v: string | undefined): "0" | "dry" | "1" => (v === "1" ? "1" : v === "dry" ? "dry" : "0");

type ConvNs = DurableObjectNamespace<Conversation>;
type InboxNs = DurableObjectNamespace<UserInbox>;
const conv = (env: Env, chatId: string) => (env.CONVERSATION as unknown as ConvNs).get((env.CONVERSATION as unknown as ConvNs).idFromName(chatId));
const inbox = (env: Env, sub: string) => (env.USER_INBOX as unknown as InboxNs).get((env.USER_INBOX as unknown as InboxNs).idFromName("inbox:" + sub));

const NS = { "Cache-Control": "no-store" };
const respond = (status: number, body?: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { ...NS, "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
  });

const jwksByEnv = new WeakMap<object, JwksSource>();
function jwksFor(env: Env, deps: Deps): JwksSource {
  let j = jwksByEnv.get(env);
  if (!j) jwksByEnv.set(env, (j = createJwksSource(env.OIDC_ISSUER!, deps.fetchFn)));
  return j;
}

/** Method, Origin and size gates shared by both endpoints; returns the body text or a rejecting Response. */
async function readGuarded(req: Request): Promise<string | Response> {
  if (req.method !== "POST") return respond(405, { error: "method_not_allowed" });
  if (req.headers.get("Origin") !== null) return respond(403, { error: "forbidden" }); // server-to-server only
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return respond(413, { error: "too_large" });
  const text = await req.text();
  return text.length > MAX_BODY ? respond(413, { error: "too_large" }) : text;
}

const randomId = (prefix: string): string => prefix + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Phase A of a purge, ONE atomic D1 batch (spec 8.2): immediate denial. `jti` absent = reconcile (no inbox row). */
function purgeStatements(sub: string, now: number, source: "event" | "reconcile", jobId: string, jti?: string): { sql: string; params: unknown[] }[] {
  return [
    ...(jti ? [{ sql: "INSERT OR IGNORE INTO lifecycle_inbox (jti, kind, received_at, expires_at) VALUES (?, 'purge', ?, ?)", params: [jti, now, now + INBOX_TTL_MS] }] : []),
    { sql: "INSERT OR IGNORE INTO erased_subjects (sub, erased_at, source) VALUES (?, ?, ?)", params: [sub, now, source] },
    { sql: "DELETE FROM sessions WHERE user_id = ?", params: [sub] },
    { sql: "DELETE FROM push_subscriptions WHERE user_id = ?", params: [sub] },
    { sql: "DELETE FROM join_requests WHERE user_id = ?", params: [sub] },
    { sql: "DELETE FROM users WHERE id = ?", params: [sub] },
    { sql: "INSERT OR IGNORE INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at) VALUES (?, 'purge', ?, 'A2', ?, ?)", params: [jobId, sub, now, now] },
  ];
}

/** Run one just-created job inline; a failure leaves it open for the cron (never fails the request). */
async function runInline(env: Env, deps: Deps, jobId: string): Promise<void> {
  try { await runJobs(env, deps, INLINE_BUDGET, jobId); } catch { console.log("lifecycle_inline_failed"); }
}

/**
 * Meowsenger's own sign-out of ONE device (`POST /auth/logout`): the session row is already gone; queue a revoke job so
 * that device's passive sockets close too (the other devices' sessions are re-checked and stay open). No-op while off.
 */
export async function revokeAfterLocalLogout(env: Env, deps: Deps, sub: string): Promise<void> {
  if (!receiverOn(env)) return;
  const db = deps.getDb();
  const now = deps.now();
  const id = randomId("job_");
  try {
    const [n] = await db.batch!([
      { sql: "INSERT INTO lifecycle_jobs (id, kind, sub, toe, phase, created_at, updated_at) SELECT ?, 'revoke', ?, ?, 'A', ?, ? WHERE NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub = ?)", params: [id, sub, now, now, now, sub] },
    ]);
    if (n) await runInline(env, deps, id);
  } catch {
    console.log("lifecycle_local_logout_enqueue_failed"); // the sockets still re-check their session per frame; the logout itself already succeeded
  }
}

/** POST /oidc/backchannel-logout (OIDC Back-Channel Logout 1.0, account-wide). */
export async function handleBackchannelLogout(req: Request, env: Env, deps: Deps): Promise<Response> {
  const body = await readGuarded(req);
  if (body instanceof Response) return body;
  const token = new URLSearchParams(body).get("logout_token") ?? "";
  let ev: { sub: string; jti: string; toe: number };
  try {
    ev = await verifyLogoutToken(token, { issuer: env.OIDC_ISSUER!, clientId: env.OIDC_CLIENT_ID!, jwks: jwksFor(env, deps), now: Math.floor(deps.now() / 1000) });
  } catch (e) {
    console.log(`bcl_reject ${e instanceof LifecycleTokenError ? e.code : "error"}`);
    return respond(400, { error: "invalid_request" });
  }
  const db = deps.getDb();
  const now = deps.now();
  const tMs = (ev.toe + SKEW_S) * 1000;
  try {
    if (await db.first("SELECT 1 AS ok FROM lifecycle_inbox WHERE jti = ?", [ev.jti])) return respond(200); // redelivery
    const [, sessions, push] = await db.batch!([
      { sql: "INSERT OR IGNORE INTO lifecycle_inbox (jti, kind, received_at, expires_at) VALUES (?, 'logout', ?, ?)", params: [ev.jti, now, now + INBOX_TTL_MS] },
      // Monotone in toe: an older or delayed event can only delete less, never restore, and a login made after toe+60s survives.
      { sql: "DELETE FROM sessions WHERE user_id = ? AND created_at <= ?", params: [ev.sub, tMs] },
      { sql: "DELETE FROM push_subscriptions WHERE user_id = ? AND created_at <= ?", params: [ev.sub, tMs] },
      { sql: "INSERT INTO lifecycle_jobs (id, kind, sub, toe, phase, created_at, updated_at) SELECT ?, 'revoke', ?, ?, 'A', ?, ? WHERE NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub = ?)", params: [randomId("job_"), ev.sub, tMs, now, now, ev.sub] },
    ]);
    console.log(`lifecycle_logout sessions=${sessions} push=${push}`);
    const job = await db.first("SELECT id FROM lifecycle_jobs WHERE kind = 'revoke' AND sub = ? AND done_at IS NULL ORDER BY created_at DESC LIMIT 1", [ev.sub]);
    if (job) await runInline(env, deps, String(job.id));
  } catch {
    return respond(503, { error: "temporarily_unavailable" });
  }
  return respond(200);
}

/** POST /oidc/security-events (RFC 8935 push delivery of an RFC 8417 SET): account-purged, endpoint verification. */
export async function handleSecurityEvents(req: Request, env: Env, deps: Deps): Promise<Response> {
  const body = await readGuarded(req);
  if (body instanceof Response) return body;
  let ev: Awaited<ReturnType<typeof verifySecurityEvent>>;
  try {
    ev = await verifySecurityEvent(body.trim(), { issuer: env.OIDC_ISSUER!, clientId: env.OIDC_CLIENT_ID!, jwks: jwksFor(env, deps), now: Math.floor(deps.now() / 1000) });
  } catch (e) {
    const code = e instanceof LifecycleTokenError ? e.code : "error";
    console.log(`set_reject ${code}`);
    return respond(400, { err: code, description: "invalid security event token" });
  }
  if (ev.kind === "verify") return respond(202, { state: ev.state }); // no D1 write
  if (ev.kind === "unknown") { console.log("lifecycle_unknown_event"); return respond(202, {}); }
  const db = deps.getDb();
  const jobId = randomId("job_");
  try {
    if (await db.first("SELECT 1 AS ok FROM lifecycle_inbox WHERE jti = ?", [ev.jti])) return respond(202, {});
    await db.batch!(purgeStatements(ev.sub, deps.now(), "event", jobId, ev.jti));
    const job = await db.first("SELECT id FROM lifecycle_jobs WHERE kind = 'purge' AND sub = ? AND done_at IS NULL", [ev.sub]);
    if (job) await runInline(env, deps, String(job.id));
  } catch {
    return respond(503, { error: "temporarily_unavailable" });
  }
  return respond(202, {});
}

// ---------------------------------------------------------------------------------------------------------------
// Job runner (spec 8.4, design 4.3 / 4.4)

interface Job { id: string; kind: string; sub: string | null; chat_id: string | null; toe: number | null; phase: string; cursor: string | null; attempts: number; created_at: number }
interface Ctx { env: Env; db: DbClient; deps: Deps; budget: { left: number }; owner: string; orphan: { rooms: number; rows: number } }
type Cat = "do_call" | "d1" | "lease_lost" | "auth_unavailable" | "auth_rejected" | "other";
type Op = "revalidate" | "erase" | "wipe" | "orphan";
/** A step result: done, more to do later, or only dead items remain (the job is parked). */
type StepResult = boolean | "parked";
const spend = (c: Ctx, need = 3): boolean => c.budget.left >= need && (c.budget.left--, true);
/** Counts every D1 query against the budget (a step starts only when `need` units remain, so it cannot overshoot far). */
function counted(db: DbClient, b: { left: number }): DbClient {
  return {
    all: (q, p) => (b.left--, db.all(q, p)), first: (q, p) => (b.left--, db.first(q, p)), run: (q, p) => (b.left--, db.run(q, p)),
    batch: (st) => (b.left--, db.batch!(st)),
  };
}

/** Failure category carried to the health report. Never the error text (I8). */
class Tagged extends Error { constructor(readonly cat: Cat) { super(cat); this.name = "Tagged"; } }
async function tag<T>(cat: Cat, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (isLimit(e)) throw new BudgetExhausted();
    throw e instanceof Tagged || e instanceof BudgetExhausted || (e as Error)?.message === "lease_lost" ? e : new Tagged(cat);
  }
}
/** The runtime refused a subrequest: the run is out of budget, which is NOT a failed attempt (never counts toward parking). */
class BudgetExhausted extends Error { constructor() { super("budget_exhausted"); } }
const isLimit = (e: unknown): boolean => /too many subrequests/i.test(String((e as Error)?.message ?? e));
const catOf = (e: unknown): Cat => (e instanceof Tagged ? e.cat : (e as Error)?.message === "lease_lost" ? "lease_lost" : "other");
const backoffMs = (attempts: number): number => Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_CAP_MS);

async function claim(c: Ctx, limit: number, onlyId?: string): Promise<Job[]> {
  const now = c.deps.now();
  const orphanOn = flagMode(c.env.LIFECYCLE_ORPHAN_CLEANUP) === "0" ? 0 : 1;
  const rows = await c.db.all(
    `UPDATE lifecycle_jobs SET lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id IN (SELECT id FROM lifecycle_jobs WHERE done_at IS NULL AND parked_at IS NULL AND (lease_until IS NULL OR lease_until < ?) AND (kind <> 'orphan' OR ? = 1)${onlyId ? " AND id = ?" : ""} ORDER BY created_at LIMIT ?)
     RETURNING id, kind, sub, chat_id, toe, phase, cursor, attempts, created_at`,
    [c.owner, now + LEASE_MS, now, now, orphanOn, ...(onlyId ? [onlyId] : []), limit],
  );
  return rows.map((r) => ({ id: String(r.id), kind: String(r.kind), sub: r.sub == null ? null : String(r.sub), chat_id: r.chat_id == null ? null : String(r.chat_id), toe: r.toe == null ? null : Number(r.toe), phase: String(r.phase), cursor: r.cursor == null ? null : String(r.cursor), attempts: Number(r.attempts), created_at: Number(r.created_at) }));
}

/** Persist progress; 0 rows = the lease was lost, so stop (another run owns the job now). */
async function save(c: Ctx, j: Job, phase: string, cursor: string | null): Promise<void> {
  j.phase = phase; j.cursor = cursor;
  const n = await tag("d1", () => c.db.run("UPDATE lifecycle_jobs SET phase = ?, cursor = ?, attempts = 0, updated_at = ? WHERE id = ? AND lease_owner = ?", [phase, cursor, c.deps.now(), j.id, c.owner]));
  if (n === 0) throw new Error("lease_lost");
}

/** Upsert the failed per-chat item with backoff; dead after MAX_ATTEMPTS (the job is then parked, never dropped). */
async function recordFailure(c: Ctx, j: Job, op: Op, chatId: string, attempts: number, cat: Cat): Promise<void> {
  const now = c.deps.now();
  const dead = attempts >= MAX_ATTEMPTS;
  if (dead) console.log(`lifecycle_item_dead op=${op} category=${cat}`);
  await tag("d1", () => c.db.run(
    `INSERT INTO lifecycle_job_items (job_id, chat_id, op, attempts, next_attempt_at, category, dead_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(job_id, chat_id, op) DO UPDATE SET attempts = excluded.attempts, next_attempt_at = excluded.next_attempt_at, category = excluded.category, dead_at = excluded.dead_at`,
    [j.id, chatId, op, attempts, now + backoffMs(attempts), cat, dead ? now : null],
  ));
}

/** One per-chat operation. A failure never propagates (it becomes an item), except a lost lease. `clear` drops the item on success. */
async function attempt(c: Ctx, j: Job, op: Op, chatId: string, prev: number, clear: boolean): Promise<void> {
  try {
    await runOp(c, j, op, chatId);
    if (clear) await tag("d1", () => c.db.run("DELETE FROM lifecycle_job_items WHERE job_id = ? AND chat_id = ? AND op = ?", [j.id, chatId, op]));
  } catch (e) {
    if (isLimit(e)) throw new BudgetExhausted();
    if (catOf(e) === "lease_lost" || e instanceof BudgetExhausted) throw e;
    await recordFailure(c, j, op, chatId, prev + 1, catOf(e));
  }
}

function runOp(c: Ctx, j: Job, op: Op, chatId: string): Promise<void> {
  const sub = j.sub!;
  if (op === "revalidate") return tag("do_call", async () => { await conv(c.env, chatId).revalidateUser(sub); });
  if (op === "erase") return purgeChat(c, j, chatId);
  if (op === "wipe") return tag("do_call", async () => { await conv(c.env, chatId).eraseUser(sub, { wipe: true }); });
  return tag("do_call", async () => {
    const res = await conv(c.env, chatId).eraseUser(sub, { wipe: false, dryRun: flagMode(c.env.LIFECYCLE_ORPHAN_CLEANUP) !== "1" });
    c.orphan.rooms++; c.orphan.rows += res.messages + res.reactions + res.dedupe;
  });
}

/** Visit chats in id order from the cursor, one operation each; a failing chat is parked as an item and the sweep moves on. */
async function sweep(c: Ctx, j: Job, op: Op, page: (cursor: string, limit: number) => Promise<string[]>): Promise<boolean> {
  for (;;) {
    const ids = await tag("d1", () => page(j.cursor ?? "", Math.max(1, Math.floor(c.budget.left / CHAT_COST))));
    if (ids.length === 0) return true;
    for (const id of ids) {
      if (!spend(c, CHAT_COST)) return false;
      await attempt(c, j, op, id, 0, false);
      await save(c, j, j.phase, id);
    }
  }
}
const memberChats = (c: Ctx, sub: string) => async (cur: string, limit: number): Promise<string[]> =>
  (await c.db.all("SELECT chat_id FROM chat_members WHERE user_id = ? AND chat_id > ? ORDER BY chat_id LIMIT ?", [sub, cur, limit])).map((r) => String(r.chat_id));

/** Run this job's due items (backoff elapsed). clean = no items left; false = live items wait; "parked" = only dead items remain. */
async function drain(c: Ctx, j: Job): Promise<StepResult> {
  const due = await tag("d1", () => c.db.all("SELECT chat_id, op, attempts FROM lifecycle_job_items WHERE job_id = ? AND dead_at IS NULL AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?", [j.id, c.deps.now(), Math.max(1, Math.floor(c.budget.left / CHAT_COST))]));
  for (const it of due) {
    if (!spend(c, CHAT_COST)) return false;
    await attempt(c, j, String(it.op) as Op, String(it.chat_id), Number(it.attempts), true);
  }
  const left = await tag("d1", () => c.db.first("SELECT COUNT(*) AS n, COALESCE(SUM(dead_at IS NULL), 0) AS live FROM lifecycle_job_items WHERE job_id = ?", [j.id]));
  if (!left || Number(left.n) === 0) return true;
  return Number(left.live) > 0 ? false : "parked";
}

async function stepRevoke(c: Ctx, j: Job): Promise<StepResult> {
  const sub = j.sub!;
  if (j.phase === "A") {
    if (!spend(c)) return false;
    await tag("do_call", () => inbox(c.env, sub).closeSessions(sub));
    await save(c, j, "B", "");
  }
  if (j.phase === "B") {
    if (!(await sweep(c, j, "revalidate", memberChats(c, sub)))) return false;
    await save(c, j, "Z", null); // pass complete: only items remain
  }
  return drain(c, j);
}

/**
 * Phase B for ONE chat. An empty room is decided in a single D1 batch (abort if any other member now exists, delete the
 * rows, queue the durable wipe), THEN the DO is wiped from the item: a DM reopen or invite join racing the count either
 * lands before the batch (the batch aborts, non-wipe path) or finds the chat row gone (its guarded insert adds nothing).
 */
async function purgeChat(c: Ctx, j: Job, chatId: string): Promise<void> {
  const sub = j.sub!;
  const others = Number((await tag("d1", () => c.db.first("SELECT COUNT(*) AS n FROM chat_members WHERE chat_id = ? AND user_id <> ?", [chatId, sub])))?.n ?? 0);
  if (others === 0) {
    let decided = false;
    try {
      await c.db.batch!([
        othersGuard(chatId, sub),
        { sql: "DELETE FROM chat_members WHERE chat_id = ?", params: [chatId] },
        { sql: "DELETE FROM join_requests WHERE chat_id = ?", params: [chatId] },
        { sql: "DELETE FROM chats WHERE id = ?", params: [chatId] },
        { sql: "INSERT OR IGNORE INTO lifecycle_job_items (job_id, chat_id, op, attempts, next_attempt_at) VALUES (?, ?, 'wipe', 0, ?)", params: [j.id, chatId, c.deps.now()] },
      ]);
      decided = true;
    } catch (e) {
      if (!isGuardAbort(e)) throw new Tagged("d1");
    }
    if (decided) { await attempt(c, j, "wipe", chatId, 0, true); return; }
  }
  await tag("do_call", async () => { await conv(c.env, chatId).eraseUser(sub, { wipe: false }); });
  await tag("d1", () => leave(c.db, chatId, sub));
}

async function stepPurge(c: Ctx, j: Job): Promise<StepResult> {
  const sub = j.sub!;
  if (j.phase === "A2") {
    if (j.cursor === null) {
      if (!spend(c)) return false;
      await tag("do_call", () => inbox(c.env, sub).purgeUser(sub));
      await save(c, j, "A2", "");
    }
    if (!(await sweep(c, j, "revalidate", memberChats(c, sub)))) return false;
    await save(c, j, "B", null);
  }
  for (;;) {
    if (j.phase === "B") {
      if (!(await sweep(c, j, "erase", memberChats(c, sub)))) return false;
      await save(c, j, "D", null);
    }
    // D: final sweep of what D1 still holds (the chat summary columns, a late session or user row).
    await tag("d1", () => c.db.batch!([
      { sql: "UPDATE chats SET created_by = 'deleted' WHERE created_by = ?", params: [sub] },
      { sql: "UPDATE chats SET last_sender_id = NULL WHERE last_sender_id = ?", params: [sub] },
      { sql: "DELETE FROM sessions WHERE user_id = ?", params: [sub] },
      { sql: "DELETE FROM push_subscriptions WHERE user_id = ?", params: [sub] },
      { sql: "DELETE FROM join_requests WHERE user_id = ?", params: [sub] },
      { sql: "DELETE FROM users WHERE id = ?", params: [sub] },
    ]));
    const r = await drain(c, j);
    if (r !== true) return r;
    // Items are all gone. A membership still left (another user re-added the sub before Phase A): go round again.
    if (await tag("d1", () => c.db.first("SELECT 1 AS ok FROM chat_members WHERE user_id = ?", [sub]))) { await save(c, j, "B", null); continue; }
    return true;
  }
}

/** Destructive orphan cleanup (own flag, default OFF): tombstone a purged sub's messages in rooms it left earlier. */
async function stepOrphan(c: Ctx, j: Job): Promise<StepResult> {
  const dry = flagMode(c.env.LIFECYCLE_ORPHAN_CLEANUP) !== "1";
  try {
    if (j.phase !== "Z") {
      if (!(await sweep(c, j, "orphan", async (cur, limit) => (await c.db.all("SELECT id FROM chats WHERE id > ? ORDER BY id LIMIT ?", [cur, limit])).map((r) => String(r.id))))) return false;
      await save(c, j, "Z", null);
    }
    return await drain(c, j);
  } finally {
    console.log(`orphan_${dry ? "dry" : "run"} chats=${c.orphan.rooms} rows=${c.orphan.rows}`);
  }
}

/** Restore repair (spec 9.3): re-apply every erasure to one chat whose DO was restored from a backup. */
async function stepReapply(c: Ctx, j: Job): Promise<StepResult> {
  for (;;) {
    const subs = await tag("d1", () => c.db.all("SELECT sub FROM erased_subjects WHERE sub > ? ORDER BY sub LIMIT 50", [j.cursor ?? ""]));
    if (subs.length === 0) return true;
    if (!spend(c)) return false;
    await tag("do_call", () => conv(c.env, j.chat_id!).eraseUser(subs.map((r) => String(r.sub)), { wipe: false }));
    await save(c, j, "A", String(subs[subs.length - 1]!.sub));
  }
}

async function finish(c: Ctx, j: Job): Promise<void> {
  await tag("d1", () => c.db.run("UPDATE lifecycle_jobs SET done_at = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_owner = ?", [c.deps.now(), c.deps.now(), j.id, c.owner]));
  if (j.kind === "purge") {
    console.log(`lifecycle_purge_done ms=${c.deps.now() - j.created_at}`);
    if (flagMode(c.env.LIFECYCLE_ORPHAN_CLEANUP) !== "0") {
      const now = c.deps.now();
      await tag("d1", () => c.db.run("INSERT OR IGNORE INTO lifecycle_jobs (id, kind, sub, phase, cursor, created_at, updated_at) VALUES (?, 'orphan', ?, 'C', '', ?, ?)", [randomId("job_"), j.sub, now, now]));
    }
  }
}

/** Park a job: it leaves the claim set, is reported by the health ping, and resumes only on an operator requeue (runbook). */
async function park(c: Ctx, j: Job): Promise<void> {
  const dead = await tag("d1", () => c.db.first("SELECT category FROM lifecycle_job_items WHERE job_id = ? AND dead_at IS NOT NULL ORDER BY dead_at LIMIT 1", [j.id]));
  const cat = String(dead?.category ?? "other");
  await tag("d1", () => c.db.run("UPDATE lifecycle_jobs SET parked_at = ?, last_error = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_owner = ?", [c.deps.now(), cat, c.deps.now(), j.id, c.owner]));
  console.log(`lifecycle_job_parked kind=${j.kind} phase=${j.phase} category=${cat}`);
}

/** Claim up to 3 jobs (or exactly `onlyId`) and advance each within the DO-call budget. Never throws for one bad job. */
export async function runJobs(env: Env, deps: Deps, budget: number, onlyId?: string): Promise<void> {
  const b = { left: budget };
  const c: Ctx = { env, db: counted(deps.getDb(), b), deps, budget: b, owner: randomId("own_"), orphan: { rooms: 0, rows: 0 } };
  for (const j of await claim(c, 3, onlyId)) {
    try {
      const r = j.kind === "revoke" ? await stepRevoke(c, j) : j.kind === "purge" ? await stepPurge(c, j) : j.kind === "orphan" ? await stepOrphan(c, j) : await stepReapply(c, j);
      if (r === true) await finish(c, j);
      else if (r === "parked") await park(c, j);
      else await tag("d1", () => c.db.run("UPDATE lifecycle_jobs SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?", [j.id, c.owner]));
    } catch (e) {
      // A job-level error (D1 down, the job's own DO call) backs off through lease_until; claim already skips it until then.
      const attempts = j.attempts + 1;
      const cat = catOf(e);
      if (cat === "lease_lost") continue;
      if (e instanceof BudgetExhausted) { // out of subrequests: release the lease, no attempt counted
        await deps.getDb().run("UPDATE lifecycle_jobs SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?", [j.id, c.owner]).catch(() => {});
        break;
      }
      const dead = attempts >= MAX_ATTEMPTS;
      await c.db.run(
        "UPDATE lifecycle_jobs SET attempts = ?, last_error = ?, lease_owner = NULL, lease_until = ?, parked_at = ? WHERE id = ? AND lease_owner = ?",
        [attempts, cat, deps.now() + backoffMs(attempts), dead ? deps.now() : null, j.id, c.owner],
      ).catch(() => {});
      if (dead) console.log(`lifecycle_job_parked kind=${j.kind} phase=${j.phase} category=${cat}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Auth calls (client auth: HTTP Basic, design 3.1)

async function postAuth(env: Env, deps: Deps, path: string, body: unknown): Promise<Response | null> {
  try {
    return await deps.fetchFn(`${env.OIDC_ISSUER}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${env.OIDC_CLIENT_ID}:${env.OIDC_CLIENT_SECRET}`) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  } catch { return null; }
}

// ---------------------------------------------------------------------------------------------------------------
// Reconciliation (spec 9.2): the historical gone scan. The resurrection repair now lives in the restore gate.

/** One bounded batch: ask Auth which of the next 100 users no longer exist. */
export async function reconcile(env: Env, deps: Deps): Promise<void> {
  const mode = flagMode(env.LIFECYCLE_RECONCILE);
  if (mode === "0") return;
  const db = deps.getDb();
  const now = deps.now();
  const apply = (sub: string): Promise<number[]> => db.batch!(purgeStatements(sub, now, "reconcile", randomId("job_")));

  const cur = String((await db.first("SELECT v FROM lifecycle_state WHERE k = 'reconcile_cursor'"))?.v ?? "");
  const users = await db.all("SELECT id FROM users WHERE id > ? ORDER BY id LIMIT ?", [cur, RECONCILE_BATCH]);
  const subs = users.map((r) => String(r.id)).filter((s) => SUB_RE.test(s));
  let gone: string[] = [];
  if (subs.length > 0) {
    const res = await postAuth(env, deps, "/lifecycle/subject-status", { subs });
    if (!res) { console.log("reconcile_failed network"); return; } // cursor kept: the same batch is retried next hour
    if (!res.ok) { console.log(`reconcile_failed ${res.status}`); return; }
    const body = (await res.json().catch(() => null)) as { gone?: unknown } | null;
    // Only subs we asked about can be acted on: a garbled answer can never purge anything else.
    if (!body || !Array.isArray(body.gone)) { console.log("reconcile_failed shape"); return; }
    gone = body.gone.filter((s): s is string => typeof s === "string" && subs.includes(s));
  }
  console.log(`reconcile${mode === "dry" ? "_dry" : ""} checked=${subs.length} gone=${gone.length}`);
  if (mode === "1") for (const s of gone) await apply(s);
  // Bookkeeping only (also in dry mode, so a full cycle reports): wrap to the start after the last page.
  await db.run("INSERT INTO lifecycle_state (k, v) VALUES ('reconcile_cursor', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", [users.length < RECONCILE_BATCH ? "" : String(users[users.length - 1]!.id)]);
}

/** Hourly receiver health on its own (design 4.2): counts and categories only. Auth alerts on it. */
export async function reportHealth(env: Env, deps: Deps): Promise<void> {
  const db = deps.getDb();
  const now = deps.now();
  const open = await db.first("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM lifecycle_jobs WHERE done_at IS NULL AND parked_at IS NULL");
  const parked = Number((await db.first("SELECT COUNT(*) AS n FROM lifecycle_jobs WHERE done_at IS NULL AND parked_at IS NOT NULL"))?.n ?? 0);
  const cats: Record<string, number> = {};
  const rows = await db.all("SELECT category AS c, COUNT(*) AS n FROM lifecycle_job_items WHERE dead_at IS NOT NULL GROUP BY category UNION ALL SELECT last_error AS c, COUNT(*) AS n FROM lifecycle_jobs WHERE done_at IS NULL AND parked_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lifecycle_job_items i WHERE i.job_id = lifecycle_jobs.id AND i.dead_at IS NOT NULL) GROUP BY last_error");
  let dead = 0;
  for (const r of rows) {
    const k = ["do_call", "d1", "lease_lost", "auth_unavailable", "auth_rejected"].includes(String(r.c)) ? String(r.c) : "other";
    cats[k] = (cats[k] ?? 0) + Number(r.n);
  }
  dead = Number((await db.first("SELECT COUNT(*) AS n FROM lifecycle_job_items WHERE dead_at IS NOT NULL"))?.n ?? 0);
  const health = {
    open_jobs: Number(open?.n ?? 0),
    oldest_open_job_age_s: open?.oldest == null ? 0 : Math.max(0, Math.floor((now - Number(open.oldest)) / 1000)),
    parked_jobs: parked, dead_items: dead, categories: cats,
  };
  const res = await postAuth(env, deps, "/lifecycle/subject-status", { subs: [], health });
  if (!res || !res.ok) console.log(`health_failed ${res ? res.status : "network"}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Local-logout report to Auth (design 3.3)

/** Send up to 100 pending local logouts in one call. Rows stay (attempts+1) on any failure and age out at 8 days. */
export async function sendLogoutOutbox(env: Env, deps: Deps): Promise<void> {
  const db = deps.getDb();
  const now = deps.now();
  const rows = await db.all("SELECT session_id, revoked_at FROM rp_logout_outbox WHERE sent_at IS NULL AND revoked_at > ? ORDER BY revoked_at LIMIT ?", [now - OUTBOX_TTL_MS, OUTBOX_BATCH]);
  if (rows.length === 0) return;
  const ids = rows.map((r) => String(r.session_id));
  const at = Math.floor(Math.max(...rows.map((r) => Number(r.revoked_at))) / 1000);
  const marks = ids.map(() => "?").join(", ");
  const res = await postAuth(env, deps, "/lifecycle/session-revocations", { sessions: ids, revoked_at: at });
  if (res && res.status === 204) {
    await db.run(`UPDATE rp_logout_outbox SET sent_at = ${Math.trunc(now)} WHERE session_id IN (${marks})`, ids);
    return;
  }
  console.log(`rp_logout_report_failed ${res ? res.status : "network"}`);
  await db.run(`UPDATE rp_logout_outbox SET attempts = attempts + 1 WHERE session_id IN (${marks})`, ids);
}

// ---------------------------------------------------------------------------------------------------------------
// Restore gate (design 6)

interface GateState { phase: "S" | "P" | "U" | "E" | "done"; cursor: string; restored_to: number; drained_at?: number; armed_at?: number; checked: number; sessions_deleted: number; push_deleted: number; repurged_subs: number; denied_subs: number; failures: number }
const gateKey = (id: string): string => "restore_gate:" + id;
const gateCache = new WeakMap<object, { id: string; until: number }>();

/** Router check. Closed (false) while a gate id is set and its state row is not 'done'. Fails closed on a D1 error. */
export async function restoreGateOpen(env: Env, deps: Deps): Promise<boolean> {
  const id = env.LIFECYCLE_RESTORE_GATE;
  if (!id) return true;
  const now = deps.now();
  const hit = gateCache.get(env);
  if (hit && hit.id === id && hit.until > now) return true; // only a positive result is cached
  try {
    const row = await deps.getDb().first("SELECT v FROM lifecycle_state WHERE k = ?", [gateKey(id)]);
    const open = row !== undefined && (JSON.parse(String(row.v)) as { phase?: string }).phase === "done";
    if (open) gateCache.set(env, { id, until: now + GATE_CACHE_MS });
    return open;
  } catch { return false; }
}

const numMap = (v: unknown, asked: string[]): Record<string, number> | null => {
  if (v === undefined) return {};
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v)) { if (!asked.includes(k)) continue; if (typeof n !== "number" || !Number.isFinite(n)) return null; out[k] = n; }
  return out;
};

/** Ask Auth about subs (and session ids). Null = unavailable or a garbled answer: the caller stays closed. Only asked ids are trusted. */
async function gateAsk(env: Env, deps: Deps, subs: string[], sessions: string[]): Promise<{ gone: Set<string>; deletedAt: Record<string, number>; revokedBefore: Record<string, number>; revokedSessions: Set<string> } | null> {
  const res = await postAuth(env, deps, "/lifecycle/subject-status", { subs, ...(sessions.length ? { sessions } : {}), purpose: "restore" });
  if (!res || !res.ok) { console.log(`restore_gate_blocked ${res ? (res.status >= 500 || res.status === 429 ? "auth_unavailable" : "auth_rejected") : "auth_unavailable"}`); return null; }
  const b = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const deletedAt = b && numMap(b.deleted_at, subs), revokedBefore = b && numMap(b.revoked_before, subs);
  if (!b || !Array.isArray(b.gone) || !deletedAt || !revokedBefore || (b.revoked_sessions !== undefined && !Array.isArray(b.revoked_sessions))) { console.log("restore_gate_blocked shape"); return null; }
  return {
    gone: new Set(b.gone.filter((s): s is string => typeof s === "string" && subs.includes(s))),
    deletedAt, revokedBefore,
    revokedSessions: new Set(((b.revoked_sessions as unknown[] | undefined) ?? []).filter((s): s is string => typeof s === "string" && sessions.includes(s))),
  };
}

/**
 * One cron run of the gate: arm check, then up to GATE_PAGES pages of S (sessions), P (push), U (users), E (erased resurrection).
 * Each page's deletes and the new state row commit in ONE batch, so progress and effect cannot diverge.
 */
export async function restoreGateStep(env: Env, deps: Deps, hourly: boolean): Promise<void> {
  const id = env.LIFECYCLE_RESTORE_GATE;
  if (!id) return;
  const db = deps.getDb();
  const row = await db.first("SELECT v FROM lifecycle_state WHERE k = ?", [gateKey(id)]);
  if (!row) { if (hourly) console.log("restore_gate_unarmed"); return; } // an arming row written BEFORE the restore is gone: re-arm
  let st: GateState;
  try {
    st = JSON.parse(String(row.v)) as GateState;
    if (!["S", "P", "U", "E", "done"].includes(st.phase) || typeof st.restored_to !== "number" || typeof st.cursor !== "string") throw new Error("bad");
    for (const k of ["checked", "sessions_deleted", "push_deleted", "repurged_subs", "denied_subs", "failures"] as const) st[k] = Number(st[k] ?? 0);
  } catch { console.log("restore_gate_bad_state"); return; }
  const now = deps.now();
  const stateStmt = () => ({ sql: "UPDATE lifecycle_state SET v = ? WHERE k = ?", params: [JSON.stringify(st), gateKey(id)] });
  const R = st.restored_to;
  // Logout-report drain proof (design 2026-12-10 s2): only a drained_at inside [R, now + skew] proves the logout outbox was empty
  // before the restore. Anything else (absent, non-number, before R, in the future) = no proof: every restored session ends.
  const precise = typeof st.drained_at === "number" && Number.isFinite(st.drained_at) && st.drained_at >= R && st.drained_at <= now + GATE_SKEW_S * 1000;
  const kill = (r: { user: string; created: number; id?: string }, a: NonNullable<Awaited<ReturnType<typeof gateAsk>>>): boolean =>
    a.gone.has(r.user) || (a.revokedBefore[r.user] !== undefined && r.created <= (a.revokedBefore[r.user]! + GATE_SKEW_S) * 1000) || (r.id !== undefined && a.revokedSessions.has(r.id));
  /** Gone subs: deleted after the restore point = full re-purge (irreversible content path); otherwise denial only. */
  const goneStmts = (a: NonNullable<Awaited<ReturnType<typeof gateAsk>>>) => {
    const stmts: { sql: string; params: unknown[] }[] = [];
    for (const sub of a.gone) {
      const t = a.deletedAt[sub];
      if (t !== undefined && t * 1000 > R) { stmts.push(...purgeStatements(sub, now, "reconcile", randomId("job_"))); st.repurged_subs++; }
      else { stmts.push({ sql: "DELETE FROM sessions WHERE user_id = ?", params: [sub] }, { sql: "DELETE FROM push_subscriptions WHERE user_id = ?", params: [sub] }); st.denied_subs++; }
    }
    return stmts;
  };
  for (let page = 0; page < GATE_PAGES && st.phase !== "done"; page++) {
    if (st.phase === "S") {
      const rows = await db.all("SELECT id, user_id, created_at FROM sessions WHERE id > ? ORDER BY id LIMIT 100", [st.cursor]);
      if (rows.length === 0) { st.phase = "P"; st.cursor = ""; await db.run(stateStmt().sql, stateStmt().params); continue; }
      const subs = [...new Set(rows.map((r) => String(r.user_id)).filter((s) => SUB_RE.test(s)))];
      const ids = rows.map((r) => String(r.id));
      const a = await gateAsk(env, deps, subs, ids.filter((s) => HEX64.test(s)));
      if (!a) { st.failures++; await db.run(stateStmt().sql, stateStmt().params); return; }
      const dead = rows.filter((r) => !precise || kill({ user: String(r.user_id), created: Number(r.created_at), id: String(r.id) }, a)).map((r) => String(r.id));
      st.checked += rows.length; st.sessions_deleted += dead.length; st.cursor = ids[ids.length - 1]!;
      await db.batch!([...goneStmts(a), ...dead.map((d) => ({ sql: "DELETE FROM sessions WHERE id = ?", params: [d] })), stateStmt()]);
    } else if (st.phase === "P") {
      const rows = await db.all("SELECT endpoint, user_id, created_at FROM push_subscriptions WHERE endpoint > ? ORDER BY endpoint LIMIT 100", [st.cursor]);
      if (rows.length === 0) { st.phase = "U"; st.cursor = ""; await db.run(stateStmt().sql, stateStmt().params); continue; }
      const subs = [...new Set(rows.map((r) => String(r.user_id)).filter((s) => SUB_RE.test(s)))];
      const a = await gateAsk(env, deps, subs, []);
      if (!a) { st.failures++; await db.run(stateStmt().sql, stateStmt().params); return; }
      const dead = rows.filter((r) => kill({ user: String(r.user_id), created: Number(r.created_at) }, a)).map((r) => String(r.endpoint));
      st.push_deleted += dead.length; st.cursor = String(rows[rows.length - 1]!.endpoint);
      await db.batch!([...goneStmts(a), ...dead.map((d) => ({ sql: "DELETE FROM push_subscriptions WHERE endpoint = ?", params: [d] })), stateStmt()]);
    } else if (st.phase === "U") {
      // U: the restored `users` table itself. An account deleted after R can have a user row and memberships but no session
      // or push row, so S and P never name it, and E needs erased_subjects (rolled back). Ask Auth about every user by id.
      const rows = await db.all("SELECT id FROM users WHERE id > ? ORDER BY id LIMIT 100", [st.cursor]);
      if (rows.length === 0) { st.phase = "E"; st.cursor = ""; await db.run(stateStmt().sql, stateStmt().params); continue; }
      const subs = rows.map((r) => String(r.id)).filter((x) => SUB_RE.test(x));
      const a = subs.length ? await gateAsk(env, deps, subs, []) : { gone: new Set<string>(), deletedAt: {}, revokedBefore: {}, revokedSessions: new Set<string>() };
      if (!a) { st.failures++; await db.run(stateStmt().sql, stateStmt().params); return; }
      st.checked += rows.length; st.cursor = String(rows[rows.length - 1]!.id);
      await db.batch!([...goneStmts(a), stateStmt()]);
    } else {
      // E: an already-approved erasure that reappeared in the restored data is purged again (moved here from reconcile()).
      const back = await db.all(
        `SELECT sub FROM erased_subjects e WHERE sub > ? AND (EXISTS (SELECT 1 FROM users WHERE id = e.sub) OR EXISTS (SELECT 1 FROM sessions WHERE user_id = e.sub)
         OR EXISTS (SELECT 1 FROM chat_members WHERE user_id = e.sub))
         AND NOT EXISTS (SELECT 1 FROM lifecycle_jobs WHERE kind = 'purge' AND sub = e.sub AND done_at IS NULL) ORDER BY sub LIMIT 50`, [st.cursor]);
      st.repurged_subs += back.length; // a sub this gate already re-purged (S/P) has an open purge job and is skipped here
      if (back.length < 50) { st.phase = "done"; console.log(`restore_gate_done checked=${st.checked} sessions_deleted=${st.sessions_deleted} push_deleted=${st.push_deleted} repurged=${st.repurged_subs} denied=${st.denied_subs} mode=${precise ? "precise" : "all"}`); }
      else st.cursor = String(back[back.length - 1]!.sub);
      await db.batch!([...back.flatMap((r) => purgeStatements(String(r.sub), now, "reconcile", randomId("job_"))), stateStmt()]);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Cron

/**
 * Cron entry (every 5 min), split by what each part needs (design 4.2). Prune, the logout report and the restore gate run
 * ALWAYS; the job runner and the health ping need LIFECYCLE_RECEIVER; the historical gone scan needs LIFECYCLE_RECONCILE.
 */
export async function scheduledLifecycle(env: Env, deps: Deps, scheduledTime: number): Promise<void> {
  const db = deps.getDb();
  const now = deps.now();
  const hourly = Math.floor(scheduledTime / 300_000) % 12 === 0;
  const step = async (name: string, fn: () => Promise<unknown>) => { try { await fn(); } catch { console.log(`lifecycle_cron_failed ${name}`); } };
  await step("prune", () => db.batch!([
    { sql: "DELETE FROM lifecycle_inbox WHERE expires_at < ?", params: [now] },
    { sql: "DELETE FROM erased_subjects WHERE erased_at < ?", params: [now - ERASED_TTL_MS] },
    { sql: "DELETE FROM lifecycle_jobs WHERE done_at IS NOT NULL AND done_at < ?", params: [now - JOBS_DONE_TTL_MS] },
    { sql: "DELETE FROM lifecycle_job_items WHERE job_id NOT IN (SELECT id FROM lifecycle_jobs)", params: [] },
    { sql: "DELETE FROM rp_logout_outbox WHERE revoked_at < ?", params: [now - OUTBOX_TTL_MS] },
  ]));
  await step("outbox", () => sendLogoutOutbox(env, deps));
  if (env.LIFECYCLE_RESTORE_GATE) await step("gate", () => restoreGateStep(env, deps, hourly));
  if (receiverOn(env)) await step("jobs", () => runJobs(env, deps, env.LIFECYCLE_RESTORE_GATE ? GATE_JOB_BUDGET : CRON_BUDGET));
  if (receiverOn(env) && hourly) await step("health", () => reportHealth(env, deps));
  if (hourly) await step("reconcile", () => reconcile(env, deps));
}
