import { SUB_RE } from "./lifecycle";

/**
 * Auth <-> lifecycle-recipient read/report contract (design 2026-12-09-lifecycle-completion §3). ONE source of truth for
 * the Auth worker (request validation) and the Meowsenger worker (request building, response typing). Pure: no I/O.
 *
 * Both endpoints authenticate with HTTP Basic as a confidential, explicitly approved, system-owned, live OAuth client that has a
 * `lifecycle_recipients` row in ANY status (pending | verified | disabled), so disabling event delivery never disables
 * restore protection. Errors: 400 invalid_request, 401 invalid_client, 429 (Retry-After), 503 temporarily_unavailable.
 * Never a false 200. Timestamps are epoch SECONDS.
 */
export const SUBJECT_STATUS_PATH = "/lifecycle/subject-status";
export const SESSION_REVOCATIONS_PATH = "/lifecycle/session-revocations";
/** Max `subs` and max `sessions` per call. */
export const LIFECYCLE_STATUS_MAX = 100;
/** An RP session id: Meowsenger stores sha256(cookie) as 64 lowercase hex. */
export const RP_SESSION_ID_RE = /^[0-9a-f]{64}$/;
/**
 * Seconds a checkpoint / RP-session revocation is kept (> the 7-day Meowsenger session TTL). Also the oldest
 * `revoked_at` a report may carry.
 */
export const REVOCATION_RETENTION_S = 8 * 86400;
/**
 * A receiver treats a session as revoked by checkpoint `rb` when `session.created_at <= (rb + REVOKE_SKEW_S) * 1000` (ms).
 * Sessions minted within 60 s after `toe` are killed too: a deliberate skew allowance (design §12.4).
 */
export const REVOKE_SKEW_S = 60;
/** A reported `revoked_at` may be at most this far in the future (clock skew). */
export const REVOKE_FUTURE_SLACK_S = 60;
/** Rate limits per hour per client: bucket `lcstatus:` (default), `lcgate:` (purpose "restore"), `lcsessrev:`. */
export const STATUS_RATE_LIMIT = { default: 30, restore: 120, sessionRevocations: 600 } as const;

export type ReceiverCategory = "do_call" | "d1" | "lease_lost" | "auth_unavailable" | "auth_rejected" | "other";
export const RECEIVER_CATEGORIES: readonly ReceiverCategory[] = ["do_call", "d1", "lease_lost", "auth_unavailable", "auth_rejected", "other"];

/** Receiver health. Counts and categories ONLY (never a sub, never error text). */
export interface ReceiverHealth {
  open_jobs: number;
  oldest_open_job_age_s: number;
  parked_jobs?: number;
  dead_items?: number;
  categories?: Partial<Record<ReceiverCategory, number>>;
}

export interface SubjectStatusRequest {
  subs: string[];
  /** RP session ids (64-hex) to look up in this client's reported revocations. */
  sessions?: string[];
  /** "restore": the restore gate. Uses its own rate-limit bucket. */
  purpose?: "restore";
  health?: ReceiverHealth;
}

export interface SubjectStatusResponse {
  /** Asked subs that no longer exist as accounts. */
  gone: string[];
  /** Gone subs that have a tombstone: epoch s of the deletion. A gone sub without one is pre-WP3 or older than 400 d. */
  deleted_at: Record<string, number>;
  /** Asked subs that have an account-wide revocation checkpoint: epoch s (the event `toe`). */
  revoked_before: Record<string, number>;
  /** The subset of asked `sessions` this client reported revoked. */
  revoked_sessions: string[];
}

export interface SessionRevocationsRequest {
  sessions: string[];
  /** Epoch s, within [now - REVOCATION_RETENTION_S, now + REVOKE_FUTURE_SLACK_S]. */
  revoked_at: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonNegInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/** Strict: unknown keys anywhere are invalid. Returns null when invalid. */
export function parseReceiverHealth(h: unknown): ReceiverHealth | null {
  if (!isObj(h)) return null;
  const allowed = new Set(["open_jobs", "oldest_open_job_age_s", "parked_jobs", "dead_items", "categories"]);
  if (Object.keys(h).some((k) => !allowed.has(k))) return null;
  if (!nonNegInt(h.open_jobs) || !nonNegInt(h.oldest_open_job_age_s)) return null;
  if (h.parked_jobs !== undefined && !nonNegInt(h.parked_jobs)) return null;
  if (h.dead_items !== undefined && !nonNegInt(h.dead_items)) return null;
  let categories: ReceiverHealth["categories"];
  if (h.categories !== undefined) {
    if (!isObj(h.categories)) return null;
    for (const [k, v] of Object.entries(h.categories)) if (!(RECEIVER_CATEGORIES as readonly string[]).includes(k) || !nonNegInt(v)) return null;
    categories = h.categories as ReceiverHealth["categories"];
  }
  const out: ReceiverHealth = { open_jobs: h.open_jobs, oldest_open_job_age_s: h.oldest_open_job_age_s };
  if (h.parked_jobs !== undefined) out.parked_jobs = h.parked_jobs as number;
  if (h.dead_items !== undefined) out.dead_items = h.dead_items as number;
  if (categories) out.categories = categories;
  return out;
}

function sessionList(v: unknown, min: number): string[] | null {
  return Array.isArray(v) && v.length >= min && v.length <= LIFECYCLE_STATUS_MAX && v.every((s) => typeof s === "string" && RP_SESSION_ID_RE.test(s)) ? (v as string[]) : null;
}

export function parseSubjectStatusRequest(v: unknown): SubjectStatusRequest | null {
  if (!isObj(v)) return null;
  if (Object.keys(v).some((k) => k !== "subs" && k !== "sessions" && k !== "purpose" && k !== "health")) return null;
  if (!Array.isArray(v.subs) || v.subs.length > LIFECYCLE_STATUS_MAX || !v.subs.every((s) => typeof s === "string" && SUB_RE.test(s))) return null;
  const out: SubjectStatusRequest = { subs: v.subs as string[] };
  if (v.sessions !== undefined) {
    const s = sessionList(v.sessions, 0);
    if (!s) return null;
    out.sessions = s;
  }
  if (v.purpose !== undefined) {
    if (v.purpose !== "restore") return null;
    out.purpose = "restore";
  }
  if (v.health !== undefined) {
    const h = parseReceiverHealth(v.health);
    if (!h) return null;
    out.health = h;
  }
  return out;
}

/** `now` (epoch s) bounds `revoked_at`. */
export function parseSessionRevocationsRequest(v: unknown, now: number): SessionRevocationsRequest | null {
  if (!isObj(v)) return null;
  if (Object.keys(v).some((k) => k !== "sessions" && k !== "revoked_at")) return null;
  const sessions = sessionList(v.sessions, 1);
  if (!sessions || !Number.isInteger(v.revoked_at)) return null;
  const at = v.revoked_at as number;
  if (at < now - REVOCATION_RETENTION_S || at > now + REVOKE_FUTURE_SLACK_S) return null;
  return { sessions, revoked_at: at };
}

/** Receiver-side decision (pure): is a session created at `createdAtMs` killed by this checkpoint? */
export function killedByCheckpoint(createdAtMs: number, revokedBeforeS: number | undefined): boolean {
  return revokedBeforeS !== undefined && createdAtMs <= (revokedBeforeS + REVOKE_SKEW_S) * 1000;
}
