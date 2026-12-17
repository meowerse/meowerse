import type { Env, DbClient } from "./types";
import { type Deps, ensureSchema, prodDeps } from "./db";
import { CF_BEACON_CSP, corsHeaders, isOriginAllowed, isDevEnv, securityHeaders, hostCookie, clearHostCookie, parseCookies, validateCsrf, randomId } from "./security";
import { sha256Hex, hmacSha256Hex } from "./crypto";
import { parseSigningKeys, getActiveKey, buildJwks } from "./keys";
import { verifyJwt } from "./jwt";
import { discoveryDoc } from "./oidc";
import { getClient, authenticateClient } from "./clients";
import {
  parseAuthorizeQuery,
  validateAuthorizeParams,
  signRequest,
  verifyRequest,
  type AuthorizeRequest,
} from "./authorize";
import { signup, loginVerify, deriveVerified, DEFAULT_DUMMY_PHC, getAccountInfo, getAccountDetail, changePassword, deleteAccount, revokeAllForAccount, ownsActiveClients, accountExists, verifyAccountPassword, DELETE_CONFIRM_TTL, issueDeleteConfirmation, deleteConfirmationUsable } from "./accounts";
import { issueSession, mintSessionIds, lookupSession, rotateSession, revokeSession, whoami, rollIdle } from "./session";
import { consentDecision, getConsent, grantConsent, listGrants, revokeGrant } from "./consent";
import { createAuthCode, exchangeCode, mintTokens, accessTokenInsert, revokeAccessToken, introspect } from "./token";
import { refreshTokenInsert, rotateRefresh, revokeFamilyWithRetry, withRetry, REVOKE_BACKGROUND_BACKOFF_MS } from "./refresh";
import { codeSessionLive, codeUnconsumed, refreshUnused, consumeCodeStmt, consumeRefreshStmt, accountPresent, allOf, type Guard, type Stmt } from "./codeguard";
import {
  verifyLoginWidget,
  verifyInternalConfirm,
  findAccountByTelegram,
  signInOrSignUpTelegram,
  confirmTicketWithTelegram,
  createTicket,
  findPendingTicketByNonce,
  findTicketByNonce,
  getTicket,
  claimTicket,
  unclaimTicket,
  unlinkTelegram,
  TICKET_TTL,
  coarseUserAgent,
  saveTicketContext,
  getTicketContext,
  verifyInternalAction,
  generateTgCode,
  tgCodeHash,
  normaliseTgCode,
  issueTicketCode,
  spendCodeAttempt,
  burnTicket,
  clearTicketIdentity,
  CODE_MAX_ATTEMPTS,
} from "./telegram";
import { constantTimeEqual, b64urlDecode, assertAccessToken, assertIdToken } from "@meowerse/auth-shared";
import {
  createClient,
  listClients,
  deleteClient,
  rotateSecret,
  updateClient,
  createManagementTokenRecord,
  listManagementTokens,
  revokeManagementToken,
  revokeAllManagementTokens,
  authenticateManagementToken,
  MANAGEMENT_SCOPES,
  MANAGEMENT_TOKEN_TTL_DAYS,
  upsertClientByName,
  brandOwnerIds,
} from "./dashboard";
import { userinfoClaims } from "./userinfo";
import { handleAvatar } from "./avatar";
import { checkRateLimit } from "./ratelimit";
import { turnstileGate } from "./turnstile";
import { recordAudit, truncIp, uaHash } from "./audit";
import { scheduledHousekeeping } from "./housekeeping";
import { flushJournal, scheduledJournal, purgeJournal, journalStmtCount } from "./journal";
import { parseSessionRevocationsRequest, STATUS_RATE_LIMIT } from "@meowerse/auth-shared";
import { lifecycleEnabled, drainOutbox, scheduledLifecycle, parseSubjectStatusBody, isLifecycleClient, subjectStatus, recordSessionRevocations, reportReceiverHealth } from "./lifecycle";

/** The 5-minute cron that drains the lifecycle outbox (wrangler.jsonc `triggers.crons`); any other cron is the daily sweep. */
export const LIFECYCLE_CRON = "*/5 * * * *";
const TKT_TTL = 900; // signed authorize request object lifetime (seconds)
const SESS_COOKIE = "mw_sess";
const TKT_COOKIE = "mw_tkt";

const SECURITY_TXT = `Contact: mailto:security@alxnko.dev
Expires: 2027-09-30T23:59:59.000Z
Preferred-Languages: en, ru
Canonical: https://auth.alxnko.dev/.well-known/security.txt
`;

function now(deps: Deps): number {
  return deps.clock ? deps.clock() : Math.floor(Date.now() / 1000);
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** 429 with Retry-After (the fixed window length is an upper bound on the wait). */
function tooMany(error: string, retryAfterSec: number, headers: Record<string, string> = {}): Response {
  return json({ error }, 429, { ...headers, "Retry-After": String(retryAfterSec) });
}

function htmlError(status: number, message: string, cors: Record<string, string>): Response {
  const body = `<!doctype html><html><head><meta charset="utf-8"><title>Auth error</title></head><body><h1>Authorization error</h1><p>${message}</p></body></html>`;
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...securityHeaders(CF_BEACON_CSP), ...cors } });
}

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 302, headers: { Location: location, ...headers } });
}

async function readParams(req: Request): Promise<Record<string, string>> {
  const ct = req.headers.get("Content-Type") ?? "";
  try {
    if (ct.includes("application/json")) {
      const body = (await req.json()) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(body)) if (v != null) out[k] = String(v);
      return out;
    }
    const form = await req.formData();
    const out: Record<string, string> = {};
    for (const [k, v] of form.entries()) out[k] = String(v);
    return out;
  } catch {
    return {};
  }
}

