import { SUB_RE } from "@meowerse/auth-shared";

/**
 * Test double of AUTH's side of the lifecycle contract (design 3.1 - 3.3), used until the Auth PR is integrated.
 * It enforces what the Meowsenger client must respect: HTTP Basic, strict bodies (unknown key = 400, <= 100 ids,
 * 64-hex session ids, strict Health, revoked_at window) and answers exactly the shapes of 3.2 / 3.3.
 * Contract ambiguities are listed in the PR body, not resolved here.
 */
const DAY_S = 86_400;
const HEX64 = /^[0-9a-f]{64}$/;
const CATS = new Set(["do_call", "d1", "lease_lost", "auth_unavailable", "auth_rejected", "other"]);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

export interface Health { open_jobs: number; oldest_open_job_age_s: number; parked_jobs?: number; dead_items?: number; categories?: Record<string, number> }

export class AuthMock {
  gone = new Set<string>();
  deletedAt = new Map<string, number>();           // epoch s, the tombstone
  revokedBefore = new Map<string, number>();       // epoch s, account-wide checkpoint
  sessionRevocations = new Map<string, number>();  // session id -> revoked_at (epoch s), this client only
  recipient: "verified" | "pending" | "disabled" | "none" = "verified";
  mode: "ok" | "down" = "ok";
  calls = { status: 0, restore: 0, sessions: 0, bad: 0 };
  healthSeen: Health[] = [];
  statusBodies: unknown[] = [];
  constructor(private clientId: string, private secret: string, private nowS: () => number) {}

  /** Account-wide revocation (password change, sign out everywhere). */
  revokeAll(sub: string, toeS: number): void { this.revokedBefore.set(sub, Math.max(this.revokedBefore.get(sub) ?? 0, toeS)); }
  /** Deletion: tombstone + checkpoint (both unconditional, design 2.1). */
  deleteAccount(sub: string, atS: number): void { this.gone.add(sub); this.deletedAt.set(sub, atS); this.revokeAll(sub, atS); }

  private json(status: number, body?: unknown): Response { return new Response(body === undefined ? null : JSON.stringify(body), { status }); }

  handle(path: string, init?: RequestInit): Response {
    if (this.mode === "down") return this.json(503, { error: "temporarily_unavailable" });
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    if (auth !== "Basic " + btoa(`${this.clientId}:${this.secret}`) || this.recipient === "none") { this.calls.bad++; return this.json(401, { error: "invalid_client" }); }
    let b: Record<string, unknown>;
    try { b = JSON.parse(String(init?.body)); } catch { this.calls.bad++; return this.json(400, { error: "invalid_request" }); }
    if (typeof b !== "object" || b === null || Array.isArray(b)) { this.calls.bad++; return this.json(400, { error: "invalid_request" }); }
    const bad = () => { this.calls.bad++; return this.json(400, { error: "invalid_request" }); };
    if (path === "/lifecycle/subject-status") return this.status(b, bad);
    if (path === "/lifecycle/session-revocations") return this.sessions(b, bad);
    return this.json(404);
  }

  private status(b: Record<string, unknown>, bad: () => Response): Response {
    const allowed = new Set(["subs", "sessions", "purpose", "health"]);
    if (Object.keys(b).some((k) => !allowed.has(k))) return bad();
    const subs = b.subs, sessions = b.sessions ?? [];
    if (!Array.isArray(subs) || subs.length > 100 || !subs.every((s) => typeof s === "string" && SUB_RE.test(s))) return bad();
    if (!Array.isArray(sessions) || sessions.length > 100 || !sessions.every((s) => typeof s === "string" && HEX64.test(s))) return bad();
    if (b.purpose !== undefined && b.purpose !== "restore") return bad();
    if (b.health !== undefined) {
      const h = b.health as Record<string, unknown>;
      const keys = new Set(["open_jobs", "oldest_open_job_age_s", "parked_jobs", "dead_items", "categories"]);
      if (typeof h !== "object" || h === null || Object.keys(h).some((k) => !keys.has(k)) || !isInt(h.open_jobs) || !isInt(h.oldest_open_job_age_s)) return bad();
      if ((h.parked_jobs !== undefined && !isInt(h.parked_jobs)) || (h.dead_items !== undefined && !isInt(h.dead_items))) return bad();
      if (h.categories !== undefined) {
        const c = h.categories as Record<string, unknown>;
        if (typeof c !== "object" || c === null || Object.entries(c).some(([k, v]) => !CATS.has(k) || !isInt(v))) return bad();
      }
      this.healthSeen.push(h as unknown as Health);
    }
    b.purpose === "restore" ? this.calls.restore++ : this.calls.status++;
    this.statusBodies.push(b);
    const asked = subs as string[];
    const gone = asked.filter((s) => this.gone.has(s));
    return this.json(200, {
      gone,
      deleted_at: Object.fromEntries(gone.filter((s) => this.deletedAt.has(s)).map((s) => [s, this.deletedAt.get(s)!])),
      revoked_before: Object.fromEntries(asked.filter((s) => this.revokedBefore.has(s)).map((s) => [s, this.revokedBefore.get(s)!])),
      revoked_sessions: (sessions as string[]).filter((s) => this.sessionRevocations.has(s)),
    });
  }

  private sessions(b: Record<string, unknown>, bad: () => Response): Response {
    if (Object.keys(b).some((k) => k !== "sessions" && k !== "revoked_at")) return bad();
    const s = b.sessions, at = b.revoked_at;
    if (!Array.isArray(s) || s.length < 1 || s.length > 100 || !s.every((x) => typeof x === "string" && HEX64.test(x))) return bad();
    const now = this.nowS();
    if (typeof at !== "number" || !Number.isInteger(at) || at < now - 8 * DAY_S || at > now + 60) return bad();
    this.calls.sessions++;
    for (const id of s as string[]) if (!this.sessionRevocations.has(id)) this.sessionRevocations.set(id, at);
    return this.json(204);
  }
}
