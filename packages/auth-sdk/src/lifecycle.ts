import { b64urlDecode, LIFECYCLE_TYP, EVT, LIFECYCLE_MAX_LIFETIME, LIFECYCLE_SKEW, EVENT_ID_RE, SUB_RE } from "@meowerse/auth-shared";

/**
 * Receiver-side validators for the account-lifecycle tokens (WP3 spec §3): the OIDC Back-Channel Logout token and
 * the RFC 8417 security event token (purge / endpoint verification). Each validator accepts exactly ONE token class
 * (spec I3): the `typ` header is checked case-sensitively and no other class carries the same `typ`.
 * The first failure throws {@link LifecycleTokenError}; the code maps to the HTTP answer the receiver endpoint owes.
 */
export type LifecycleErrorCode = "invalid_request" | "invalid_key" | "invalid_issuer" | "invalid_audience";

export class LifecycleTokenError extends Error {
  constructor(readonly code: LifecycleErrorCode, msg: string) {
    super(msg);
  }
}

/** Where a validator gets the OP's public keys. `null` = unknown kid (the sender retries, spec §3.3). */
export interface JwksSource {
  get(kid: string): Promise<JsonWebKey | null>;
}

export interface LifecycleVerifyOpts {
  issuer: string;
  clientId: string;
  jwks: JwksSource;
  /** Unix seconds; defaults to the wall clock. */
  now?: number;
}

export type SecurityEvent =
  | { kind: "purge"; sub: string; jti: string; toe: number }
  | { kind: "verify"; state: string; jti: string }
  | { kind: "unknown"; jti: string };

const enc = new TextEncoder();
const dec = new TextDecoder();
const SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN_HEADER = ["crit", "jku", "jwk", "x5u", "x5c", "b64"];
const FORBIDDEN_CLAIMS = ["nonce", "token_use", "azp", "at_hash", "sid"];
const STATE_RE = /^[A-Za-z0-9_-]{22,64}$/;

const bad = (msg: string) => new LifecycleTokenError("invalid_request", msg);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

function decodeJson(seg: string, what: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(dec.decode(b64urlDecode(seg)));
  } catch {
    throw bad(`${what} is not JSON`);
  }
  if (!isObj(v)) throw bad(`${what} is not an object`);
  return v;
}

/** Steps 1-9 of spec §3, shared by both classes. Returns the verified payload. */
async function verifyLifecycleJws(token: string, expectedTyp: string, o: LifecycleVerifyOpts): Promise<Record<string, unknown>> {
  if (typeof token !== "string" || token.length > 4096) throw bad("token shape");
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => SEGMENT_RE.test(p))) throw bad("token shape");
  const [h, p, s] = parts as [string, string, string];
  const header = decodeJson(h, "header");
  if (header.alg !== "ES256") throw bad("alg");
  if (header.typ !== expectedTyp) throw bad("typ");
  if (typeof header.kid !== "string" || header.kid === "") throw bad("kid");
  if (FORBIDDEN_HEADER.some((k) => k in header)) throw bad("forbidden header");

  const jwk = await o.jwks.get(header.kid);
  if (!jwk) throw new LifecycleTokenError("invalid_key", "unknown kid");
  let sig: Uint8Array;
  try {
    sig = b64urlDecode(s);
  } catch {
    throw new LifecycleTokenError("invalid_key", "signature");
  }
  if (sig.length !== 64) throw new LifecycleTokenError("invalid_key", "signature length");
  let ok = false;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig as BufferSource, enc.encode(`${h}.${p}`));
  } catch {
    ok = false;
  }
  if (!ok) throw new LifecycleTokenError("invalid_key", "signature");

  const payload = decodeJson(p, "payload");
  if (payload.iss !== o.issuer) throw new LifecycleTokenError("invalid_issuer", "iss");
  if (typeof payload.aud !== "string" || payload.aud !== o.clientId) throw new LifecycleTokenError("invalid_audience", "aud");

  const now = o.now ?? Math.floor(Date.now() / 1000);
  const { iat, exp, nbf } = payload;
  if (!isInt(iat) || iat > now + LIFECYCLE_SKEW) throw bad("iat");
  if (!isInt(exp) || now > exp + LIFECYCLE_SKEW) throw bad("exp");
  if (exp <= iat || exp - iat > LIFECYCLE_MAX_LIFETIME) throw bad("lifetime");
  if (nbf !== undefined && (!isInt(nbf) || nbf > now + LIFECYCLE_SKEW)) throw bad("nbf");

  if (typeof payload.jti !== "string" || !EVENT_ID_RE.test(payload.jti)) throw bad("jti");
  if (!isInt(payload.toe) || payload.toe > iat + LIFECYCLE_SKEW) throw bad("toe");
  const events = payload.events;
  if (!isObj(events) || Object.keys(events).length !== 1 || !isObj(Object.values(events)[0])) throw bad("events");
  if (FORBIDDEN_CLAIMS.some((k) => k in payload)) throw bad("forbidden claim");
  return payload;
}