/** Append query params to a (validated) redirect_uri. */
function appendParams(uri: string, params: Record<string, string | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

function issuer(env: Env): string {
  return env.ISSUER ?? "https://auth.alxnko.dev";
}
function webOrigin(env: Env): string {
  return env.WEB_ORIGIN ?? "https://auth.alxnko.dev";
}
/**
 * HMAC secret for the authorize-request envelope and rate-limit keys. In production it MUST be its own
 * secret: no fallback to the signing keys (key separation) or to a public constant (forgeable envelopes).
 * The dev/test fallback exists only when AUTH_DEV=1.
 */
function stateSecret(env: Env): string {
  if (env.STATE_SECRET) return env.STATE_SECRET;
  // Fail closed unless this is explicitly local dev/test (AUTH_DEV=1): no "looks like production" heuristic, so a
  // staging deploy or a mis-set ISSUER cannot fall back to a derived/public secret.
  if (!isDevEnv(env)) throw new Error("STATE_SECRET is not configured");
  return env.AUTH_SIGNING_KEYS ?? "dev-state-secret";
}

interface Signing {
  active: { kid: string; key: CryptoKey };
  jwks: { keys: JsonWebKey[] };
}
// Memoize per isolate, keyed by the raw key material: parsing the JWK set +
// importing the CryptoKey + building the JWKS ran on EVERY /token, /userinfo and
// /jwks call. Keys only change on a secret rotation (which restarts the isolate
// with a new AUTH_SIGNING_KEYS), so the string key also self-invalidates.
let signingCache: { keysStr: string; signing: Signing } | null = null;
async function getSigning(env: Env): Promise<Signing> {
  const keysStr = env.AUTH_SIGNING_KEYS ?? "[]";
  if (signingCache && signingCache.keysStr === keysStr) return signingCache.signing;
  const keys = parseSigningKeys(keysStr);
  const signing = { active: await getActiveKey(keys), jwks: buildJwks(keys) };
  signingCache = { keysStr, signing };
  return signing;
}

/** 401 for a flow whose account was deleted mid-request (never a 500). */
function accountGone(cors: Record<string, string>): Response {
  return json({ error: "account_gone" }, 401, cors);
}

/** Mint a code for an authenticated+consented request and return the redirect URL, or null if the session/account is gone. */
async function mintCodeRedirect(
  deps: Deps,
  env: Env,
  request: AuthorizeRequest,
  accountId: string,
  sessionIdHash: string,
  authTime: number,
  scope: string[],
): Promise<string | null> {
  const code = await createAuthCode(deps.getDb(), {
    request,
    accountId,
    sessionIdHash,
    scope,
    authTime,
    now: now(deps),
  });
  if (!code) return null; // session revoked/expired or account deleted since it was read
  return appendParams(request.redirectUri, { code, state: request.state, iss: issuer(env) });
}

/** Clock-skew slack (s) between isolates when comparing a session's auth_time with the re-auth demand time `m`. */
const REAUTH_SKEW_SECONDS = 5;

interface NextStep {
  action: "done" | "redirect" | "consent" | "verify_required";
  url?: string;
  client?: { name: string; logo: string | null };
  scope?: string[];
}

/**
 * After login/signup, resolve what happens next given the pending authorize
 * request (in the __Host-mw_tkt cookie) and the now-authenticated session.
 */
async function resolveNext(deps: Deps, env: Env, tkt: string | undefined, accountId: string, sessionIdHash: string, authTime: number): Promise<NextStep | null> {
  if (!tkt) return { action: "done" };
  const envlp = await verifyRequest(tkt, stateSecret(env), now(deps));
  if (!envlp) return { action: "done" };
  // A re-authentication was demanded (prompt=login / max_age): a session older than the demand must not mint a
  // code (e.g. the Telegram VERIFY_EXISTING link path re-uses the pre-existing session). Same slack as the
  // /authorize/pending and /consent checks.
  if (envlp.m !== undefined && authTime + REAUTH_SKEW_SECONDS < envlp.m) return { action: "done" };
  const request = envlp.r;
  const db = deps.getDb();
  const client = await getClient(db, request.clientId);
  if (!client || client.status !== "active") return { action: "done" };
  // `verified` only affects the decision when it can matter (verified-only client,
  // or the `verified` scope is in play). Otherwise skip the standalone Turso hop.
  const verified =
    client.verifiedOnly || request.scope.includes("verified") ? await deriveVerified(db, accountId) : false;
  const consent = await getConsent(db, accountId, request.clientId);
  const decision = consentDecision({
    requested: request.scope,
    clientAllowed: client.allowedScopes,
    priorConsentScopes: consent?.approvedSnapshot ?? null,
    priorMax: consent?.scopeSetMax ?? null,
    prompt: request.prompt,
    verifiedOnly: client.verifiedOnly,
    userVerified: verified,
    firstParty: client.firstParty,
  });
  if (decision.action === "verify_upgrade") return { action: "verify_required" };
  if (decision.action === "silent") {
    const url = await mintCodeRedirect(deps, env, request, accountId, sessionIdHash, authTime, decision.scope);
    if (!url) return null;
    return { action: "redirect", url };
  }
  return { action: "consent", client: { name: client.displayName ?? client.clientId, logo: client.logoUrl }, scope: request.scope };
}

// --- Route handlers ---------------------------------------------------------

/**
 * The in-request revoke attempts all failed: keep trying in the background
 * (ctx.waitUntil) so a short database outage that ends after the 5xx still
 * revokes the replayed/compromised family. Without a ctx (tests) nothing is scheduled.
 */
function scheduleBackgroundRevoke(deps: Deps, db: DbClient, family: string | undefined, kind: "reuse" | "revoked" = "reuse"): void {
  if (!family) return;
  scheduleBackground(deps, () => revokeFamilyWithRetry(db, family, undefined, REVOKE_BACKGROUND_BACKOFF_MS, kind));
}

/** Retry `fn` in the background (ctx.waitUntil) with the revoke backoff; a final failure is logged (no secrets). */
function scheduleBackground(deps: Deps, fn: () => Promise<unknown>): void {
  if (!deps.ctx) return;
  deps.ctx.waitUntil(
    withRetry(fn, undefined, REVOKE_BACKGROUND_BACKOFF_MS).catch(() => {
      console.error("revoke_background_failed");
    }),
  );
}

async function handleAuthorize(req: Request, env: Env, deps: Deps, cors: Record<string, string>, ctx?: ExecutionContext): Promise<Response> {
  // Cheap in-worker second line behind the edge WAF (same shape as /token).
  if (!(await ipThrottle(req, env, deps, "authorize", 120, 60))) return tooMany("rate_limited", 60, cors);
  const url = new URL(req.url);
  const params = parseAuthorizeQuery(url);
  const db = deps.getDb();
  const client = await getClient(db, params.client_id);
  const v = validateAuthorizeParams(params, client);

  if (v.kind === "fatal") return htmlError(400, `Invalid request: ${v.reason}.`, cors);
  if (v.kind === "redirect_error") {
    return redirect(appendParams(params.redirect_uri, { error: v.error, state: v.state, iss: issuer(env) }), securityHeaders());
  }

  const request = v.request;
  const cookies = parseCookies(req.headers.get("Cookie"));
  const liveSession = await lookupSession(db, cookies[`__Host-${SESS_COOKIE}`], now(deps), ctx);
  const promptList = (request.prompt ?? "").split(/\s+/);
  const promptNone = promptList.includes("none");
  // OIDC Core 3.1.2.1: prompt=login or an exceeded max_age means the existing session must NOT be used
  // silently: the user re-authenticates (login rotates the session and sets a fresh auth_time).
  // With prompt=none that cannot be done, so it falls through to the login_required answer below.
  const reauthRequired =
    liveSession != null &&
    (promptList.includes("login") || (request.maxAge !== undefined && (request.maxAge === 0 || now(deps) - liveSession.authTime > request.maxAge)));
  const session = reauthRequired ? null : liveSession;

  if (session) {
    const verified =
      client!.verifiedOnly || request.scope.includes("verified") ? await deriveVerified(db, session.accountId) : false;
    const consent = await getConsent(db, session.accountId, request.clientId);
    const decision = consentDecision({
      requested: request.scope,
      clientAllowed: client!.allowedScopes,
      priorConsentScopes: consent?.approvedSnapshot ?? null,
      priorMax: consent?.scopeSetMax ?? null,
      prompt: request.prompt,
      verifiedOnly: client!.verifiedOnly,
      userVerified: verified,
      firstParty: client!.firstParty,
    });
    if (decision.action === "silent") {
      const idHash = await sha256Hex(cookies[`__Host-${SESS_COOKIE}`]!);
      const loc = await mintCodeRedirect(deps, env, request, session.accountId, idHash, session.authTime, decision.scope);
      // null = the session/account vanished since it was read: fall through to the logged-out path.
      if (loc) return redirect(loc, securityHeaders());
    } else {
      if (promptNone) {
        const error = decision.action === "verify_upgrade" ? "interaction_required" : "consent_required";
        return redirect(appendParams(request.redirectUri, { error, state: request.state, iss: issuer(env) }), securityHeaders());
      }
      // needs consent or verify-upgrade → carry the request to the UI
      const tkt = await signRequest({ r: request, o: randomId(16), exp: now(deps) + TKT_TTL }, stateSecret(env));
      const dest = decision.action === "verify_upgrade" ? "/verify" : "/consent";
      return redirect(`${webOrigin(env)}${dest}`, { ...securityHeaders(), "Set-Cookie": hostCookie(TKT_COOKIE, tkt, { maxAge: TKT_TTL }) });
    }
  }

  if (promptNone) {
    return redirect(appendParams(request.redirectUri, { error: "login_required", state: request.state, iss: issuer(env) }), securityHeaders());
  }
  // logged out (or re-auth demanded) → stash request, send to the login UI. For a demanded re-auth the ticket
  // records the minimum auth_time, so the old live session cannot complete the request through /consent.
  const tkt = await signRequest({ r: request, o: randomId(16), exp: now(deps) + TKT_TTL, ...(reauthRequired ? { m: now(deps) } : {}) }, stateSecret(env));
  return redirect(`${webOrigin(env)}/login`, { ...securityHeaders(), "Set-Cookie": hostCookie(TKT_COOKIE, tkt, { maxAge: TKT_TTL }) });
}

/**
 * Login/signup CSRF guard. Browsers always send `Origin` on a cross-site POST (fetch AND form), so a
 * present-but-foreign value (including the opaque `null`) is rejected; `Sec-Fetch-Site: cross-site` too.
 * An ABSENT Origin is allowed: only non-browser clients (curl, server-side tests) omit it on POST, and they
 * carry no ambient cookie a forged login could ride on.
 */
function crossSiteForbidden(req: Request, env: Env): boolean {
  if (req.headers.get("Sec-Fetch-Site") === "cross-site") return true;
  const origin = req.headers.get("Origin");
  if (origin === null) return false;
  return !(origin === issuer(env) || origin === webOrigin(env) || isOriginAllowed(origin, env));
}

async function handleSignup(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  if (crossSiteForbidden(req, env)) return json({ error: "bad_origin" }, 403, cors);
  const p = await readParams(req);
  const db = deps.getDb();
  const ipHash = await rlKey(env, req, "signup");
  const rl = await checkRateLimit(db, `signup:${ipHash}`, { limit: 20, windowSec: 3600, now: now(deps) });
  if (!rl.allowed) return tooMany("rate_limited", 3600, cors);
  // Bot gate (before the expensive PBKDF2). No-op unless TURNSTILE_SECRET_KEY is set.
  if (!(await turnstileGate(env, p, req.headers.get("CF-Connecting-IP"), deps.fetch))) {
    return json({ error: "turnstile_failed" }, 403, cors);
  }

  const res = await signup(db, { username: p.username ?? "", password: p.password ?? "", displayName: p.displayName });
  if (!res.ok) return json({ error: res.error }, 400, cors);

  const sess = await issueSession(db, { accountId: res.accountId, amr: "pwd", authTime: now(deps), now: now(deps) });
  if (!sess) return accountGone(cors);
  const cookies = parseCookies(req.headers.get("Cookie"));
  const next = await resolveNext(deps, env, cookies[`__Host-${TKT_COOKIE}`], res.accountId, sess.idHash, now(deps));
  if (!next) return accountGone(cors);
  await recordAudit(deps, req, { event: "signup", accountId: res.accountId });
  return json({ ok: true, csrf: sess.csrf, next }, 200, {
    ...cors,
    ...securityHeaders(),
    "Set-Cookie": hostCookie(SESS_COOKIE, sess.rawId, { maxAge: 30 * 24 * 3600 }),
  });
}

async function handleLogin(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  if (crossSiteForbidden(req, env)) return json({ error: "bad_origin" }, 403, cors);
  const p = await readParams(req);
  const db = deps.getDb();
  // Bot gate FIRST, so a gated bot never reaches (or writes to) the rate_limits
  // table. No-op unless TURNSTILE_SECRET_KEY is set.
  if (!(await turnstileGate(env, p, req.headers.get("CF-Connecting-IP"), deps.fetch))) {
    return json({ error: "turnstile_failed" }, 403, cors);
  }
  // Key the limiter on the CLIENT IP, not sha256(username): a username-keyed bucket
  // lets an attacker mint unbounded distinct rows (write amplification) and lock
  // out victims by username; per-IP bounds the write surface and the abuser.
  const ipHash = await rlKey(env, req, "login");
  const rl = await checkRateLimit(db, `login:${ipHash}`, { limit: 10, windowSec: 900, now: now(deps) });
  if (!rl.allowed) return tooMany("rate_limited", 900, cors);

  const res = await loginVerify(db, { username: p.username ?? "", password: p.password ?? "" }, { dummyPhc: DEFAULT_DUMMY_PHC });
  if (!res.ok) {
    // Stores the account ID when the username exists (an internal-only existence signal,
    // never exposed to the client) and NULL otherwise; the attempted username is never stored.
    await recordAudit(deps, req, { event: "login.fail", accountId: res.accountId ?? null });
    return json({ error: "invalid_credentials" }, 401, cors);
  }

  const cookies = parseCookies(req.headers.get("Cookie"));
  const existing = cookies[`__Host-${SESS_COOKIE}`];
  const sess = existing
    ? (await rotateSession(db, existing, { now: now(deps), authTime: now(deps), accountId: res.accountId })) ??
      (await issueSession(db, { accountId: res.accountId, amr: "pwd", authTime: now(deps), now: now(deps) }))
    : await issueSession(db, { accountId: res.accountId, amr: "pwd", authTime: now(deps), now: now(deps) });
  if (!sess) return accountGone(cors);

  const next = await resolveNext(deps, env, cookies[`__Host-${TKT_COOKIE}`], res.accountId, sess.idHash, now(deps));
  if (!next) return accountGone(cors);
  await recordAudit(deps, req, { event: "login.ok", accountId: res.accountId });
  return json({ ok: true, csrf: sess.csrf, next }, 200, {
    ...cors,
    ...securityHeaders(),
    "Set-Cookie": hostCookie(SESS_COOKIE, sess.rawId, { maxAge: 30 * 24 * 3600 }),
  });
}

async function handleConsent(req: Request, env: Env, deps: Deps, cors: Record<string, string>, ctx?: ExecutionContext): Promise<Response> {
  const p = await readParams(req);
  const db = deps.getDb();
  const cookies = parseCookies(req.headers.get("Cookie"));
  const session = await lookupSession(db, cookies[`__Host-${SESS_COOKIE}`], now(deps), ctx);
  if (!session) return json({ error: "no_session" }, 401, cors);
  if (!validateCsrf(p.csrf ?? "", session.csrf)) return json({ error: "bad_csrf" }, 403, cors);

  const tkt = cookies[`__Host-${TKT_COOKIE}`];
  const envlp = tkt ? await verifyRequest(tkt, stateSecret(env), now(deps)) : null;
  if (!envlp) return json({ error: "no_request" }, 400, cors);
  // A re-authentication was demanded (prompt=login / max_age): a session older than the demand does not count.
  if (envlp.m !== undefined && session.authTime + REAUTH_SKEW_SECONDS < envlp.m) return json({ error: "login_required" }, 401, cors);
  const request = envlp.r;
  const client = await getClient(db, request.clientId);
  if (!client || client.status !== "active") return json({ error: "unknown_client" }, 400, cors);

  const clearTkt = clearHostCookie(TKT_COOKIE);
  if (p.decision !== "allow") {
    const loc = appendParams(request.redirectUri, { error: "access_denied", state: request.state, iss: issuer(env) });
    return json({ redirect: loc }, 200, { ...cors, ...securityHeaders(), "Set-Cookie": clearTkt });
  }

  // Only verified-only clients gate on `verified` here → skip the hop otherwise.
  const verified = client.verifiedOnly ? await deriveVerified(db, session.accountId) : false;
  if (client.verifiedOnly && !verified) return json({ error: "verification_required" }, 403, cors);
  // Granular consent (R20): grant only the scopes the user checked. `openid` is
  // always kept; absent `scopes` means accept-all (backward compatible).
  const approvedRaw = p.scopes !== undefined ? splitList(p.scopes) : request.scope;
  const approved = request.scope.filter((s) => s === "openid" || approvedRaw.includes(s));
  const consent = await getConsent(db, session.accountId, request.clientId);
  const scope = await grantConsent(db, {
    accountId: session.accountId,
    clientId: request.clientId,
    requested: approved,
    clientAllowed: client.allowedScopes,
    priorMax: consent?.scopeSetMax ?? null,
  });
  if (!scope) return accountGone(cors);
  const idHash = await sha256Hex(cookies[`__Host-${SESS_COOKIE}`]!);
  const loc = await mintCodeRedirect(deps, env, request, session.accountId, idHash, session.authTime, scope);
  if (!loc) return accountGone(cors);
  await recordAudit(deps, req, { event: "consent.grant", accountId: session.accountId, clientId: request.clientId });
  return json({ redirect: loc }, 200, { ...cors, ...securityHeaders(), "Set-Cookie": clearTkt });
}

/** GET the pending authorize request so the consent UI can render it on a fresh load. */
async function handlePending(req: Request, env: Env, deps: Deps, cors: Record<string, string>, ctx?: ExecutionContext): Promise<Response> {
  const db = deps.getDb();
  const cookies = parseCookies(req.headers.get("Cookie"));
  const session = await lookupSession(db, cookies[`__Host-${SESS_COOKIE}`], now(deps), ctx);
  if (!session) return json({ error: "no_session" }, 401, cors);
  const tkt = cookies[`__Host-${TKT_COOKIE}`];
  const envlp = tkt ? await verifyRequest(tkt, stateSecret(env), now(deps)) : null;
  if (!envlp) return json({ error: "no_request" }, 400, cors);
  if (envlp.m !== undefined && session.authTime + REAUTH_SKEW_SECONDS < envlp.m) return json({ error: "login_required" }, 401, cors);
  const client = await getClient(db, envlp.r.clientId);
  if (!client || client.status !== "active") return json({ error: "unknown_client" }, 400, cors);
  return json(
    { client: { name: client.displayName ?? client.clientId, logo: client.logoUrl }, scope: envlp.r.scope, csrf: session.csrf },
    200,
    { ...cors, ...securityHeaders() },
  );
}

/** Mint the token response (id+access, optional refresh) and persist the jti. */
async function mintResponse(
  env: Env,
  deps: Deps,
  cors: Record<string, string>,
  noStore: Record<string, string>,
  i: {
    accountId: string;
    clientId: string;
    scope: string[];
    nonce: string | null;
    authTime: number;
    family: string;
    issueRefresh?: boolean;
    /** Refresh rotation: carried onto the successor refresh row. */
    prevId?: string;
    absExpires?: number;
    /**
     * Single-use credential (auth code or refresh token) that authorises this
     * issuance: `guard` conditions the inserts, `consume` spends it, both in ONE
     * write transaction.
     */
    atomic: { guard: Guard; consume: Stmt };
    /** Extra issuance guard (code exchange: the originating session must still be live). A loss caused by it is not a replay. */
    sessionGuard?: Guard;
    /** Called when the credential was already spent by another request (we are the loser). */
    onLost: (accountGone: boolean) => Promise<Response>;
  },
): Promise<Response> {
  const db = deps.getDb();
  // The id_token only carries `verified` when the `verified` scope was granted,
  // so only then is the standalone live-verified hop needed.
  const verified = i.scope.includes("verified") ? await deriveVerified(db, i.accountId) : false;
  const signing = await getSigning(env);
  const t = now(deps);
  const tokens = await mintTokens({
    accountId: i.accountId,
    clientId: i.clientId,
    scope: i.scope,
    nonce: i.nonce,
    authTime: i.authTime,
    verified,
    issuer: issuer(env),
    resourceAud: env.RESOURCE_AUD ?? "https://api.meow.alxnko.dev",
    signingKey: signing.active.key,
    kid: signing.active.kid,
    family: i.family,
    now: t,
  });
  const { jti: _jti, ...body } = tokens;
  void _jti;
  // Second layer: also require the account to still exist, so no access/refresh token can be
  // inserted for a deleted account even when the credential row itself survived (leftover).
  const guard = i.sessionGuard ? allOf(i.atomic.guard, accountPresent(i.accountId), i.sessionGuard) : allOf(i.atomic.guard, accountPresent(i.accountId));
  const { consume } = i.atomic;
  const stmts: Stmt[] = [accessTokenInsert({ jti: tokens.jti, accountId: i.accountId, clientId: i.clientId, scope: i.scope, family: i.family, now: t }, guard)];
  let refresh: string | undefined;
  if (i.issueRefresh) {
    const ins = await refreshTokenInsert(
      { accountId: i.accountId, clientId: i.clientId, scope: i.scope, family: i.family, now: t, prevId: i.prevId, absExpires: i.absExpires, authTime: i.authTime },
      guard,
    );
    refresh = ins.token;
    stmts.push(ins.stmt);
  }

  // Token inserts + spending the credential are ONE write transaction (BEGIN
  // IMMEDIATE). The inserts are conditional on the credential still being unspent
  // and the consume UPDATE is last, so either it was unspent and all of it
  // happens, or it was already spent and none of it does. "Spent" and "its tokens
  // exist" therefore become visible together. Reasoning for reuse/replay:
  // revokeFamily (with retry) marks every unused refresh row used and revokes every access
  // row, so a reuse that commits FIRST makes our guard fail (nothing inserted), and
  // one that commits AFTER sees our committed rows and revokes them. A compromised
  // family therefore never keeps usable tokens, whatever the interleaving.
  // If the batch throws, the transaction rolled back: the credential stays
  // unspent, nothing was issued, and the client may retry. (If COMMIT succeeded
  // but the response was lost, the credential is spent and the tokens exist, but
  // we still return no token; a retry takes the reuse/replay path and revokes the
  // family.) Either way no token reaches the client. Answer 500.
  let res;
  try {
    // The two trailing statements revoke the family INSIDE the same transaction, but
    // only if our own access insert did not run (we lost). That way "lost" and
    // "family revoked" commit together and a transient failure of the follow-up
    // revoke (revokeLoserFamily) below cannot leave the winner's tokens usable.
    const lost = "NOT EXISTS (SELECT 1 FROM access_tokens WHERE jti = ?)";
    res = await db.batch(
      [
        ...stmts,
        consume,
        { sql: `UPDATE refresh_tokens SET used_at = datetime('now') WHERE family_id = ? AND used_at IS NULL AND ${lost}`, args: [i.family, tokens.jti] },
        { sql: `UPDATE access_tokens SET revoked_at = datetime('now') WHERE family_id = ? AND revoked_at IS NULL AND ${lost}`, args: [i.family, tokens.jti] },
      ],
      "write",
    );
  } catch {
    console.error("token_issue_failed");
    return json({ error: "server_error" }, 500, { ...cors, ...noStore });
  }
  if ((res[0]?.rowsAffected ?? 0) !== 1 || (res[stmts.length]?.rowsAffected ?? 0) !== 1) {
    // Another request spent the credential first; this one issued nothing. Never
    // return the signed tokens. The winner's rows are already committed, so
    // revoking the family reaches them.
    // One extra read, only on the lost path: if the loss is because the account was deleted (our
    // account guard failed) it is not a replay/reuse, so the caller must not audit it as one.
    let accountGone = false;
    try {
      accountGone = (await db.execute({ sql: "SELECT 1 FROM accounts WHERE id = ?", args: [i.accountId] })).rows.length === 0;
      // Likewise a code whose originating session was revoked is dead, not replayed: no replay audit.
      if (!accountGone && i.sessionGuard) {
        accountGone = (await db.execute({ sql: `SELECT 1 WHERE NOT (${i.sessionGuard.sql})`, args: i.sessionGuard.args })).rows.length > 0;
      }
    } catch {
      accountGone = false; // unknown: fall back to the conservative (audited) path
    }
    return i.onLost(accountGone);
  }
  return json(refresh ? { ...body, refresh_token: refresh } : body, 200, { ...cors, ...noStore });
}

/** Parse client credentials from HTTP Basic (RFC 6749 §2.3.1) or the request body. */
function parseClientAuth(req: Request, p: Record<string, string>): { clientId: string; clientSecret?: string } {
  const auth = req.headers.get("Authorization") ?? "";
  if (auth.startsWith("Basic ")) {
    try {
      const decoded = atob(auth.slice(6));
      const i = decoded.indexOf(":");
      if (i >= 0) return { clientId: decodeURIComponent(decoded.slice(0, i)), clientSecret: decodeURIComponent(decoded.slice(i + 1)) };
    } catch {
      /* fall through to body */
    }
  }
  return { clientId: p.client_id ?? "", clientSecret: p.client_secret };
}

/** Per-IP write throttle behind the edge limiter (spec §10/#10). */
/** Rate-limit bucket key: HMAC (server secret) of IP|tag, so the stored keys cannot be reversed by hashing the IPv4 space. */
export async function rlKey(env: Env, req: Request, tag: string): Promise<string> {
  return hmacSha256Hex(stateSecret(env), "rl|" + (req.headers.get("CF-Connecting-IP") ?? "") + "|" + tag);
}

async function ipThrottle(req: Request, env: Env, deps: Deps, tag: string, limit: number, windowSec: number): Promise<boolean> {
  const ipHash = await rlKey(env, req, tag);
  const rl = await checkRateLimit(deps.getDb(), `${tag}:${ipHash}`, { limit, windowSec, now: now(deps) });
  return rl.allowed;
}

/**
 * Race-loser follow-up. The in-batch revoke already committed with the loss, so a
 * failure here is non-fatal: log (no secrets) and let the caller still audit and
 * answer invalid_grant.
 */
async function revokeLoserFamily(db: DbClient, family: string): Promise<void> {
  try {
    await revokeFamilyWithRetry(db, family);
  } catch {
    console.error("family_revoke_followup_failed");
  }
}

async function handleToken(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  const p = await readParams(req);
  const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };
  const db = deps.getDb();
  if (!(await ipThrottle(req, env, deps, "token", 120, 60))) return tooMany("rate_limited", 60, { ...cors, ...noStore });
  const { clientId, clientSecret } = parseClientAuth(req, p);

  // Authenticate the client: confidential clients MUST present a valid secret;
  // public clients pass (PKCE is their proof). Closes the leaked-refresh-token
  // replay and "confidential isn't confidential" holes.
  const ca = await authenticateClient(db, clientId, clientSecret);
  if (!ca.ok) return json({ error: "invalid_client" }, 401, { ...cors, ...noStore, "WWW-Authenticate": "Basic" });

  if (p.grant_type === "authorization_code") {
    const ex = await exchangeCode(db, { code: p.code ?? "", verifier: p.code_verifier ?? "", clientId, redirectUri: p.redirect_uri ?? "", now: now(deps) });
    if (!ex.ok) {
      // Replay of an already-consumed code: exchangeCode revoked the family (with retry) before returning.
      // Audit either way; if the revoke could not be persisted, fail closed with 5xx.
      if (ex.replay) {
        await recordAudit(deps, req, { event: "token.code_replay", accountId: ex.accountId ?? null, clientId: ex.codeClientId ?? clientId });
      }
      if (ex.revokeFailed) {
        scheduleBackgroundRevoke(deps, db, ex.family);
        return json({ error: "server_error" }, 500, { ...cors, ...noStore });
      }
      return json({ error: ex.error }, 400, { ...cors, ...noStore });
    }
    return mintResponse(env, deps, cors, noStore, {
      accountId: ex.accountId,
      clientId,
      scope: ex.scope,
      nonce: ex.nonce,
      authTime: ex.authTime,
      family: ex.family,
      // A refresh token needs the offline_access scope AND the client's allow_offline_access flag (checked live).
      issueRefresh: ex.scope.includes("offline_access") && (await getClient(db, clientId))?.allowOfflineAccess === true,
      atomic: { guard: codeUnconsumed(ex.codeHash), consume: consumeCodeStmt(ex.codeHash) },
      sessionGuard: codeSessionLive(ex.codeHash, now(deps)),
      onLost: async (accountGone) => {
        await revokeLoserFamily(db, ex.family);
        if (!accountGone) await recordAudit(deps, req, { event: "token.code_replay", accountId: ex.accountId, clientId });
        return json({ error: "invalid_grant" }, 400, { ...cors, ...noStore });
      },
    });
  }

  if (p.grant_type === "refresh_token") {
    const rot = await rotateRefresh(db, { token: p.refresh_token ?? "", clientId, now: now(deps) });
    // The client's allow_offline_access flag is enforced at ISSUE time only (authorize drops offline_access from
    // the grant; the code exchange refuses to mint a refresh token). It is deliberately NOT re-checked here:
    // clients created before the flag existed (e.g. via the dashboard, which could not set it) already hold live
    // refresh families, and re-checking would hard-break them on deploy. Existing families end at their natural
    // expiry/rotation limit, or via revocation.
    if (!rot.ok) {
      // Refresh-token reuse: rotateRefresh revoked the family (with retry) before returning.
      // Audit either way; if the revoke could not be persisted, fail closed with 5xx.
      if (rot.reuse) {
        await recordAudit(deps, req, { event: "token.reuse_detected", accountId: rot.accountId ?? null, clientId: rot.familyClientId ?? clientId });
      }
      if (rot.revokeFailed) {
        scheduleBackgroundRevoke(deps, db, rot.family);
        return json({ error: "server_error" }, 500, { ...cors, ...noStore });
      }
      return json({ error: rot.error }, 400, { ...cors, ...noStore });
    }
    return mintResponse(env, deps, cors, noStore, {
      accountId: rot.accountId,
      clientId,
      scope: rot.scope,
      nonce: null,
      authTime: rot.authTime ?? now(deps),
      family: rot.family,
      issueRefresh: true,
      prevId: rot.tokenHash,
      absExpires: rot.absExpires,
      atomic: { guard: refreshUnused(rot.tokenHash), consume: consumeRefreshStmt(rot.tokenHash) },
      onLost: async (accountGone) => {
        // The refresh row itself vanished (revoked by a password change / revokeGrant): the grant is dead, not
        // reused. Answer a plain invalid_grant: no family revoke (already gone) and no reuse_detected audit.
        // Unknown (read failed) falls through to the conservative reuse path below.
        try {
          // Gone OR deliberately revoked (logout / sign-out-everywhere / RFC 7009 racing this refresh): a dead grant, not reuse.
          const rowGone = (await db.execute({ sql: "SELECT 1 FROM refresh_tokens WHERE token_hash = ? AND revoked_at IS NULL", args: [rot.tokenHash] })).rows.length === 0;
          if (rowGone) return json({ error: "invalid_grant" }, 400, { ...cors, ...noStore });
        } catch { /* fall through */ }
        // Lost to a concurrent rotation/reuse of the same token: treat as reuse (unless the account is gone).
        await revokeLoserFamily(db, rot.family);
        if (!accountGone) await recordAudit(deps, req, { event: "token.reuse_detected", accountId: rot.accountId, clientId });
        return json({ error: "invalid_grant" }, 400, { ...cors, ...noStore });
      },
    });
  }

  return json({ error: "unsupported_grant_type" }, 400, { ...cors, ...noStore });
}

