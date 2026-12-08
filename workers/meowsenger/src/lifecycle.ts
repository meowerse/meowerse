import { verifyLogoutToken, verifySecurityEvent, createJwksSource, LifecycleTokenError, type JwksSource } from "@meowerse/auth";
import { SUB_RE } from "@meowerse/auth-shared";
import type { Conversation } from "./conversation";
import type { UserInbox } from "./inbox";
import type { Deps } from "./deps";
import { leave } from "./members";
import type { DbClient, Env } from "./types";

/**
 * Account-lifecycle CONSUMER (WP3 spec 8, 9): the receiving half of the Auth outbox.
 * - POST /oidc/backchannel-logout and /oidc/security-events (signed, replay-safe, idempotent),
 * - the job runner that closes sockets and erases a purged account in bounded, resumable steps,
 * - hourly reconciliation against Auth (the safety net for missed events and restored backups).
 * Every path is behind `LIFECYCLE_RECEIVER` (default off): with the flag off nothing here touches the
 * lifecycle tables, so a deploy before the one-shot DDL is harmless. Logs carry counts only (spec I8):
 * never a sub, username, IP or token.
 */
const DAY = 86_400_000;
const INBOX_TTL_MS = 8 * DAY;
const ERASED_TTL_MS = 90 * DAY;
const JOBS_DONE_TTL_MS = 30 * DAY;
const LEASE_MS = 120_000;
const SKEW_S = 60;
const MAX_BODY = 8192;
const STUCK_ATTEMPTS = 20;
/** DO calls one request / one cron run may spend (free-plan subrequest limits, spec E9). */
const INLINE_BUDGET = 15;
const CRON_BUDGET = 20;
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
// Job runner (spec 8.4)

interface Job { id: string; kind: string; sub: string | null; chat_id: string | null; toe: number | null; phase: string; cursor: string | null; attempts: number; created_at: number }
interface Ctx { env: Env; db: DbClient; deps: Deps; budget: { left: number }; owner: string }
const spend = (c: Ctx): boolean => c.budget.left > 0 && (c.budget.left--, true);

async function claim(c: Ctx, limit: number, onlyId?: string): Promise<Job[]> {
  const now = c.deps.now();
  const orphanOn = flagMode(c.env.LIFECYCLE_ORPHAN_CLEANUP) === "0" ? 0 : 1;
  const rows = await c.db.all(
    `UPDATE lifecycle_jobs SET lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id IN (SELECT id FROM lifecycle_jobs WHERE done_at IS NULL AND (lease_until IS NULL OR lease_until < ?) AND (kind <> 'orphan' OR ? = 1)${onlyId ? " AND id = ?" : ""} ORDER BY created_at LIMIT ?)
     RETURNING id, kind, sub, chat_id, toe, phase, cursor, attempts, created_at`,
    [c.owner, now + LEASE_MS, now, now, orphanOn, ...(onlyId ? [onlyId] : []), limit],
  );
  return rows.map((r) => ({ id: String(r.id), kind: String(r.kind), sub: r.sub == null ? null : String(r.sub), chat_id: r.chat_id == null ? null : String(r.chat_id), toe: r.toe == null ? null : Number(r.toe), phase: String(r.phase), cursor: r.cursor == null ? null : String(r.cursor), attempts: Number(r.attempts), created_at: Number(r.created_at) }));
}

/** Persist progress; 0 rows = the lease was lost, so stop (another run owns the job now). */
async function save(c: Ctx, j: Job, phase: string, cursor: string | null): Promise<void> {
  j.phase = phase; j.cursor = cursor;
  const n = await c.db.run("UPDATE lifecycle_jobs SET phase = ?, cursor = ?, updated_at = ? WHERE id = ? AND lease_owner = ?", [phase, cursor, c.deps.now(), j.id, c.owner]);
  if (n === 0) throw new Error("lease_lost");
}

