import { eligibleClient, approvedEndpoints } from "./lifecycle-policy";
import { LIFECYCLE_TYP, EVT, LIFECYCLE_TOKEN_TTL, parseSubjectStatusRequest, type SubjectStatusRequest, type SubjectStatusResponse } from "@meowerse/auth-shared";
import type { Deps } from "./db";
import type { DbClient, Env } from "./types";
import type { Guard } from "./codeguard";
import { journalStmt } from "./journal";
import { parseSigningKeys, getActiveKey } from "./keys";
import { signJwt } from "./jwt";
import { issuerOf } from "./oidc";
import { randomId } from "./security";
import { checkRateLimit } from "./ratelimit";

/**
 * Account-lifecycle events, sender side (WP3 spec §4-§6, §9.1): a transactional outbox of back-channel logout and
 * account-purged events, signed fresh at every attempt, delivered with leases, backoff, a hard deadline and alerts.
 * Everything here is behind LIFECYCLE_EVENTS (off by default) except the read-only subject-status endpoint.
 */

export const DEADLINE_SECONDS = 7 * 86400;
const LEASE_SECONDS = 120;
const FETCH_TIMEOUT_MS = 10_000;
const BACKOFF_BASE = 60;
const BACKOFF_CAP = 21_600;
const DELIVER_CONCURRENCY = 5;
const MAX_ALERTS_PER_RUN = 3;
const DAY = 86400;

export function lifecycleEnabled(env: Env): boolean {
  return env.LIFECYCLE_EVENTS === "1" || env.LIFECYCLE_EVENTS === "true";
}

type Stmt = { sql: string; args: unknown[] };

/**
 * Account-wide revocation checkpoint (design §2.1): monotone `revoked_before` = the event `toe`. Written ALWAYS, in the same
 * batch as every account-wide revocation (never behind LIFECYCLE_EVENTS: it is the restore witness). The WHERE is required
 * before ON CONFLICT (SQLite parse rule); `guard` conditions batches that do not abort as a whole (changePassword).
 */
export function checkpointStmt(accountId: string, toe: number, guard?: Guard): Stmt {
  return {
    sql: `INSERT INTO account_revocations (account_id, revoked_before) SELECT ?, ? WHERE ${guard ? guard.sql : "1"}
          ON CONFLICT(account_id) DO UPDATE SET revoked_before = MAX(revoked_before, excluded.revoked_before)`,
    args: [accountId, toe, ...(guard?.args ?? [])],
  };
}

/**
 * One outbox row per verified, live, approved recipient that subscribed to this event class. Pure builder, used INSIDE
 * the revoking/deleting batch so the row commits if and only if the revocation did (I1). `guard` conditions the insert
 * for batches that do not abort as a whole (changePassword). `col` is a fixed literal, never user input.
 */
export function enqueueStmt(kind: "logout" | "purge", sub: string, toe: number, guard?: Guard): Stmt {
  const col = kind === "logout" ? "logout_uri" : "events_uri";
  return {
    sql: `INSERT INTO lifecycle_outbox (event_id, recipient, kind, sub, toe, next_attempt_at, deadline_at, created_at)
          SELECT 'evt_' || lower(hex(randomblob(16))), r.client_id, ?, ?, ?, ?, ? + ${DEADLINE_SECONDS}, ?
          FROM lifecycle_recipients r JOIN oauth_clients c ON c.client_id = r.client_id
          WHERE r.status = 'verified' AND r.${col} IS NOT NULL
            AND ${eligibleClient} AND ${approvedEndpoints}${guard ? ` AND ${guard.sql}` : ""}`,
    args: [kind, sub, toe, toe, toe, toe, ...(guard?.args ?? [])],
  };
}

interface OutboxRow {
  event_id: string;
  recipient: string;
  kind: "logout" | "purge" | "verify";
  sub: string;
  toe: number;
  attempts: number;
  deadline_at: number;
}
interface Recipient {
  client_id: string;
  logout_uri: string | null;
  events_uri: string | null;
  status: string;
  verify_state: string | null;
}

export interface DrainResult {
  claimed: number;
  delivered: number;
  failed: number;
  dead: number;
}