const TGOWN_COOKIE = "mw_tgown";

/** POST /tg/start — mint a deep-link ticket bound to this browser (spec §6). */
async function handleTgStart(req: Request, env: Env, deps: Deps, cors: Record<string, string>, ctx?: ExecutionContext): Promise<Response> {
  if (!(await ipThrottle(req, env, deps, "tgstart", 30, 600))) return tooMany("rate_limited", 600, cors);
  const db = deps.getDb();
  const p = await readParams(req);
  const kind = p.kind === "VERIFY_EXISTING" ? "VERIFY_EXISTING" : "SIGNIN_OR_SIGNUP";
  const cookies = parseCookies(req.headers.get("Cookie"));
  let accountId: string | null = null;
  if (kind === "VERIFY_EXISTING") {
    const session = await lookupSession(db, cookies[`__Host-${SESS_COOKIE}`], now(deps), ctx);
    if (!session) return json({ error: "no_session" }, 401, cors);
    // Linking mutates the account's login methods: CSRF-protected and gated on fresh authentication.
    if (!validateCsrf(p.csrf ?? "", session.csrf)) return json({ error: "bad_csrf" }, 403, cors);
    const info = await getAccountInfo(db, session.accountId);
    if (!info) return json({ error: "no_session" }, 401, cors);
    const stale = await requireFreshAuth(req, deps, cors, session, session.accountId, info, p.current_password ?? "");
    if (stale) return stale;
    accountId = session.accountId;
  }
  const ownerSecret = randomId(32);
  const t = await createTicket(db, { kind, ownerHash: await sha256Hex(ownerSecret), accountId, now: now(deps) });
  const botUser = env.BOT_USERNAME ?? "meowerse_auth_bot";
  // Coarse context (shown to the Telegram user in the bot prompt): country from the edge, browser/OS family from the UA.
  const rawCountry = (req as unknown as { cf?: { country?: string } }).cf?.country ?? req.headers.get("CF-IPCountry");
  const country = rawCountry && /^[A-Za-z]{2}$/.test(rawCountry) ? rawCountry.toUpperCase() : null;
  const ua = coarseUserAgent(req.headers.get("User-Agent"));
  await saveTicketContext(db, { ticketId: t.ticketId, country, browser: ua.browser, os: ua.os, now: now(deps) });
  return json({ ticketId: t.ticketId, deepLink: `https://t.me/${botUser}?start=${t.nonce}` }, 200, {
    ...cors,
    ...securityHeaders(),
    "Set-Cookie": hostCookie(TGOWN_COOKIE, ownerSecret, { maxAge: TICKET_TTL }),
  });
}