/** OIDC Back-Channel Logout 1.0 logout token (account-wide: no `sid`). */
export async function verifyLogoutToken(token: string, o: LifecycleVerifyOpts): Promise<{ sub: string; jti: string; toe: number; iat: number }> {
  const payload = await verifyLifecycleJws(token, LIFECYCLE_TYP.LOGOUT, o);
  const events = payload.events as Record<string, unknown>;
  const ev = events[EVT.BCL];
  if (!isObj(ev) || Object.keys(ev).length !== 0) throw bad("event");
  if (typeof payload.sub !== "string" || !SUB_RE.test(payload.sub)) throw bad("sub");
  if ("sub_id" in payload) throw bad("sub_id");
  return { sub: payload.sub, jti: payload.jti as string, toe: payload.toe as number, iat: payload.iat as number };
}

/** RFC 8417 security event token: account-purged, endpoint verification, or an ignorable unknown single event. */
export async function verifySecurityEvent(token: string, o: LifecycleVerifyOpts): Promise<SecurityEvent> {
  const payload = await verifyLifecycleJws(token, LIFECYCLE_TYP.SET, o);
  if ("sub" in payload) throw bad("sub");
  const jti = payload.jti as string;
  const events = payload.events as Record<string, Record<string, unknown>>;
  const [type, ev] = Object.entries(events)[0] as [string, Record<string, unknown>];
  const subId = payload.sub_id;
  if (type === EVT.PURGED) {
    if (!isObj(subId) || subId.format !== "iss_sub" || subId.iss !== o.issuer || typeof subId.sub !== "string" || !SUB_RE.test(subId.sub)) throw bad("sub_id");
    if (Object.keys(ev).length !== 0) throw bad("event");
    return { kind: "purge", sub: subId.sub, jti, toe: payload.toe as number };
  }
  if (type === EVT.VERIFY) {
    if (!isObj(subId) || subId.format !== "opaque" || subId.id !== o.clientId) throw bad("sub_id");
    if (typeof ev.state !== "string" || !STATE_RE.test(ev.state)) throw bad("state");
    return { kind: "verify", state: ev.state, jti };
  }
  return { kind: "unknown", jti };
}

const JWKS_TTL_MS = 600_000;
const JWKS_COOLDOWN_MS = 60_000;

/**
 * Per-isolate JWKS cache for the lifecycle validators (spec §3.3): 600 s TTL; an unknown kid triggers at most one
 * refetch per 60 s (an attacker can force one fetch a minute, no more); a failed fetch keeps the old keys.
 */
export function createJwksSource(issuer: string, doFetch: typeof fetch = fetch, nowMs: () => number = Date.now): JwksSource {
  let cache: { keys: JsonWebKey[]; fetchedAt: number } | null = null;
  let lastAttempt = -Infinity;
  let inflight: Promise<void> | null = null;
  const url = `${issuer.replace(/\/$/, "")}/jwks`;

  function refetch(): Promise<void> {
    lastAttempt = nowMs();
    inflight ??= (async () => {
      try {
        const res = await doFetch(url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) return;
        const body = (await res.json()) as { keys?: unknown };
        if (!body || !Array.isArray(body.keys)) return;
        const keys = body.keys.filter((k): k is JsonWebKey => isObj(k) && typeof k.kid === "string" && typeof k.kty === "string");
        if (keys.length > 0) cache = { keys, fetchedAt: nowMs() };
      } catch {
        /* keep the previous cache */
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }
  const find = (kid: string) => cache?.keys.find((k) => (k as { kid?: string }).kid === kid) ?? null;

  return {
    async get(kid) {
      const fresh = cache !== null && nowMs() - cache.fetchedAt < JWKS_TTL_MS;
      if (fresh) {
        const hit = find(kid);
        if (hit) return hit;
      }
      if (nowMs() - lastAttempt >= JWKS_COOLDOWN_MS) await refetch(); // stale or unknown kid: at most one fetch per cooldown
      return find(kid);
    },
  };
}