/** Replaying an account deletion fills missing recipient obligations, once per recipient. */
export function replayPurgeStmt(sub: string, at: number): Stmt {
  return enqueueStmt("purge", sub, at, {
    sql: "NOT EXISTS (SELECT 1 FROM lifecycle_outbox o WHERE o.recipient = r.client_id AND o.kind = 'purge' AND o.sub = ?)",
    args: [sub],
  });
}

const nowOf = (deps: Deps): number => (deps.clock ? deps.clock() : Math.floor(Date.now() / 1000));

/** URI allow-list (SSRF guard): https only, and the host must be listed in LIFECYCLE_RECIPIENT_HOSTS. */
export function uriAllowed(env: Env, uri: string | null): uri is string {
  if (!uri) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  const hosts = (env.LIFECYCLE_RECIPIENT_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return u.protocol === "https:" && hosts.includes(u.host.toLowerCase());
}

/** Exponential backoff with jitter, capped, and never past the deadline (one attempt AT the deadline, then dead). */
export function nextAttemptAt(now: number, attempts: number, deadline: number, rand: number): number {
  const d = Math.min(BACKOFF_BASE * 2 ** attempts, BACKOFF_CAP);
  return Math.min(now + Math.floor(d / 2 + rand * (d / 2)), deadline);
}

async function buildToken(row: OutboxRow, rcp: Recipient, env: Env, signing: { kid: string; key: CryptoKey }, now: number): Promise<string> {
  const iss = issuerOf(env);
  const base = { iss, aud: rcp.client_id, iat: now, exp: now + LIFECYCLE_TOKEN_TTL, jti: row.event_id, toe: row.toe };
  if (row.kind === "logout") {
    // BCL 1.0: sub + events, no nonce, no sid (account-wide), no token_use.
    return signJwt({ kid: signing.kid, typ: LIFECYCLE_TYP.LOGOUT }, { ...base, sub: row.sub, events: { [EVT.BCL]: {} } }, signing.key);
  }
  if (row.kind === "purge") {
    return signJwt({ kid: signing.kid, typ: LIFECYCLE_TYP.SET }, { ...base, sub_id: { format: "iss_sub", iss, sub: row.sub }, events: { [EVT.PURGED]: {} } }, signing.key);
  }
  return signJwt(
    { kid: signing.kid, typ: LIFECYCLE_TYP.SET },
    { ...base, sub_id: { format: "opaque", id: rcp.client_id }, events: { [EVT.VERIFY]: { state: rcp.verify_state } } },
    signing.key,
  );
}

type Outcome = { ok: true; status: number } | { ok: false; status: number; error: string };

async function deliverOne(row: OutboxRow, env: Env, deps: Deps, signing: () => Promise<{ kid: string; key: CryptoKey }>, now: number, db: DbClient): Promise<Outcome> {
  const r = (await db.execute({
    sql: `SELECT r.client_id, r.logout_uri, r.events_uri, r.status, r.verify_state, ${approvedEndpoints} AS approved
          FROM lifecycle_recipients r JOIN oauth_clients c ON c.client_id = r.client_id
          WHERE r.client_id = ? AND ${eligibleClient}`,
    args: [row.recipient],
  })).rows[0];
  const fail = (error: string, status = 0): Outcome => ({ ok: false, status, error });
  if (!r) return fail("no_recipient");
  if (Number(r.approved) !== 1) return fail("uri_denied");
  const rcp: Recipient = {
    client_id: String(r.client_id), logout_uri: String(r.logout_uri), events_uri: String(r.events_uri),
    status: String(r.status), verify_state: r.verify_state == null ? null : String(r.verify_state),
  };
  if (rcp.status === "disabled") return fail("disabled");
  if (rcp.status === "pending" && row.kind !== "verify") return fail("not_verified");
  const uri = row.kind === "logout" ? rcp.logout_uri : rcp.events_uri;
  if (!uriAllowed(env, uri)) return fail("uri_denied");
  let jwt: string;
  try {
    jwt = await buildToken(row, rcp, env, await signing(), now);
  } catch {
    return fail("build_failed"); // poison row: backs off and dies at its deadline without blocking the others
  }
  const send = deps.fetch ?? fetch;
  let res: Response;
  try {
    res = await send(uri, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      ...(row.kind === "logout"
        ? { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `logout_token=${jwt}` }
        : { headers: { "Content-Type": "application/secevent+jwt", Accept: "application/json" }, body: jwt }),
    });
  } catch (e) {
    return fail((e as { name?: string } | null)?.name === "TimeoutError" ? "timeout" : "network");
  }
  if (res.status >= 200 && res.status <= 299) {
    if (row.kind === "verify") {
      // The receiver proves it owns the endpoint by echoing the state; a catch-all 2xx does not verify.
      const echoed = await res.json().then((b: unknown) => (b as { state?: unknown } | null)?.state, () => undefined);
      if (!rcp.verify_state || echoed !== rcp.verify_state) return fail("bad_state", res.status);
    }
    return { ok: true, status: res.status };
  }
  let error = `http_${res.status}`;
  if (res.status === 400) {
    const err = await res.json().then((b: unknown) => (b as { err?: unknown } | null)?.err, () => undefined);
    if (typeof err === "string" && /^[a-z_]{1,32}$/.test(err)) error = err;
  }
  return fail(error, res.status);
}