/** Parse + authenticate a bot call for the describe/cancel actions; null = unauthorized. */
async function botAction(req: Request, env: Env, deps: Deps, action: "describe" | "cancel"): Promise<Record<string, string> | null> {
  const body = await readParams(req);
  const sig = req.headers.get("X-Signature") ?? "";
  if (!env.INTERNAL_HMAC_KEY || !(await verifyInternalAction(action, body, sig, env.INTERNAL_HMAC_KEY, now(deps)))) return null;
  return body;
}

/** POST /internal/tg/describe — signed; tells the bot what the pending ticket is (kind + coarse context) so its prompt can be honest. */
async function handleTgDescribe(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  const body = await botAction(req, env, deps, "describe");
  if (!body) return json({ error: "unauthorized" }, 401, cors);
  const db = deps.getDb();
  const ticket = await findPendingTicketByNonce(db, body.nonce ?? "", now(deps));
  const ctx = ticket ? await getTicketContext(db, ticket.ticket_id) : null;
  // A ticket whose code was already issued is no longer promptable (one confirmation per ticket).
  if (!ticket || !ctx || ctx.code_hash) return json({ error: "invalid_ticket" }, 400, cors);
  const kind = ticket.kind === "VERIFY_EXISTING" ? "link" : (await findAccountByTelegram(db, body.telegram_id ?? "")) ? "signin" : "signup";
  return json({ kind, country: ctx.country, browser: ctx.browser, os: ctx.os, age: Math.max(0, now(deps) - Number(ctx.created_at)) }, 200, cors);
}

/** POST /internal/tg/cancel — signed; the Telegram user declined: burn the ticket so it can never complete. */
async function handleTgCancel(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  const body = await botAction(req, env, deps, "cancel");
  if (!body) return json({ error: "unauthorized" }, 401, cors);
  const db = deps.getDb();
  const tgId = body.telegram_id ?? "";
  const ticket = await findTicketByNonce(db, body.nonce ?? "");
  if (!ticket) return json({ error: "invalid_ticket" }, 400, cors);
  // A completed ticket can no longer be cancelled. Only the Telegram user it was completed for is told so
  // (identity is cleared on completion, so compare through the link table); anyone else learns nothing.
  const usedFor = async (t: { account_id: string | null }) =>
    t.account_id !== null && (await findAccountByTelegram(db, tgId)) === t.account_id ? json({ error: "already_used" }, 409, cors) : json({ error: "invalid_ticket" }, 400, cors);
  if (ticket.status === "consumed" || ticket.status === "claimed") return usedFor(ticket);
  if (ticket.status !== "pending" || Number(ticket.expires_at) < now(deps)) return json({ error: "invalid_ticket" }, 400, cors);
  // Once a code was issued, only the Telegram user who confirmed may cancel (enforced atomically in the burn itself).
  if (!(await burnTicket(db, ticket.ticket_id, tgId))) {
    // Lost a race (completed/burned between the lookup and the burn) or not the confirming user: never answer ok.
    const again = await findTicketByNonce(db, body.nonce ?? "");
    if (again && (again.status === "consumed" || again.status === "claimed")) return usedFor(again);
    return json({ error: "invalid_ticket" }, 400, cors);
  }
  await recordAudit(deps, req, { event: "telegram.ticket_cancelled", accountId: ticket.account_id }, { network: false });
  return json({ ok: true }, 200, cors);
}

/**
 * POST /internal/tg/confirm — HMAC-signed callback from the auth-bot worker (no cookies), sent only after the
 * Telegram user tapped "Yes". It does NOT finalize anything: it issues a one-time code (only its keyed hash is
 * stored) which is returned to the bot to show in Telegram. The session/link happens only when the browser that
 * owns the ticket proves that code at /tg/verify. (A legacy bot that expects an immediate sign-in therefore
 * cannot finalize: it never shows the code.)
 */
async function handleTgConfirm(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  const body = await readParams(req);
  const sig = req.headers.get("X-Signature") ?? "";
  if (!env.INTERNAL_HMAC_KEY || !(await verifyInternalConfirm(body, sig, env.INTERNAL_HMAC_KEY, now(deps)))) {
    return json({ error: "unauthorized" }, 401, cors);
  }
  const db = deps.getDb();
  const ticket = await findPendingTicketByNonce(db, body.nonce ?? "", now(deps));
  if (!ticket) return json({ error: "invalid_ticket" }, 400, cors);
  const code = generateTgCode();
  const issued = await issueTicketCode(
    db,
    ticket.ticket_id,
    await tgCodeHash(env.INTERNAL_HMAC_KEY, ticket.ticket_id, code),
    { telegramId: body.telegram_id ?? "", username: body.username || null, displayName: body.display_name || null, avatarUrl: body.avatar_url || null },
    now(deps),
  );
  if (!issued) return json({ error: "already_consumed" }, 409, cors);
  return json({ ok: true, code }, 200, { ...cors, "Cache-Control": "no-store" });
}

/** POST /tg/verify — the ticket-owning browser submits the code the bot showed in Telegram; only now is the link/sign-in written. */
async function handleTgVerify(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  if (!(await ipThrottle(req, env, deps, "tgverify", 30, 600))) return tooMany("rate_limited", 600, cors);
  // Browser CSRF-style defence in depth: a cross-site page must not be able to submit codes for the owner.
  const origin = req.headers.get("Origin");
  if (origin !== null && !isOriginAllowed(origin, env)) return json({ error: "bad_origin" }, 403, cors);
  const db = deps.getDb();
  const p = await readParams(req);
  const cookies = parseCookies(req.headers.get("Cookie"));
  const owner = cookies[`__Host-${TGOWN_COOKIE}`];
  const ticket = await getTicket(db, p.ticket ?? "");
  // Only the owning browser may even attempt (a stranger can neither complete nor burn someone's ticket).
  if (!ticket || !owner || !constantTimeEqual(await sha256Hex(owner), ticket.owner_hash) || !env.INTERNAL_HMAC_KEY) {
    return json({ error: "invalid" }, 403, cors);
  }
  if (ticket.status !== "pending" || Number(ticket.expires_at) < now(deps)) return json({ error: "expired" }, 400, cors);
  // Linking is not authentication: the browser must still hold the live session of the account the ticket was minted for
  // (checked BEFORE spending an attempt, so a revoked session can neither complete the link nor burn the budget).
  if (ticket.kind === "VERIFY_EXISTING") {
    const cur = await lookupSession(db, cookies[`__Host-${SESS_COOKIE}`], now(deps));
    if (!cur || cur.accountId !== ticket.account_id) return json({ error: "no_session" }, 401, cors);
  }
  const ctx = await getTicketContext(db, ticket.ticket_id);
  if (!ctx || !ctx.code_hash || !ctx.tg_id) return json({ error: "not_confirmed" }, 409, cors);
  const code = normaliseTgCode(p.code ?? "");
  // The attempt is spent atomically BEFORE comparing: at most CODE_MAX_ATTEMPTS comparisons ever happen per ticket.
  if (!(await spendCodeAttempt(db, ticket.ticket_id))) {
    await burnAndAudit(db, deps, req, ticket);
    return json({ error: "too_many_attempts" }, 429, cors); // ticket is burned: no Retry-After (retrying this ticket never helps)
  }
  const expected = await tgCodeHash(env.INTERNAL_HMAC_KEY, ticket.ticket_id, code ?? "x");
  if (!code || !constantTimeEqual(expected, ctx.code_hash)) {
    // Re-read AFTER the atomic spend so concurrent attempts are counted exactly.
    const left = CODE_MAX_ATTEMPTS - Number((await getTicketContext(db, ticket.ticket_id))?.attempts ?? CODE_MAX_ATTEMPTS);
    if (left <= 0) {
      await burnAndAudit(db, deps, req, ticket);
      return json({ error: "too_many_attempts" }, 429, cors);
    }
    return json({ error: "wrong_code", attemptsLeft: left }, 400, cors);
  }
  const tg = { telegramId: ctx.tg_id, username: ctx.tg_username, displayName: ctx.tg_display, avatarUrl: null };
  // Claim + link/account write are ONE transaction: a losing/duplicate completion writes nothing.
  const r = await confirmTicketWithTelegram(db, ticket, tg, now(deps));
  if (!r.ok) {
    // The code was correct but the write can never succeed: end the ticket now (final error) instead of letting
    // retries spend attempts and end in a misleading "too many attempts".
    if (r.error !== "already_consumed" && r.error !== "invalid_ticket") await burnTicket(db, ticket.ticket_id);
    return json({ error: r.error }, r.error === "invalid_ticket" ? 400 : 409, cors);
  }
  await clearTicketIdentity(db, ticket.ticket_id);
  const { accountId, created } = r;
  if (ticket.kind === "VERIFY_EXISTING") await recordAudit(deps, req, { event: "telegram.link", accountId });
  else if (created) await recordAudit(deps, req, { event: "signup", accountId });
  // telegram.login is recorded in handleTgStatus when the session is issued.
  return json({ ok: true }, 200, { ...cors, "Cache-Control": "no-store" });
}