/** Visit this user's chats in id order from the cursor, one DO call each. Resolves false when the budget ran out. */
async function eachChat(c: Ctx, j: Job, call: (chatId: string) => Promise<unknown>): Promise<boolean> {
  for (;;) {
    const rows = await c.db.all("SELECT chat_id FROM chat_members WHERE user_id = ? AND chat_id > ? ORDER BY chat_id LIMIT ?", [j.sub, j.cursor ?? "", Math.max(1, c.budget.left)]);
    if (rows.length === 0) return true;
    for (const r of rows) {
      if (!spend(c)) return false;
      const id = String(r.chat_id);
      await call(id);
      await save(c, j, j.phase, id);
    }
  }
}

async function stepRevoke(c: Ctx, j: Job): Promise<boolean> {
  const sub = j.sub!;
  if (j.phase === "A") {
    if (!spend(c)) return false;
    await inbox(c.env, sub).closeSessions(sub);
    await save(c, j, "B", "");
  }
  return eachChat(c, j, (chatId) => conv(c.env, chatId).revalidateUser(sub));
}

async function stepPurge(c: Ctx, j: Job): Promise<boolean> {
  const sub = j.sub!;
  if (j.phase === "A2") {
    if (j.cursor === null) {
      if (!spend(c)) return false;
      await inbox(c.env, sub).purgeUser(sub);
      await save(c, j, "A2", "");
    }
    if (!(await eachChat(c, j, (chatId) => conv(c.env, chatId).revalidateUser(sub)))) return false;
    await save(c, j, "B", null);
  }
  for (;;) {
    if (j.phase === "B") {
      // The DO is called BEFORE D1: if D1 fails the membership is still there and the step is retried.
      for (;;) {
        const row = await c.db.first("SELECT chat_id FROM chat_members WHERE user_id = ? ORDER BY chat_id LIMIT 1", [sub]);
        if (!row) break;
        if (!spend(c)) return false;
        const chatId = String(row.chat_id);
        const others = Number((await c.db.first("SELECT COUNT(*) AS n FROM chat_members WHERE chat_id = ? AND user_id <> ?", [chatId, sub]))?.n ?? 0);
        if (others === 0) {
          await conv(c.env, chatId).eraseUser(sub, { wipe: true });
          await c.db.batch!([
            { sql: "DELETE FROM chat_members WHERE chat_id = ?", params: [chatId] },
            { sql: "DELETE FROM join_requests WHERE chat_id = ?", params: [chatId] },
            { sql: "DELETE FROM chats WHERE id = ?", params: [chatId] },
          ]);
        } else {
          await conv(c.env, chatId).eraseUser(sub, { wipe: false });
          await leave(c.db, chatId, sub);
        }
      }
      await save(c, j, "D", null);
    }
    // D: final sweep of what D1 still holds (the chat summary columns, a late session or user row).
    await c.db.batch!([
      { sql: "UPDATE chats SET created_by = 'deleted' WHERE created_by = ?", params: [sub] },
      { sql: "UPDATE chats SET last_sender_id = NULL WHERE last_sender_id = ?", params: [sub] },
      { sql: "DELETE FROM sessions WHERE user_id = ?", params: [sub] },
      { sql: "DELETE FROM push_subscriptions WHERE user_id = ?", params: [sub] },
      { sql: "DELETE FROM join_requests WHERE user_id = ?", params: [sub] },
      { sql: "DELETE FROM users WHERE id = ?", params: [sub] },
    ]);
    // Only possible in the pre-A window (another user re-added the sub): go round again.
    if (await c.db.first("SELECT 1 AS ok FROM chat_members WHERE user_id = ?", [sub])) { await save(c, j, "B", null); continue; }
    return true;
  }
}