/**
 * Claim due rows with a lease (one atomic UPDATE ... RETURNING; SQLite serialises writers), deliver them and complete each.
 * `opts.sub` narrows to one account (the request fast path). Never throws: a failure is logged and the rows stay pending.
 */
export async function drainOutbox(deps: Deps, env: Env, opts: { sub?: string; limit?: number } = {}): Promise<DrainResult> {
  const result: DrainResult = { claimed: 0, delivered: 0, failed: 0, dead: 0 };
  if (!lifecycleEnabled(env)) return result;
  try {
    const db = deps.getDb();
    const now = nowOf(deps);
    const owner = randomId(16);
    const claimed = (
      await db.execute({
        sql: `UPDATE lifecycle_outbox SET lease_owner = ?1, lease_until = ?2 + ${LEASE_SECONDS}
              WHERE event_id IN (
                SELECT event_id FROM lifecycle_outbox
                WHERE state = 'pending' AND next_attempt_at <= ?2 AND (lease_until IS NULL OR lease_until < ?2)
                  AND (?3 IS NULL OR sub = ?3)
                ORDER BY next_attempt_at LIMIT ?4)
                AND state = 'pending' AND (lease_until IS NULL OR lease_until < ?2)
              RETURNING event_id, recipient, kind, sub, toe, attempts, deadline_at`,
        args: [owner, now, opts.sub ?? null, opts.limit ?? 10],
      })
    ).rows.map((r) => ({ event_id: String(r.event_id), recipient: String(r.recipient), kind: String(r.kind) as OutboxRow["kind"], sub: String(r.sub), toe: Number(r.toe), attempts: Number(r.attempts), deadline_at: Number(r.deadline_at) }));
    result.claimed = claimed.length;
    if (claimed.length === 0) return result;

    let signingMemo: Promise<{ kid: string; key: CryptoKey }> | undefined;
    const signing = () => (signingMemo ??= getActiveKey(parseSigningKeys(env.AUTH_SIGNING_KEYS ?? "[]")));
    const rand = deps.random ?? Math.random;

    const complete = async (row: OutboxRow, out: Outcome): Promise<void> => {
      // Every completion is guarded by the lease: a lost lease changes 0 rows and whoever holds the row now finishes it.
      // No auth-side action follows an external effect except this UPDATE (spec §5.4/7); if it throws the row is
      // re-delivered after the lease with the SAME jti and the receiver dedupes (I7).
      try {
        if (out.ok) {
          const stmts: Stmt[] = [
            { sql: "UPDATE lifecycle_outbox SET state = 'delivered', delivered_at = ?, lease_owner = NULL, lease_until = NULL, last_status = ?, last_error = NULL WHERE event_id = ? AND lease_owner = ?", args: [now, out.status, row.event_id, owner] },
          ];
          if (row.kind === "verify") {
            stmts.push({ sql: "UPDATE lifecycle_recipients SET status = 'verified', verified_at = ?, verify_state = NULL WHERE client_id = ? AND status = 'pending'", args: [now, row.recipient] });
          }
          await db.batch(stmts, "write");
          result.delivered++;
          return;
        }
        const dead = now >= row.deadline_at;
        await db.execute({
          sql: `UPDATE lifecycle_outbox SET attempts = attempts + 1, last_status = ?, last_error = ?, lease_owner = NULL, lease_until = NULL,
                  state = CASE WHEN ? >= deadline_at THEN 'dead' ELSE 'pending' END, next_attempt_at = ?
                WHERE event_id = ? AND lease_owner = ?`,
          args: [out.status, out.error, now, nextAttemptAt(now, row.attempts, row.deadline_at, rand()), row.event_id, owner],
        });
        result.failed++;
        if (dead) result.dead++;
      } catch {
        console.error("lifecycle_complete_failed");
      }
    };

    for (let i = 0; i < claimed.length; i += DELIVER_CONCURRENCY) {
      await Promise.all(
        claimed.slice(i, i + DELIVER_CONCURRENCY).map(async (row) => {
          let out: Outcome;
          try {
            out = await deliverOne(row, env, deps, signing, now, db);
          } catch {
            out = { ok: false, status: 0, error: "build_failed" };
          }
          await complete(row, out);
        }),
      );
    }
  } catch {
    console.error("lifecycle_drain_failed");
  }
  return result;
}