async function burnAndAudit(db: DbClient, deps: Deps, req: Request, ticket: { ticket_id: string; account_id: string | null }): Promise<void> {
  if (await burnTicket(db, ticket.ticket_id)) await recordAudit(deps, req, { event: "telegram.ticket_burned", accountId: ticket.account_id });
}

/** GET /tg/status?ticket=ID — owner-bound poll; on consume, issue the session. */
async function handleTgStatus(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  // Cheap in-worker second line for the poll endpoint (same shape as /token).
  if (!(await ipThrottle(req, env, deps, "tgstatus", 120, 60))) return tooMany("rate_limited", 60, cors);
  const db = deps.getDb();
  const ticketId = new URL(req.url).searchParams.get("ticket") ?? "";
  const cookies = parseCookies(req.headers.get("Cookie"));
  const owner = cookies[`__Host-${TGOWN_COOKIE}`];
  const ticket = await getTicket(db, ticketId);
  // owner mismatch / unconsumed → "not ready" (never leak; ticket_id grants nothing)
  if (!ticket || !owner || !constantTimeEqual(await sha256Hex(owner), ticket.owner_hash)) return json({ ready: false }, 200, cors);
  if (ticket.status !== "consumed" || !ticket.account_id) return json({ ready: false }, 200, cors);
  // Linking is not authentication: the continuing session must be the live one for this account, and keeps its auth_time/amr.
  const rawSess = cookies[`__Host-${SESS_COOKIE}`];
  // A link keeps the continuing session's ORIGINAL auth_time; resolveNext must judge re-auth demands by it.
  let linkAuthTime = now(deps);
  if (ticket.kind === "VERIFY_EXISTING") {
    const cur = await lookupSession(db, rawSess, now(deps));
    if (!cur || cur.accountId !== ticket.account_id) return json({ error: "no_session" }, 401, cors); // unclaimed
    linkAuthTime = cur.authTime;
  }
  // Single use: only the poll that atomically claims a fresh ticket gets a session; later polls see "not ready".
  if (!(await claimTicket(db, ticketId, now(deps)))) return json({ ready: false }, 200, cors);
  let sess: NonNullable<Awaited<ReturnType<typeof issueSession>>>;
  let next: NonNullable<Awaited<ReturnType<typeof resolveNext>>>;
  try {
    const issued = ticket.kind === "VERIFY_EXISTING"
      ? await rotateSession(db, rawSess ?? "", { now: now(deps), accountId: ticket.account_id }) // keeps the original auth_time and amr; only for the linked account
      : await issueSession(db, { accountId: ticket.account_id, amr: "tg", authTime: now(deps), now: now(deps) });
    if (!issued) return accountGone(cors); // account deleted since the ticket was confirmed; stays claimed
    sess = issued;
    const resolved = await resolveNext(deps, env, cookies[`__Host-${TKT_COOKIE}`], ticket.account_id, sess.idHash, linkAuthTime);
    if (!resolved) return accountGone(cors);
    next = resolved;
  } catch (e) {
    // A transient failure after the claim must not strand the user: release it so the next poll retries.
    await unclaimTicket(db, ticketId).catch(() => {});
    throw e;
  }
  // Only a consumed SIGNIN_OR_SIGNUP ticket is a Telegram login (a VERIFY_EXISTING link issues a session too, but is not a login).
  if (ticket.kind !== "VERIFY_EXISTING") await recordAudit(deps, req, { event: "telegram.login", accountId: ticket.account_id });
  return json({ ready: true, csrf: sess.csrf, next }, 200, {
    ...cors,
    ...securityHeaders(),
    "Set-Cookie": hostCookie(SESS_COOKIE, sess.rawId, { maxAge: 30 * 24 * 3600 }),
  });
}

/** POST /tg/widget — Telegram Login Widget sign-in/up. */
async function handleTgWidget(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  // Same guards as /login: it creates a session cookie from a (replayable-within-its-window) signed widget payload,
  // so a cross-site form post must not be able to sign a victim browser into an attacker-chosen account.
  if (crossSiteForbidden(req, env)) return json({ error: "bad_origin" }, 403, cors);
  if (!(await ipThrottle(req, env, deps, "tgwidget", 30, 600))) return tooMany("rate_limited", 600, cors);
  const data = await readParams(req);
  if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "telegram_unconfigured" }, 503, cors);
  const v = await verifyLoginWidget(data, env.TELEGRAM_BOT_TOKEN, now(deps));
  if (!v.ok || !v.telegram) return json({ error: "invalid" }, 401, cors);
  const db = deps.getDb();
  const r = await signInOrSignUpTelegram(db, v.telegram);
  const sess = await issueSession(db, { accountId: r.accountId, amr: "tg", authTime: now(deps), now: now(deps) });
  if (!sess) return accountGone(cors);
  const cookies = parseCookies(req.headers.get("Cookie"));
  const next = await resolveNext(deps, env, cookies[`__Host-${TKT_COOKIE}`], r.accountId, sess.idHash, now(deps));
  if (!next) return accountGone(cors);
  if (r.created) await recordAudit(deps, req, { event: "signup", accountId: r.accountId });
  await recordAudit(deps, req, { event: "telegram.login", accountId: r.accountId });
  return json({ ok: true, csrf: sess.csrf, next }, 200, {
    ...cors,
    ...securityHeaders(),
    "Set-Cookie": hostCookie(SESS_COOKIE, sess.rawId, { maxAge: 30 * 24 * 3600 }),
  });
}

async function handleUserinfo(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  const noStore = { "Cache-Control": "no-store" };
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return json({ error: "invalid_token" }, 401, { ...cors, ...noStore });
  const resourceAud = env.RESOURCE_AUD ?? "https://api.meow.alxnko.dev";
  try {
    const signing = await getSigning(env);
    const { header, payload } = await verifyJwt(token, signing.jwks, { iss: issuer(env), aud: resourceAud, now: now(deps) });
    const res = await userinfoClaims(deps.getDb(), { header, payload, resourceAud, issuer: issuer(env) });
    if (!res.ok) return json({ error: "invalid_token" }, 401, { ...cors, ...noStore });
    return json(res.claims, 200, { ...cors, ...noStore });
  } catch {
    return json({ error: "invalid_token" }, 401, { ...cors, ...noStore });
  }
}

/**
 * OIDC RP-Initiated Logout return target. We use the client's registered
 * redirect_uris as the post-logout allowlist. `id_token_hint` is only a HINT to
 * pick WHICH client's allowlist to consult. It must be a genuine id_token we
 * signed (signature + issuer verified; an expired one is accepted), so a forged
 * hint cannot select another client's allowlist.
 * ponytail: reuses redirect_uris as the allowlist; add a dedicated
 * post_logout_redirect_uris table only if apps need distinct logout URLs.
 */
async function resolvePostLogout(deps: Deps, env: Env, hint: string | null, uri: string | null, state: string | null): Promise<string | null> {
  if (!uri || !hint) return null;
  // The hint must be an id_token WE issued: signature + issuer verified (expiry deliberately NOT enforced, per
  // RP-initiated logout the OP accepts expired hints), so the client that picks the allowlist is authentic.
  let payload: Record<string, unknown>;
  let header: Record<string, unknown>;
  try {
    ({ header, payload } = await verifyJwt(hint, (await getSigning(env)).jwks, { iss: issuer(env), skew: Number.POSITIVE_INFINITY }));
  } catch {
    return null;
  }
  // An access token (or any non-id_token) must not pick the allowlist.
  if (!assertIdToken(header, payload)) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
  const clientId = typeof aud === "string" ? aud : null;
  if (!clientId) return null;
  const client = await getClient(deps.getDb(), clientId);
  if (!client || client.status !== "active" || !client.redirectUris.includes(uri)) return null;
  return state ? appendParams(uri, { state }) : uri;
}

async function handleLogout(req: Request, env: Env, deps: Deps, _cors: Record<string, string>): Promise<Response> {
  const url = new URL(req.url);
  const cookies = parseCookies(req.headers.get("Cookie"));
  const raw = cookies[`__Host-${SESS_COOKIE}`];
  if (raw) {
    // Resolve the owner BEFORE revoking (read-only; lookupSession would also roll the idle window).
    const owner = (await deps.getDb().execute({ sql: "SELECT account_id, revoked_at FROM sessions WHERE id_hash = ?", args: [await sha256Hex(raw)] })).rows[0];
    const liveAccountId = owner && owner.revoked_at == null ? String(owner.account_id) : null;
    await revokeSession(deps.getDb(), raw);
    if (liveAccountId) await recordAudit(deps, req, { event: "logout", accountId: liveAccountId });
  }
  const dest =
    (await resolvePostLogout(
      deps,
      env,
      url.searchParams.get("id_token_hint"),
      url.searchParams.get("post_logout_redirect_uri"),
      url.searchParams.get("state"),
    )) ?? webOrigin(env);
  return redirect(dest, { ...securityHeaders(), "Set-Cookie": clearHostCookie(SESS_COOKIE) });
}

// Revoke/introspect are confidential-client-only (RFC 7009/7662 require client
// auth). This closes the cross-client token oracle + revoke-by-jti DoS.
async function authedConfidentialClient(req: Request, deps: Deps, p: Record<string, string>): Promise<string | null> {
  const { clientId, clientSecret } = parseClientAuth(req, p);
  const ca = await authenticateClient(deps.getDb(), clientId, clientSecret);
  return ca.ok && ca.clientType === "confidential" ? clientId : null;
}

/**
 * Map a presented access token to the jti we store. It must be a JWT that verifies against OUR keys/issuer, is an access
 * token and is bound to THIS client (client_id claim); anything else -> null (no revoke, inactive). The pre-#140 form where
 * the raw jti string itself was presented is NOT accepted: the only thing a client ever receives is the JWT, nothing in the
 * repo (SDK, Meowsenger, docs) sends a bare jti, and a jti is readable by every holder of the token, so keeping that path
 * only widened what an authenticated client could poke at.
 */
async function accessJti(env: Env, deps: Deps, token: string, clientId: string): Promise<string | null> {
  if (token.split(".").length !== 3) return null;
  try {
    const resourceAud = env.RESOURCE_AUD ?? "https://api.meow.alxnko.dev";
    const { header, payload } = await verifyJwt(token, (await getSigning(env)).jwks, { iss: issuer(env), aud: resourceAud, now: now(deps) });
    if (!assertAccessToken(header, payload, resourceAud) || payload.client_id !== clientId) return null;
    return typeof payload.jti === "string" && payload.jti ? payload.jti : null;
  } catch {
    return null;
  }
}