/** Destructive orphan cleanup (own flag, default OFF): tombstone a purged sub's messages in rooms it left earlier. */
async function stepOrphan(c: Ctx, j: Job): Promise<boolean> {
  const dry = flagMode(c.env.LIFECYCLE_ORPHAN_CLEANUP) !== "1";
  let rooms = 0, rows = 0;
  try {
    for (;;) {
      const chats = await c.db.all("SELECT id FROM chats WHERE id > ? ORDER BY id LIMIT ?", [j.cursor ?? "", Math.max(1, c.budget.left)]);
      if (chats.length === 0) return true;
      for (const r of chats) {
        if (!spend(c)) return false;
        const id = String(r.id);
        const res = await conv(c.env, id).eraseUser(j.sub!, { wipe: false, dryRun: dry });
        rooms++; rows += res.messages + res.reactions + res.dedupe;
        await save(c, j, "C", id);
      }
    }
  } finally {
    console.log(`orphan_${dry ? "dry" : "run"} chats=${rooms} rows=${rows}`);
  }
}

/** Restore repair (spec 9.3): re-apply every erasure to one chat whose DO was restored from a backup. */
async function stepReapply(c: Ctx, j: Job): Promise<boolean> {
  for (;;) {
    const subs = await c.db.all("SELECT sub FROM erased_subjects WHERE sub > ? ORDER BY sub LIMIT 50", [j.cursor ?? ""]);
    if (subs.length === 0) return true;
    if (!spend(c)) return false;
    await conv(c.env, j.chat_id!).eraseUser(subs.map((r) => String(r.sub)), { wipe: false });
    await save(c, j, "A", String(subs[subs.length - 1]!.sub));
  }
}

async function finish(c: Ctx, j: Job): Promise<void> {
  await c.db.run("UPDATE lifecycle_jobs SET done_at = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_owner = ?", [c.deps.now(), c.deps.now(), j.id, c.owner]);
  if (j.kind === "purge") {
    console.log(`lifecycle_purge_done ms=${c.deps.now() - j.created_at}`);
    if (flagMode(c.env.LIFECYCLE_ORPHAN_CLEANUP) !== "0") {
      const now = c.deps.now();
      await c.db.run("INSERT OR IGNORE INTO lifecycle_jobs (id, kind, sub, phase, cursor, created_at, updated_at) VALUES (?, 'orphan', ?, 'C', '', ?, ?)", [randomId("job_"), j.sub, now, now]);
    }
  }
}