/** Pending recipients with an events endpoint get ONE verification SET (at most 3 per run). */
export async function verifyRecipients(deps: Deps, env: Env): Promise<void> {
  if (!lifecycleEnabled(env)) return;
  try {
    const now = nowOf(deps);
    await deps.getDb().execute({
      sql: `INSERT INTO lifecycle_outbox (event_id, recipient, kind, sub, toe, next_attempt_at, deadline_at, created_at)
            SELECT 'evt_' || lower(hex(randomblob(16))), r.client_id, 'verify', '', ?1, ?1, ?1 + ${DEADLINE_SECONDS}, ?1
            FROM lifecycle_recipients r JOIN oauth_clients c ON c.client_id = r.client_id
            WHERE r.status = 'pending' AND ${eligibleClient} AND ${approvedEndpoints}
              AND NOT EXISTS (SELECT 1 FROM lifecycle_outbox o WHERE o.recipient = r.client_id AND o.kind = 'verify' AND o.state = 'pending')
            LIMIT 3`,
      args: [now],
    });
  } catch {
    console.error("lifecycle_verify_failed");
  }
}

/**
 * Ops alert: Telegram DM when the bot token + OPS_ALERT_CHAT_ID are configured, otherwise (or when the send fails) a
 * structured log line. Returns true when the alert was delivered or deliberately log-only (the caller then marks the
 * rows alerted); false means "retry on the next run". The text carries counts, kinds and ids only, never a `sub` (I8).
 */