/** RFC 7009 §2.2.1: the revocation could not be persisted, so the client must retry. Never a 200 for an unpersisted revoke. */
function revokeUnavailable(cors: Record<string, string>): Response {
  return json({ error: "temporarily_unavailable" }, 503, { ...cors, "Retry-After": "5", "Cache-Control": "no-store" });
}

async function handleRevoke(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  const p = await readParams(req);
  const clientId = await authedConfidentialClient(req, deps, p);
  if (!clientId) return json({ error: "invalid_client" }, 401, { ...cors, "WWW-Authenticate": "Basic" });
  const db = deps.getDb();
  if (p.token) {
    let family: string | undefined;
    let jti: string | null = null;
    try {
      let revoked = false;
      if (p.token_type_hint === "refresh_token" || p.token.startsWith("rt_")) {
        // Stored as SHA-256 (refresh.ts); the family belongs to the authenticated client or nothing happens.
        const row = (await db.execute({ sql: "SELECT family_id FROM refresh_tokens WHERE token_hash = ? AND client_id = ?", args: [await sha256Hex(p.token), clientId] })).rows[0];
        if (row) {
          family = String(row.family_id);
          await revokeFamilyWithRetry(db, family, undefined, undefined, "revoked");
          revoked = true;
        }
      }
      if (!revoked) {
        jti = await accessJti(env, deps, p.token, clientId);
        if (jti) revoked = await revokeAccessToken(db, jti, clientId);
      }
      if (revoked) await recordAudit(deps, req, { event: "token.revoke", clientId });
    } catch {
      // The revocation did not persist: answer 503 (never a false 200) and keep retrying in the background so a short outage
      // that ends after this response still revokes the token. The client retries too; both are idempotent.
      console.error("token_revoke_failed");
      scheduleBackgroundRevoke(deps, db, family, "revoked");
      if (!family && jti) {
        const j = jti;
        scheduleBackground(deps, () => revokeAccessToken(db, j, clientId));
      }
      return revokeUnavailable(cors);
    }
  }
  return json({}, 200, cors); // RFC 7009: 200 after client auth, identical for known/unknown tokens
}

async function handleIntrospect(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  const p = await readParams(req);
  const clientId = await authedConfidentialClient(req, deps, p);
  if (!clientId) return json({ error: "invalid_client" }, 401, { ...cors, "WWW-Authenticate": "Basic" });
  try {
    const jti = p.token ? await accessJti(env, deps, p.token, clientId) : null;
    const res = jti ? await introspect(deps.getDb(), jti, now(deps), clientId) : { active: false };
    return json(res, 200, { ...cors, "Cache-Control": "no-store" });
  } catch {
    // A lookup failure must not read as "inactive" (a caller would treat the token as dead): ask it to retry.
    console.error("token_introspect_failed");
    return revokeUnavailable(cors);
  }
}

/**
 * The two lifecycle read/report endpoints (design §3.1): HTTP Basic, confidential, approved, system-owned, live client with a
 * `lifecycle_recipients` row in ANY status. Independent of LIFECYCLE_EVENTS, so the documented rollback (disable the
 * recipient, or flag off) never disables restore protection. `run` is called with the authenticated client id.
 */
async function lifecycleClientCall(
  req: Request, deps: Deps, cors: Record<string, string>,
  run: (db: DbClient, clientId: string, body: unknown, noStore: Record<string, string>) => Promise<Response>,
): Promise<Response> {
  const noStore = { ...cors, "Cache-Control": "no-store" };
  if (!(req.headers.get("Authorization") ?? "").startsWith("Basic ")) return json({ error: "invalid_client" }, 401, { ...noStore, "WWW-Authenticate": "Basic" });
  const db = deps.getDb();
  const { clientId, clientSecret } = parseClientAuth(req, {});
  try {
    const ca = await authenticateClient(db, clientId, clientSecret);
    if (!ca.ok || ca.clientType !== "confidential" || !(await isLifecycleClient(db, clientId))) return json({ error: "invalid_client" }, 401, { ...noStore, "WWW-Authenticate": "Basic" });
    return await run(db, clientId, await req.json().catch(() => null), noStore);
  } catch {
    console.error("lifecycle_client_call_failed");
    return json({ error: "temporarily_unavailable" }, 503, noStore);
  }
}

/**
 * POST /lifecycle/subject-status (spec §9.1, design §3.2): which of up to 100 account ids are gone (+ tombstone time), their
 * account-wide revocation checkpoint, and which RP session ids this client reported revoked. Read-only. The optional `health`
 * block feeds the receiver-stuck alert. `purpose:"restore"` uses its own, larger rate-limit bucket.
 */
function handleSubjectStatus(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  return lifecycleClientCall(req, deps, cors, async (db, clientId, raw, noStore) => {
    const body = parseSubjectStatusBody(raw);
    if (!body) return json({ error: "invalid_request" }, 400, noStore);
    const restore = body.purpose === "restore";
    const rl = await checkRateLimit(db, `${restore ? "lcgate" : "lcstatus"}:${clientId}`, { limit: restore ? STATUS_RATE_LIMIT.restore : STATUS_RATE_LIMIT.default, windowSec: 3600, now: now(deps) });
    if (!rl.allowed) return tooMany("rate_limited", 3600, noStore);
    const res = await subjectStatus(db, clientId, body);
    if (body.health) await reportReceiverHealth(deps, env, clientId, body.health);
    return json(res, 200, noStore);
  });
}

/** POST /lifecycle/session-revocations (design §3.3): a client reports its own locally revoked session ids. Idempotent; 204. */
function handleSessionRevocations(req: Request, deps: Deps, cors: Record<string, string>): Promise<Response> {
  return lifecycleClientCall(req, deps, cors, async (db, clientId, raw, noStore) => {
    const body = parseSessionRevocationsRequest(raw, now(deps));
    if (!body) return json({ error: "invalid_request" }, 400, noStore);
    if (!(await checkRateLimit(db, `lcsessrev:${clientId}`, { limit: STATUS_RATE_LIMIT.sessionRevocations, windowSec: 3600, now: now(deps) })).allowed) return tooMany("rate_limited", 3600, noStore);
    await recordSessionRevocations(db, clientId, body.sessions, body.revoked_at, now(deps));
    return new Response(null, { status: 204, headers: noStore });
  });
}

function splitList(v: string | undefined): string[] {
  return (v ?? "").split(/[\s,]+/).filter(Boolean);
}
function asBool(v: string | undefined): boolean {
  return v === "true" || v === "1";
}

/** Developer dashboard API (session-authed, owner-scoped). Spec §8. */
async function handleDev(req: Request, env: Env, deps: Deps, cors: Record<string, string>, sub: string, ctx?: ExecutionContext): Promise<Response> {
  const db = deps.getDb();
  const cookies = parseCookies(req.headers.get("Cookie"));
  const session = await lookupSession(db, cookies[`__Host-${SESS_COOKIE}`], now(deps), ctx);
  if (!session) return json({ error: "no_session" }, 401, cors);

  if (sub === "clients" && req.method === "GET") {
    return json({ clients: await listClients(db, session.accountId), csrf: session.csrf }, 200, { ...cors, ...securityHeaders() });
  }
  const sec = { ...cors, ...securityHeaders() };
  if (sub === "tokens" && req.method === "GET") {
    if (!(await checkRateLimit(db, `mgmt-token-list:${session.accountId}`, { limit: 120, windowSec: 60, now: now(deps) })).allowed) return tooMany("rate_limited", 60, sec);
    return json({
      tokens: await listManagementTokens(db, session.accountId, now(deps)),
      scopes: [...MANAGEMENT_SCOPES],
      expiryOptions: [...MANAGEMENT_TOKEN_TTL_DAYS],
      csrf: session.csrf,
    }, 200, sec);
  }
  const p = await readParams(req);
  if (!validateCsrf(p.csrf ?? "", session.csrf)) return json({ error: "bad_csrf" }, 403, cors);

  if (sub === "clients") {
    const res = await createClient(db, {
      ownerId: session.accountId,
      name: p.name ?? "",
      displayName: p.display_name,
      clientType: p.client_type ?? "public",
      redirectUris: splitList(p.redirect_uris),
      allowedScopes: splitList(p.scopes),
      verifiedOnly: asBool(p.verified_only),
      allowOfflineAccess: asBool(p.offline),
    }, { brandOwners: brandOwnerIds(env.BRAND_OWNER_ACCOUNT_IDS) });
    if (!res.ok && res.error === "account_gone") return accountGone(cors);
    if (res.ok) await recordAudit(deps, req, { event: "client.create", accountId: session.accountId, clientId: res.clientId });
    return res.ok ? json(res, 200, { ...cors, ...securityHeaders() }) : json({ error: res.error }, 400, cors);
  }
  if (sub === "clients/delete") {
    const deleted = await deleteClient(db, session.accountId, p.client_id ?? "", now(deps));
    if (deleted) await recordAudit(deps, req, { event: "client.delete", accountId: session.accountId, clientId: p.client_id });
    return json({ ok: deleted }, 200, cors);
  }
  if (sub === "clients/rotate-secret") {
    const r = await rotateSecret(db, session.accountId, p.client_id ?? "");
    if (r.ok) await recordAudit(deps, req, { event: "client.secret_rotate", accountId: session.accountId, clientId: p.client_id });
    return r.ok ? json(r, 200, { ...cors, ...securityHeaders() }) : json({ error: "not_rotatable" }, 400, cors);
  }
  if (sub === "clients/update") {
    const r = await updateClient(db, session.accountId, {
      clientId: p.client_id ?? "",
      redirectUris: p.redirect_uris !== undefined ? splitList(p.redirect_uris) : undefined,
      allowedScopes: p.scopes !== undefined ? splitList(p.scopes) : undefined,
      verifiedOnly: p.verified_only !== undefined ? asBool(p.verified_only) : undefined,
      allowOfflineAccess: p.offline !== undefined ? asBool(p.offline) : undefined,
      displayName: p.display_name,
    }, { brandOwners: brandOwnerIds(env.BRAND_OWNER_ACCOUNT_IDS) });
    if (r.ok) await recordAudit(deps, req, { event: "client.update", accountId: session.accountId, clientId: p.client_id });
    return r.ok ? json({ ok: true }, 200, cors) : json({ error: r.error }, 400, cors);
  }
  if (sub === "tokens") {
    if (!(await checkRateLimit(db, `mgmt-token-create:${session.accountId}`, { limit: 20, windowSec: 3600, now: now(deps) })).allowed) return tooMany("rate_limited", 3600, sec);
    const res = await createManagementTokenRecord(db, session.accountId, {
      name: p.name ?? p.label,
      expiresInDays: p.expires_in_days,
      scopes: p.scopes ?? p.scope,
      now: now(deps),
    });
    if (!res.ok) return res.error === "account_gone" ? accountGone(sec) : json({ error: res.error }, 400, sec);
    await recordAudit(deps, req, { event: "mgmt_token.create", accountId: session.accountId });
    return json({ token: res.token, tokenInfo: res.tokenInfo }, 200, sec);
  }
  if (sub === "tokens/revoke") {
    if (!(await checkRateLimit(db, `mgmt-token-revoke:${session.accountId}`, { limit: 60, windowSec: 3600, now: now(deps) })).allowed) return tooMany("rate_limited", 3600, sec);
    const revoked = await revokeManagementToken(db, session.accountId, p.token_id ?? "");
    if (revoked) await recordAudit(deps, req, { event: "mgmt_token.revoke", accountId: session.accountId });
    return json({ ok: revoked }, 200, sec);
  }
  if (sub === "tokens/revoke-all") {
    if (!(await checkRateLimit(db, `mgmt-token-revoke-all:${session.accountId}`, { limit: 10, windowSec: 3600, now: now(deps) })).allowed) return tooMany("rate_limited", 3600, sec);
    const revoked = await revokeAllManagementTokens(db, session.accountId);
    if (revoked > 0) await recordAudit(deps, req, { event: "mgmt_token.revoke_all", accountId: session.accountId });
    return json({ ok: true, revoked }, 200, sec);
  }
  return json({ error: "not_found" }, 404, cors);
}