/** Claim up to 3 jobs (or exactly `onlyId`) and advance each within the DO-call budget. Never throws for one bad job. */
export async function runJobs(env: Env, deps: Deps, budget: number, onlyId?: string): Promise<void> {
  const c: Ctx = { env, db: deps.getDb(), deps, budget: { left: budget }, owner: randomId("own_") };
  for (const j of await claim(c, 3, onlyId)) {
    try {
      const done = j.kind === "revoke" ? await stepRevoke(c, j) : j.kind === "purge" ? await stepPurge(c, j) : j.kind === "orphan" ? await stepOrphan(c, j) : await stepReapply(c, j);
      if (done) await finish(c, j);
      else await c.db.run("UPDATE lifecycle_jobs SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?", [j.id, c.owner]);
    } catch (e) {
      const attempts = j.attempts + 1;
      await c.db.run("UPDATE lifecycle_jobs SET attempts = ?, last_error = ?, lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?", [attempts, String((e as Error)?.name ?? "error").slice(0, 80), j.id, c.owner]).catch(() => {});
      if (attempts >= STUCK_ATTEMPTS) console.log(`lifecycle_job_stuck kind=${j.kind} phase=${j.phase} age_h=${Math.floor((deps.now() - j.created_at) / 3_600_000)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reconciliation (spec 9.2, 9.3)

/** One bounded batch: re-purge resurrected rows, then ask Auth which of the next 100 users no longer exist. */
export async function reconcile(env: Env, deps: Deps): Promise<void> {
  const mode = flagMode(env.LIFECYCLE_RECONCILE);
  if (mode === "0") return;
  const db = deps.getDb();
  const now = deps.now();
  const apply = (sub: string): Promise<number[]> => db.batch!(purgeStatements(sub, now, "reconcile", randomId("job_")));

  // Restore repair: an erased sub that has reappeared (users/sessions/memberships) is purged again.
  const back = await db.all(
    `SELECT sub FROM erased_subjects e WHERE EXISTS (SELECT 1 FROM users WHERE id = e.sub) OR EXISTS (SELECT 1 FROM sessions WHERE user_id = e.sub)
     OR EXISTS (SELECT 1 FROM chat_members WHERE user_id = e.sub) LIMIT 50`,
  );
  if (mode === "1") for (const r of back) await apply(String(r.sub));

  const cur = String((await db.first("SELECT v FROM lifecycle_state WHERE k = 'reconcile_cursor'"))?.v ?? "");
  const users = await db.all("SELECT id FROM users WHERE id > ? ORDER BY id LIMIT ?", [cur, RECONCILE_BATCH]);
  const subs = users.map((r) => String(r.id)).filter((s) => SUB_RE.test(s));
  let gone: string[] = [];
  if (subs.length > 0) {
    const open = await db.first("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM lifecycle_jobs WHERE done_at IS NULL");
    const health = { open_jobs: Number(open?.n ?? 0), oldest_open_job_age_s: open?.oldest == null ? 0 : Math.max(0, Math.floor((now - Number(open.oldest)) / 1000)) };
    let res: Response;
    try {
      res = await deps.fetchFn(`${env.OIDC_ISSUER}/lifecycle/subject-status`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${env.OIDC_CLIENT_ID}:${env.OIDC_CLIENT_SECRET}`) },
        body: JSON.stringify({ subs, health }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      console.log("reconcile_failed network"); // cursor kept: the same batch is retried next hour
      return;
    }
    if (!res.ok) { console.log(`reconcile_failed ${res.status}`); return; }
    const body = (await res.json().catch(() => null)) as { gone?: unknown } | null;
    // Only subs we asked about can be acted on: a garbled answer can never purge anything else.
    if (!body || !Array.isArray(body.gone)) { console.log("reconcile_failed shape"); return; }
    gone = body.gone.filter((s): s is string => typeof s === "string" && subs.includes(s));
  }
  console.log(`reconcile${mode === "dry" ? "_dry" : ""} checked=${subs.length} gone=${gone.length} resurrected=${back.length}`);
  if (mode === "1") for (const s of gone) await apply(s);
  // Bookkeeping only (also in dry mode, so a full cycle reports): wrap to the start after the last page.
  await db.run("INSERT INTO lifecycle_state (k, v) VALUES ('reconcile_cursor', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", [users.length < RECONCILE_BATCH ? "" : String(users[users.length - 1]!.id)]);
}

/** Cron entry (every 5 min): prune, advance jobs, and reconcile hourly. No-op while the receiver flag is off. */
export async function scheduledLifecycle(env: Env, deps: Deps, scheduledTime: number): Promise<void> {
  if (!receiverOn(env)) return;
  const db = deps.getDb();
  const now = deps.now();
  const step = async (name: string, fn: () => Promise<unknown>) => { try { await fn(); } catch { console.log(`lifecycle_cron_failed ${name}`); } };
  await step("prune", () => db.batch!([
    { sql: "DELETE FROM lifecycle_inbox WHERE expires_at < ?", params: [now] },
    { sql: "DELETE FROM erased_subjects WHERE erased_at < ?", params: [now - ERASED_TTL_MS] },
    { sql: "DELETE FROM lifecycle_jobs WHERE done_at IS NOT NULL AND done_at < ?", params: [now - JOBS_DONE_TTL_MS] },
  ]));
  await step("jobs", () => runJobs(env, deps, CRON_BUDGET));
  if (Math.floor(scheduledTime / 300_000) % 12 === 0) await step("reconcile", () => reconcile(env, deps));
}