export async function sendAlert(deps: Deps, env: Env, text: string, logLine: string): Promise<boolean> {
  console.error(logLine);
  if (!env.TELEGRAM_BOT_TOKEN || !env.OPS_ALERT_CHAT_ID) return true;
  try {
    const res = await (deps.fetch ?? fetch)(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.OPS_ALERT_CHAT_ID, text }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 24 h undelivered alert + daily escalation of dead rows. At most 3 alerts per run; never throws. */
export async function checkAlerts(deps: Deps, env: Env): Promise<void> {
  if (!lifecycleEnabled(env)) return;
  try {
    const db = deps.getDb();
    const now = nowOf(deps);
    let budget = MAX_ALERTS_PER_RUN;
    const stale = await db.execute({
      sql: `SELECT recipient, kind, COUNT(*) AS n, MIN(created_at) AS oldest, MAX(last_error) AS last_error FROM lifecycle_outbox
            WHERE state = 'pending' AND created_at <= ? AND alerted_at IS NULL GROUP BY recipient, kind`,
      args: [now - DAY],
    });
    for (const g of stale.rows) {
      if (budget-- <= 0) return;
      const h = Math.floor((now - Number(g.oldest)) / 3600);
      const text = `⚠ lifecycle: ${g.n} ${g.kind} event(s) to ${g.recipient} undelivered for ${h}h (last: ${g.last_error ?? "none"})`;
      if (await sendAlert(deps, env, text, `lifecycle_alert undelivered ${g.kind} ${g.recipient} n=${g.n} age_h=${h}`)) {
        await db.execute({
          sql: "UPDATE lifecycle_outbox SET alerted_at = ? WHERE state = 'pending' AND created_at <= ? AND alerted_at IS NULL AND recipient = ? AND kind = ?",
          args: [now, now - DAY, g.recipient, g.kind],
        });
      }
    }
    const dead = await db.execute({
      sql: `SELECT recipient, kind, COUNT(*) AS n, MIN(created_at) AS oldest FROM lifecycle_outbox
            WHERE state = 'dead' AND (escalated_at IS NULL OR escalated_at <= ?) GROUP BY recipient, kind`,
      args: [now - DAY],
    });
    for (const g of dead.rows) {
      if (budget-- <= 0) return;
      const h = Math.floor((now - Number(g.oldest)) / 3600);
      const text = `🚨 lifecycle ESCALATION: ${g.n} ${g.kind} event(s) to ${g.recipient} failed for 7 days. Runbook: docs/runbooks/lifecycle-events.md`;
      if (await sendAlert(deps, env, text, `lifecycle_alert escalation ${g.kind} ${g.recipient} n=${g.n} age_h=${h}`)) {
        await db.execute({
          sql: "UPDATE lifecycle_outbox SET escalated_at = ? WHERE state = 'dead' AND (escalated_at IS NULL OR escalated_at <= ?) AND recipient = ? AND kind = ?",
          args: [now, now - DAY, g.recipient, g.kind],
        });
      }
    }
  } catch {
    console.error("lifecycle_alerts_failed");
  }
}

/** The 5-minute cron: drain, verify new recipients, alert. Each step is isolated and never throws. */
export async function scheduledLifecycle(deps: Deps, env: Env): Promise<void> {
  if (!lifecycleEnabled(env)) return;
  const t0 = Date.now();
  const r = await drainOutbox(deps, env, { limit: 10 });
  await verifyRecipients(deps, env);
  await checkAlerts(deps, env);
  console.log(`lifecycle_drain claimed=${r.claimed} delivered=${r.delivered} failed=${r.failed} dead=${r.dead} ms=${Date.now() - t0}`);
}

// --- reconciliation endpoint (spec §9.1) ---------------------------------------------------------------------------

export type SubjectStatusBody = SubjectStatusRequest;

/** Strict body check (contract: packages/auth-shared/src/lifecycle-status.ts): anything else is a 400. Returns null when invalid. */
export const parseSubjectStatusBody = parseSubjectStatusRequest;

/**
 * Client gate for the two lifecycle read/report endpoints (design §3.1): the caller already passed authenticateClient +
 * confidential; this adds approved, system-owned, live, and a `lifecycle_recipients` row in ANY status. Disabling event
 * delivery (the documented rollback) must not disable restore protection.
 */
export async function isLifecycleClient(db: DbClient, clientId: string): Promise<boolean> {
  return (
    (
      await db.execute({
        sql: `SELECT 1 FROM lifecycle_recipients r JOIN oauth_clients c ON c.client_id = r.client_id
              WHERE r.client_id = ? AND ${eligibleClient} AND ${approvedEndpoints}`,
        args: [clientId],
      })
    ).rows.length > 0
  );
}

const inList = (n: number) => Array(n).fill("?").join(",");

/** Everything a receiver may ask in one call. Read-only; throws on a DB error (the handler answers 503, never a partial 200). */
export async function subjectStatus(db: DbClient, clientId: string, body: SubjectStatusBody): Promise<SubjectStatusResponse> {
  const gone = await goneSubjects(db, body.subs);
  const deleted_at: Record<string, number> = {};
  if (gone.length) {
    for (const r of (await db.execute({ sql: `SELECT account_id, deleted_at FROM account_tombstones WHERE account_id IN (${inList(gone.length)})`, args: gone })).rows) deleted_at[String(r.account_id)] = Number(r.deleted_at);
  }
  const revoked_before: Record<string, number> = {};
  if (body.subs.length) {
    for (const r of (await db.execute({ sql: `SELECT account_id, revoked_before FROM account_revocations WHERE account_id IN (${inList(body.subs.length)})`, args: body.subs })).rows) revoked_before[String(r.account_id)] = Number(r.revoked_before);
  }
  const sessions = body.sessions ?? [];
  const revoked_sessions = sessions.length
    ? (await db.execute({ sql: `SELECT session_id FROM rp_session_revocations WHERE client_id = ? AND session_id IN (${inList(sessions.length)})`, args: [clientId, ...sessions] })).rows.map((r) => String(r.session_id))
    : [];
  return { gone, deleted_at, revoked_before, revoked_sessions };
}

/** Idempotent: a repeated report of the same session keeps the first `revoked_at`. One journal record per <=100 ids, same batch. */
export async function recordSessionRevocations(db: DbClient, clientId: string, sessions: string[], revokedAt: number, now: number = revokedAt): Promise<void> {
  const stmts: Stmt[] = sessions.map((id) => ({ sql: "INSERT OR IGNORE INTO rp_session_revocations (client_id, session_id, revoked_at) VALUES (?, ?, ?)", args: [clientId, id, revokedAt] }));
  for (let i = 0; i < sessions.length; i += 100) stmts.push(journalStmt("rp_session_revoked", { c: clientId, s: sessions.slice(i, i + 100) }, now));
  await db.batch(stmts, "write");
}

/** The subset of `subs` that no longer exists as an account. */
export async function goneSubjects(db: DbClient, subs: string[]): Promise<string[]> {
  if (subs.length === 0) return [];
  const present = new Set(
    (await db.execute({ sql: `SELECT id FROM accounts WHERE id IN (${subs.map(() => "?").join(",")})`, args: subs })).rows.map((r) => String(r.id)),
  );
  return subs.filter((s) => !present.has(s));
}

/**
 * Receiver health: one alert per recipient per day for open jobs older than 24 h, and a separate one per day when jobs are
 * parked or items dead (design §3.2). Counts and categories only (I8).
 */
export async function reportReceiverHealth(deps: Deps, env: Env, clientId: string, h: NonNullable<SubjectStatusBody["health"]>): Promise<void> {
  if (h.oldest_open_job_age_s > DAY) {
    const hours = Math.floor(h.oldest_open_job_age_s / 3600);
    await dailyAlert(deps, env, `lcalert:health:${clientId}`, `⚠ lifecycle: ${clientId} reports ${h.open_jobs} open cleanup job(s), oldest ${hours}h`, `lifecycle_alert receiver_health ${clientId} n=${h.open_jobs} age_h=${hours}`);
  }
  const parked = (h.parked_jobs ?? 0) + (h.dead_items ?? 0);
  if (parked > 0) {
    const cats = Object.entries(h.categories ?? {}).filter(([, n]) => n).map(([k, n]) => `${k}=${n}`).join(" ");
    await dailyAlert(deps, env, `lcalert:parked:${clientId}`, `🚨 lifecycle: ${clientId} reports ${h.parked_jobs ?? 0} parked job(s), ${h.dead_items ?? 0} dead item(s)${cats ? ` (${cats})` : ""}. Requeue per docs/runbooks/lifecycle-events.md`, `lifecycle_alert receiver_parked ${clientId} parked=${h.parked_jobs ?? 0} dead=${h.dead_items ?? 0} ${cats}`);
  }
}

export async function dailyAlert(deps: Deps, env: Env, bucket: string, text: string, logLine: string): Promise<void> {
  const rl = await checkRateLimit(deps.getDb(), bucket, { limit: 1, windowSec: DAY, now: nowOf(deps) });
  if (!rl.allowed) return;
  // A failed send must not burn the day's slot (the limiter allowed exactly one, so the row is ours to release).
  if (!(await sendAlert(deps, env, text, logLine))) await deps.getDb().execute({ sql: "DELETE FROM rate_limits WHERE bucket = ?", args: [bucket] });
}

// --- audit minimisation (daily cron, spec §6.3) --------------------------------------------------------------------

export const AUDIT_MINIMISE_AFTER = 30 * DAY;

/** Strip IP and UA hash from the audit rows of accounts deleted > 30 days ago (100 accounts per run). Never throws. */
export async function minimiseDeletedAudit(db: DbClient, now: number): Promise<number> {
  try {
    const due = await db.execute({
      sql: "SELECT account_id FROM account_tombstones WHERE minimised_at IS NULL AND deleted_at < ? LIMIT 100",
      args: [now - AUDIT_MINIMISE_AFTER],
    });
    for (const r of due.rows) {
      await db.batch(
        [
          { sql: "UPDATE audit_log SET ip_trunc = NULL, ua_hash = NULL WHERE account_id = ?", args: [r.account_id] },
          { sql: "UPDATE account_tombstones SET minimised_at = ? WHERE account_id = ?", args: [now, r.account_id] },
        ],
        "write",
      );
    }
    return due.rows.length;
  } catch {
    return 0; // table absent (flag never on) or a transient error: the next daily run retries
  }
}