/** Run a side-effect off the response path when we have an ExecutionContext
 *  (prod), else just fire it (tests) — never block the response on it. */
function defer(ctx: ExecutionContext | undefined, p: Promise<unknown>): void {
  if (ctx) ctx.waitUntil(p);
  else void Promise.resolve(p).catch(() => {});
}

/** Cheap whoami for the web header + client route guards. Always 200. One
 *  collapsed query validates the session + reads the display fields + live
 *  `verified`; the idle-window roll is fired off the response path. */
async function handleSession(req: Request, env: Env, deps: Deps, cors: Record<string, string>, ctx?: ExecutionContext): Promise<Response> {
  const db = deps.getDb();
  const t = now(deps);
  const rawCookie = parseCookies(req.headers.get("Cookie"))[`__Host-${SESS_COOKIE}`];
  const who = await whoami(db, rawCookie, t);
  if (!who) {
    const headers: Record<string, string> = { ...cors, ...securityHeaders() };
    if (rawCookie) headers["Set-Cookie"] = clearHostCookie(SESS_COOKIE);
    return json({ authenticated: false }, 200, headers);
  }
  defer(ctx, rollIdle(db, who.idHash, t)); // keep-alive write, off the critical path
  return json(
    { authenticated: true, username: who.username ?? who.displayName ?? "you", verified: who.verified },
    200,
    { ...cors, ...securityHeaders() },
  );
}

/** Error code only (never message/args, which may carry data). */
function errCode(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" || typeof c === "number" ? String(c) : "unknown";
}

/** Account self-deletion is off unless ACCOUNT_DELETE_ENABLED is exactly "1" or "true". */
function accountDeleteEnabled(env: Env): boolean {
  return env.ACCOUNT_DELETE_ENABLED === "1" || env.ACCOUNT_DELETE_ENABLED === "true";
}

/** Auth newer than this (seconds) counts as "fresh" for the delete step-up. */
const STEPUP_FRESH_SECONDS = 300;

/**
 * Server-verified fresh authentication for sensitive actions: a recent real login (auth_time is the true login time,
 * kept across rotation and Telegram linking) OR the account's current password, behind the shared `stepup:<accountId>`
 * rate limit. Returns an error Response, or null when fresh.
 */
async function requireFreshAuth(
  req: Request,
  deps: Deps,
  cors: Record<string, string>,
  session: { authTime: number },
  accountId: string,
  info: { hasPassword: boolean },
  password: string,
  failEvent?: "account.delete_stepup_fail",
): Promise<Response | null> {
  const t = now(deps);
  if (t - session.authTime <= STEPUP_FRESH_SECONDS) return null;
  if (!info.hasPassword) return json({ error: "step_up_required", reauth: "telegram" }, 401, cors);
  if (!password) return json({ error: "step_up_required", reauth: "password" }, 401, cors);
  const db = deps.getDb();
  if (!(await stepUpAllowed(db, accountId, t))) return tooMany("rate_limited", 900, cors);
  const v = await verifyAccountPassword(db, accountId, password);
  if (v !== "ok") {
    if (failEvent) await recordAudit(deps, req, { event: failEvent, accountId });
    return json({ error: "wrong_password" }, 403, cors);
  }
  return null;
}

/** Shared per-account bucket for every current-password check (5 attempts / 15 min), taken BEFORE the PBKDF2 work. */
async function stepUpAllowed(db: ReturnType<Deps["getDb"]>, accountId: string, t: number): Promise<boolean> {
  return (await checkRateLimit(db, `stepup:${accountId}`, { limit: 5, windowSec: 900, now: t })).allowed;
}

/** End-user account self-service (session+CSRF authed, owner = the session). Spec R14. */
async function handleAccount(req: Request, env: Env, deps: Deps, cors: Record<string, string>, sub: string, ctx?: ExecutionContext): Promise<Response> {
  // Recovery codes were removed 2026-11-26; answer old open tabs cleanly (before session/CSRF).
  if (sub === "recovery-codes") return json({ error: "gone", message: "Recovery codes were removed. Add a second sign-in method (password and Telegram) instead." }, 410, { ...cors, ...securityHeaders() });
  const db = deps.getDb();
  const cookies = parseCookies(req.headers.get("Cookie"));
  const session = await lookupSession(db, cookies[`__Host-${SESS_COOKIE}`], now(deps), ctx);
  if (!session) return json({ error: "no_session" }, 401, cors);
  const accountId = session.accountId;

  if (sub === "" && req.method === "GET") {
    const detail = await getAccountDetail(db, accountId); // profile + verified + telegram in ONE query
    if (!detail) return json({ error: "not_found" }, 404, cors);
    return json({ ...detail, csrf: session.csrf, deleteEnabled: accountDeleteEnabled(env) }, 200, { ...cors, ...securityHeaders() });
  }
  if (sub === "grants" && req.method === "GET") {
    return json({ grants: await listGrants(db, accountId) }, 200, { ...cors, ...securityHeaders() });
  }

  const p = await readParams(req);
  if (!validateCsrf(p.csrf ?? "", session.csrf)) return json({ error: "bad_csrf" }, 403, cors);

  if (sub === "password") {
    // Same per-account bucket as the step-up: the current-password check must not be an unthrottled oracle.
    if (!(await stepUpAllowed(db, accountId, now(deps)))) return tooMany("rate_limited", 900, cors);
    // Rotate the CURRENT session too: the cookie that was used to change the password may be the stolen one.
    const fresh = await mintSessionIds();
    const r = await changePassword(db, { accountId, currentPassword: p.current_password ?? "", newPassword: p.new_password ?? "", sessionIdHash: await sha256Hex(cookies[`__Host-${SESS_COOKIE}`] ?? ""), newSession: { idHash: fresh.idHash, csrf: fresh.csrf, now: now(deps) }, lifecycle: lifecycleEnabled(env) });
    if (r.error === "account_gone") return json({ error: "account_gone" }, 401, { ...cors, ...securityHeaders(), "Set-Cookie": clearHostCookie(SESS_COOKIE) });
    // Lost a race (someone changed the password first) or the session was revoked meanwhile: nothing was written.
    if (r.error === "conflict") return json({ error: "conflict" }, 409, { ...cors, ...securityHeaders() });
    if (r.error === "no_session") return json({ error: "no_session" }, 401, { ...cors, ...securityHeaders() });
    if (r.ok) {
      await recordAudit(deps, req, { event: "password.change", accountId });
      if (ctx && lifecycleEnabled(env)) ctx.waitUntil(drainOutbox(deps, env, { sub: accountId, limit: 5 })); // fast path; the 5-minute cron is the safety net
    }
    // csrf is additive: an old client that ignores it still sees ok:true.
    return r.ok
      ? json({ ok: true, csrf: fresh.csrf }, 200, { ...cors, ...securityHeaders(), "Set-Cookie": hostCookie(SESS_COOKIE, fresh.rawId, { maxAge: 30 * 24 * 3600 }) })
      : json({ error: r.error }, 400, cors);
  }
  if (sub === "sessions/revoke-all") {
    // No step-up on purpose: this only removes access, so a holder of a stolen session gains nothing and a Telegram-only
    // user with an old session can still evict an attacker. Rate limited per account instead.
    const t = now(deps);
    if (!(await checkRateLimit(db, `revokeall:${accountId}`, { limit: 5, windowSec: 3600, now: t })).allowed) return tooMany("rate_limited", 3600, { ...cors, ...securityHeaders() });
    const fresh = await mintSessionIds();
    const r = await revokeAllForAccount(db, {
      accountId,
      current: { sessionIdHash: await sha256Hex(cookies[`__Host-${SESS_COOKIE}`] ?? ""), newSession: { idHash: fresh.idHash, csrf: fresh.csrf } },
      now: t,
      lifecycle: lifecycleEnabled(env),
      audit: { ipTrunc: truncIp(req.headers.get("CF-Connecting-IP")), uaHash: await uaHash(req.headers.get("User-Agent")) },
    });
    if (!r.ok) return json({ error: "no_session" }, 401, { ...cors, ...securityHeaders() });
    if (ctx && lifecycleEnabled(env)) ctx.waitUntil(drainOutbox(deps, env, { sub: accountId, limit: 5 }));
    return json({ ok: true, csrf: fresh.csrf }, 200, { ...cors, ...securityHeaders(), "Set-Cookie": hostCookie(SESS_COOKIE, fresh.rawId, { maxAge: 30 * 24 * 3600 }) });
  }
  if (sub === "grants/revoke") {
    const revoked = await revokeGrant(db, accountId, p.client_id ?? "", now(deps));
    if (revoked) await recordAudit(deps, req, { event: "consent.revoke", accountId, clientId: p.client_id });
    return json({ ok: true }, 200, cors);
  }
  if (sub === "telegram/unlink") {
    const info = await getAccountInfo(db, accountId);
    if (!info?.hasPassword) return json({ error: "no_password_fallback" }, 409, cors); // refuse → avoid lockout
    // Removing a login method needs fresh authentication (recent login or the current password), like account deletion.
    const stale = await requireFreshAuth(req, deps, cors, session, accountId, info, p.current_password ?? "");
    if (stale) return stale;
    await unlinkTelegram(db, accountId, now(deps));
    await recordAudit(deps, req, { event: "telegram.unlink", accountId });
    return json({ ok: true }, 200, cors);
  }
  if (sub === "delete/start") {
    if (!accountDeleteEnabled(env)) return json({ error: "deletion_unavailable" }, 503, cors); // before any account read or write; no audit row
    const t = now(deps);
    const info = await getAccountInfo(db, accountId);
    if (!info) return json({ error: "not_found" }, 404, cors);
    // Fresh authentication: a recent login (auth_time is the real login time, kept across rotation) OR the current password.
    const stale = await requireFreshAuth(req, deps, cors, session, accountId, info, p.current_password ?? "", "account.delete_stepup_fail");
    if (stale) return stale;
    const rawSession = cookies[`__Host-${SESS_COOKIE}`] ?? "";
    const token = randomId(32);
    const issued = await issueDeleteConfirmation(db, { accountId, sessionIdHash: await sha256Hex(rawSession), tokenHash: await sha256Hex(token), now: t });
    if (!issued) return accountGone(cors);
    return json({ confirm_token: token, expires_in: DELETE_CONFIRM_TTL }, 200, { ...cors, ...securityHeaders() });
  }
  if (sub === "delete") {
    if (!accountDeleteEnabled(env)) return json({ error: "deletion_unavailable" }, 503, cors); // before any account read or write; no audit row
    const info = await getAccountInfo(db, accountId);
    if (!info) return json({ error: "not_found" }, 404, cors);
    const expected = info.username ?? info.displayName ?? "";
    if ((p.confirm ?? "") !== expected) return json({ error: "confirm_mismatch" }, 400, cors);
    const token = p.confirm_token ?? "";
    if (!token) return json({ error: "confirm_invalid" }, 403, cors);
    const confirmation = { tokenHash: await sha256Hex(token), sessionIdHash: await sha256Hex(cookies[`__Host-${SESS_COOKIE}`] ?? ""), now: now(deps) };
    if (await ownsActiveClients(db, accountId)) return json({ error: "owns_active_clients" }, 409, cors);
    // The token is consumed and the account.delete audit row is written INSIDE the delete batch (exists iff the deletion committed).
    const audit = { ipTrunc: truncIp(req.headers.get("CF-Connecting-IP")), uaHash: await uaHash(req.headers.get("User-Agent")) };
    try {
      await deleteAccount(db, accountId, audit, confirmation, lifecycleEnabled(env) ? { now: now(deps) } : undefined);
    } catch (e) {
      console.error("account_delete_failed", errCode(e));
      const constraint = String(errCode(e)).startsWith("SQLITE_CONSTRAINT");
      // A constraint error means THIS batch rolled back (an in-batch guard fired): it never committed, so even if the
      // account is gone (a racing request won) this request did not delete it. Any other error may be a lost response.
      let gone = false;
      try {
        gone = !(await accountExists(db, accountId));
        if (constraint) {
          if (gone || !(await deleteConfirmationUsable(db, accountId, confirmation))) return json({ error: "confirm_invalid" }, 403, cors);
          if (await ownsActiveClients(db, accountId)) return json({ error: "owns_active_clients" }, 409, cors);
          return json({ error: "server_error" }, 500, cors);
        }
        if (!gone && (await ownsActiveClients(db, accountId))) return json({ error: "owns_active_clients" }, 409, cors);
      } catch (e2) {
        console.error("account_delete_probe_failed", errCode(e2));
        return json({ error: "server_error" }, 500, cors);
      }
      if (!gone) return json({ error: "server_error" }, 500, cors); // rolled back: nothing deleted
    }
    // Fast path for the purge event (the account row is gone, so only the outbox row identifies the work).
    if (ctx && lifecycleEnabled(env)) ctx.waitUntil(drainOutbox(deps, env, { sub: accountId, limit: 5 }));
    return json({ ok: true }, 200, { ...cors, "Set-Cookie": clearHostCookie(SESS_COOKIE) });
  }
  return json({ error: "not_found" }, 404, cors);
}

