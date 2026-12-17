import type { Env } from "./types";
export const DEFAULT_ORIGINS = "https://meowsenger.alxnko.dev,https://meowsenger.alxnko.eu.org";
function devCors(env: Env): boolean {
  return env.ALLOW_LOCALHOST_CORS === "1" || env.ALLOW_LOCALHOST_CORS === "true";
}
// Fail closed: a non-https entry (e.g. a dashboard-set http://localhost) is ignored unless the dev flag is on.
function allowlist(env: Env): string[] {
  return ((env.CORS_ORIGINS ?? "").trim() || DEFAULT_ORIGINS).split(",").map((o) => o.trim()).filter((o) => o && (o.startsWith("https://") || devCors(env)));
}
export function isOriginAllowed(origin: string | null, env: Env): boolean {
  if (!origin) return false;
  if (allowlist(env).includes(origin)) return true;
  // Blanket localhost/.local allowance is a DEV convenience: off unless ALLOW_LOCALHOST_CORS is
  // set (e.g. in .dev.vars). Prod relies on the explicit allowlist only.
  if (!devCors(env)) return false;
  try {
    const u = new URL(origin);
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname.endsWith(".localhost") || u.hostname.endsWith(".local")) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * CSRF/CSWSH guard for state-changing requests and WebSocket upgrades. A browser always
 * sends `Origin` on those, so: present + (same origin as this request OR allowlisted) -> ok;
 * present + anything else (including the literal "null") -> reject; ABSENT -> reject too.
 * Every state-changing route here is cookie-authenticated and there is no documented non-browser
 * client (no HMAC/internal routes), so a missing Origin is never legitimate; browsers always send it.
 */
export function originPermitted(origin: string | null, selfOrigin: string, env: Env): boolean {
  if (origin === null) return false;
  return origin === selfOrigin || isOriginAllowed(origin, env);
}

/** `Retry-After` (seconds) header for a 429, merged over `extra`. */
export function retryAfter(seconds: number, extra: Record<string, string> = {}): Record<string, string> {
  return { ...extra, "Retry-After": String(Math.max(1, Math.ceil(seconds))) };
}

/**
 * CORS headers for the UI (a different subdomain than this API host). The origin
 * is echoed back ONLY when it is on the allowlist; credentials are allowed, so a
 * "*" origin is never emitted (echoing the exact allowlisted origin is the secure
 * pattern for credentialed CORS). `Vary: Origin` keeps caches correct per-origin.
 *
 * Allow-Headers omits `Authorization` (unlike workers/api): meowsenger auths via
 * the `__Host-mw_session` cookie (sent automatically with credentials), never a
 * Bearer header — no client ever sends Authorization here.
 */
export function corsHeaders(origin: string | null, env: Env): Record<string, string> {
  const h: Record<string, string> = {
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
  if (origin && isOriginAllowed(origin, env)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}
/** Cache-Control for every private/authenticated response (safe-by-default). */
export const NO_STORE = "no-store";

/** Safe error tag: code or class name only, never raw message/stack/args (which may carry secrets or PII). */
export function errorTag(e: unknown): string {
  const x = e as { code?: unknown; name?: unknown } | null;
  const code = typeof x?.code === "string" || typeof x?.code === "number" ? String(x.code) : "";
  if (/^[A-Za-z0-9_.:-]{1,64}$/.test(code)) return code;
  const name = typeof x?.name === "string" ? x.name : "";
  return /^[A-Za-z0-9_$]{1,64}$/.test(name) ? name : "unknown";
}

/**
 * JSON response. Safe by default: `Cache-Control: private, no-store` unless the
 * caller's `extra` supplies its own Cache-Control (matched case-insensitively, since
 * header names are), so a route that forgets the header can never become edge- or
 * browser-cacheable while carrying private data.
 */
export function json(body: unknown, status: number, cors: Record<string, string>, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
    ...cors,
    ...extra,
  };
  const hasCacheControl = Object.keys(headers).some((k) => k.toLowerCase() === "cache-control");
  if (!hasCacheControl) headers["Cache-Control"] = "private, no-store";
  return new Response(JSON.stringify(body), { status, headers });
}

// Unambiguous alphabet for human-shareable codes: no 0/O/1/I/l to avoid misreads.
const CODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

/**
 * A URL-safe random id of `len` chars (default 12) drawn from an unambiguous
 * alphabet, using `crypto.getRandomValues` (CSPRNG). Used for invite codes — a
 * 12-char code over a 31-char alphabet is ~59 bits, ample against guessing.
 */
export function randomId(len = 12): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[(bytes[i] ?? 0) % CODE_ALPHABET.length];
  return out;
}

/** Parse a Cookie header into a name→value map (never throws). */
export function readCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