/** Management API for config-as-code IaC (PAT-authed upsert by name). Spec §9. */
async function handleMgmt(req: Request, env: Env, deps: Deps, cors: Record<string, string>): Promise<Response> {
  const sec = { ...cors, ...securityHeaders() };
  if (!(await ipThrottle(req, env, deps, "mgmt", 120, 60))) return tooMany("rate_limited", 60, sec);
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const db = deps.getDb();
  const principal = await authenticateManagementToken(db, token, now(deps));
  if (!principal) return json({ error: "unauthorized" }, 401, { ...sec, "WWW-Authenticate": 'Bearer realm="management"' });
  const rl = await checkRateLimit(db, `mgmt-api:${principal.ownerId}`, { limit: 120, windowSec: 60, now: now(deps) });
  if (!rl.allowed) return tooMany("rate_limited", 60, sec);
  if (!principal.scopes.includes("clients:write")) {
    return json({ error: "insufficient_scope" }, 403, { ...sec, "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="clients:write"' });
  }
  const p = await readParams(req);
  const res = await upsertClientByName(db, principal.ownerId, {
    name: p.name ?? "",
    displayName: p.display_name,
    clientType: p.client_type ?? "public",
    redirectUris: splitList(p.redirect_uris),
    allowedScopes: splitList(p.scopes),
    verifiedOnly: asBool(p.verified_only),
    allowOfflineAccess: asBool(p.offline),
  }, { brandOwners: brandOwnerIds(env.BRAND_OWNER_ACCOUNT_IDS) });
  if (!("error" in res) && (res.created || !res.unchanged)) {
    await recordAudit(deps, req, { event: res.created ? "client.create" : "client.update", accountId: principal.ownerId, clientId: res.clientId });
  }
  if ("error" in res && res.error === "account_gone") return accountGone(sec);
  return "error" in res ? json({ error: res.error }, 400, sec) : json(res, 200, sec);
}

const CACHE_1H = { "Cache-Control": "public, max-age=3600" };
// /jwks + /.well-known/openid-configuration are public documents fetched cross-origin
// by every RP. Serve a PLAIN `Access-Control-Allow-Origin: *` (no credentials, no
// Vary: Origin) instead of reflected-origin CORS, so an edge cache can hold ONE
// copy for all origins without per-origin cache poisoning.
const PUBLIC_CORS = { "Access-Control-Allow-Origin": "*" };

/**
 * Thin DI router (mirrors workers/api). `deps` is injectable so tests pass a
 * fake db + fixed clock; production builds it from env once per request.
 */
/**
 * Journal hook point (the only one in the router): after a request that built a journal record, copy pending journal rows off the response
 * path. Best effort by design: it is never awaited, never throws, and a failure only leaves rows pending for the 5-minute cron.
 */
export async function handle(req: Request, env: Env, deps: Deps, ctx?: ExecutionContext): Promise<Response> {
  const built = journalStmtCount();
  const res = await route(req, env, deps, ctx);
  // Only a request that built a journal record can have committed one (M2): other POSTs cost no Turso query.
  if (ctx && env.JOURNAL_DB && journalStmtCount() !== built) ctx.waitUntil(flushJournal(deps.getDb(), env, undefined, { bumpAttempts: false }));
  return res;
}

async function route(req: Request, env: Env, deps: Deps, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const cors = corsHeaders(req.headers.get("Origin"), env);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  if (url.hostname.endsWith(".alxnko.eu.org")) {
    const newHost = url.hostname.replace(/\.alxnko\.eu\.org$/, ".alxnko.dev");
    const dest = new URL(url.pathname + url.search, `https://${newHost}`);
    return new Response(null, {
      status: 308,
      headers: {
        Location: dest.toString(),
        "Cache-Control": "public, max-age=86400",
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
        ...cors,
      },
    });
  }

  const { pathname } = url;
  const m = req.method;

  if (m === "GET" && (pathname === "/.well-known/security.txt" || pathname === "/security.txt")) {
    return new Response(SECURITY_TXT, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
        ...cors,
      },
    });
  }
  if (m === "GET" && pathname === "/.well-known/openid-configuration") {
    return json(discoveryDoc(env), 200, { ...PUBLIC_CORS, ...CACHE_1H });
  }
  if (m === "GET" && (pathname === "/jwks" || pathname === "/.well-known/jwks.json")) {
    const signing = await getSigning(env);
    return json(signing.jwks, 200, { ...PUBLIC_CORS, ...CACHE_1H });
  }

  // Everything below may touch the DB → ensure the schema once per isolate.
  // In prod (SKIP_MIGRATIONS=1) the tables already exist, so we skip the ~18 DDL
  // round-trips entirely (they'd otherwise slow every cold isolate). Tests leave
  // the flag unset so the schema + seed still run against the in-memory fake.
  if (env.SKIP_MIGRATIONS !== "1") await ensureSchema(deps);
  // Handlers get Deps carrying the ExecutionContext so audit writes can run off the response path.
  const d: Deps = ctx ? { ...deps, ctx } : deps;

  if (pathname === "/authorize/pending" && m === "GET") return handlePending(req, env, d, cors, ctx);
  if (pathname === "/authorize" && (m === "GET" || m === "POST")) return handleAuthorize(req, env, d, cors, ctx);
  if (pathname === "/signup" && m === "POST") return handleSignup(req, env, d, cors);
  if (pathname === "/login" && m === "POST") return handleLogin(req, env, d, cors);
  if (pathname === "/consent" && m === "POST") return handleConsent(req, env, d, cors, ctx);
  if (pathname === "/token" && m === "POST") return handleToken(req, env, d, cors);
  if (pathname === "/token/revoke" && m === "POST") return handleRevoke(req, env, d, cors);
  if (pathname === "/token/introspect" && m === "POST") return handleIntrospect(req, env, d, cors);
  if (pathname === "/lifecycle/subject-status" && m === "POST") return handleSubjectStatus(req, env, d, cors);
  if (pathname === "/lifecycle/session-revocations" && m === "POST") return handleSessionRevocations(req, d, cors);
  if (pathname === "/tg/start" && m === "POST") return handleTgStart(req, env, d, cors, ctx);
  if (pathname === "/internal/tg/confirm" && m === "POST") return handleTgConfirm(req, env, d, cors);
  if (pathname === "/internal/tg/describe" && m === "POST") return handleTgDescribe(req, env, d, cors);
  if (pathname === "/internal/tg/cancel" && m === "POST") return handleTgCancel(req, env, d, cors);
  if (pathname === "/tg/verify" && m === "POST") return handleTgVerify(req, env, d, cors);
  if (pathname === "/tg/status" && m === "GET") return handleTgStatus(req, env, d, cors);
  if (pathname === "/tg/widget" && m === "POST") return handleTgWidget(req, env, d, cors);
  if (pathname.startsWith("/api/dev/") && (m === "GET" || m === "POST")) return handleDev(req, env, d, cors, pathname.slice("/api/dev/".length), ctx);
  if (pathname === "/api/session" && m === "GET") return handleSession(req, env, d, cors, ctx);
  if ((pathname === "/api/account" || pathname.startsWith("/api/account/")) && (m === "GET" || m === "POST")) {
    return handleAccount(req, env, d, cors, pathname === "/api/account" ? "" : pathname.slice("/api/account/".length), ctx);
  }
  if (pathname === "/mgmt/v1/clients" && (m === "PUT" || m === "POST")) return handleMgmt(req, env, d, cors);
  if (pathname === "/userinfo" && (m === "GET" || m === "POST")) return handleUserinfo(req, env, d, cors);
  // Public, unauthenticated avatar proxy: cross-origin <img> loads its current
  // Telegram photo. `ctx` is threaded through Deps so it can edge-cache the bytes.
  // Cap the id length in the pattern itself (account ids are ~37 chars) so a huge
  // path can't be used to bloat the cache key or the DB lookup.
  const av = pathname.match(/^\/avatar\/([A-Za-z0-9_-]{1,64})$/);
  if (av && m === "GET") {
    // Per-IP second line in front of the Bot-API amplification (same shape as /token).
    if (!(await ipThrottle(req, env, d, "avatar", 120, 60))) return tooMany("rate_limited", 60, cors);
    return handleAvatar(req, env, d, av[1]!, cors);
  }
  if ((pathname === "/logout" || pathname === "/session/end") && m === "GET") return handleLogout(req, env, d, cors);

  // A request reaching here matched no API route above. Most UI pages (/account,
  // /verify, …) are served by Cloudflare BEFORE the worker; but the three
  // run_worker_first paths (/login, /signup, /consent) run the WORKER first, so
  // their GET page is reachable ONLY here — and the OIDC flow itself redirects
  // logged-out users to GET /login and consent to GET /consent. So a GET/HEAD must
  // serve the real page asset when one exists; only genuinely-unknown paths fall
  // through to the styled 404. (No collision: every GET API route matched above.)
  if (env.ASSETS) {
    if (m === "GET" || m === "HEAD") {
      const asset = await env.ASSETS.fetch(req);
      if (asset.status !== 404) return asset; // real page (incl. /login, /signup, /consent)
    }
    // Unknown path (or a non-GET) → the styled 404 page (built to /404.html) with a
    // real 404 status. Fetched EXPLICITLY (not env.ASSETS.fetch(req)) so unknown
    // paths render the Astro 404 instead of a bare 404 — WITHOUT
    // assets.not_found_handling, which (given run_worker_first) would shadow every
    // API route before the worker runs.
    const page = await env.ASSETS.fetch(new URL("/404.html", req.url));
    return new Response(page.body, { status: 404, headers: page.headers });
  }
  return json({ error: "not_found" }, 404, cors);
}

// Cache Deps at module scope so the libsql client + the schema-migration promise
// (`schemaReady`) live for the whole isolate, not one request. Previously
// prodDeps(env) ran per request, re-executing the ~18 DDL/seed round-trips to
// Turso on EVERY call (~3s each); now the migration runs at most once per isolate.
let cachedDeps: Deps | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      cachedDeps ??= prodDeps(env);
      return await handle(request, env, cachedDeps, ctx);
    } catch {
      return json({ error: "internal_error" }, 500, corsHeaders(request.headers.get("Origin"), env));
    }
  },
  /**
   * Cron Triggers (wrangler.jsonc `triggers.crons`): the 5-minute lifecycle drain (a no-op while LIFECYCLE_EVENTS is off),
   * otherwise the daily bounded retention sweep.
   */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    cachedDeps ??= prodDeps(env);
    const deps = cachedDeps;
    // The journal backstop runs on every 5-minute tick regardless of LIFECYCLE_EVENTS; its retention rides the daily sweep.
    ctx.waitUntil(controller.cron === LIFECYCLE_CRON ? Promise.all([scheduledLifecycle(deps, env), scheduledJournal(deps, env)]) : Promise.all([scheduledHousekeeping(deps), purgeJournal(env, Math.floor(Date.now() / 1000))]));
  },
};
