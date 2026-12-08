export { verifyLogoutToken, verifySecurityEvent, createJwksSource, LifecycleTokenError, type JwksSource, type LifecycleVerifyOpts, type LifecycleErrorCode, type SecurityEvent } from "./lifecycle";
import { b64urlEncode, b64urlDecode, sha256, assertIdToken } from "@meowerse/auth-shared";

/**
 * `@meowerse/auth` — the relying-party SDK for "Auth with Meowerse" (spec §9).
 * Lets any meowerse project add login with a few lines: build the authorize URL
 * (PKCE + state + nonce), exchange the code, verify the id_token against JWKS,
 * and refresh. Pure WebCrypto + an injectable `fetch` — runs in Workers, Node,
 * and the browser. The mix-up defense (RFC 9207 `iss`) and `nonce` check are
 * mandatory in the verify path.
 */
export interface AuthClientConfig {
  issuer: string; // e.g. https://auth.alxnko.eu.org
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  fetch?: typeof fetch;
  /** How long a fetched JWKS is trusted, in seconds. Must be finite and > 0, otherwise the default 3600 is used (never "forever"). */
  jwksTtlSeconds?: number;
  /** Clock in ms for JWKS cache timing (default Date.now); injectable for tests. */
  nowMs?: () => number;
}

export interface TokenResponse {
  access_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  refresh_token?: string;
  error?: string;
}

export interface AuthTransaction {
  url: string;
  state: string;
  nonce: string;
  codeVerifier: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function randomUrlId(bytes = 32): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Every reason {@link IdTokenError} can carry; `message` equals `code`. */
export type IdTokenErrorCode =
  | "malformed"
  | "malformed-header"
  | "malformed-payload"
  | "alg-not-allowed"
  | "kid-missing"
  | "unknown-kid"
  | "jwks-unavailable"
  | "bad-clock"
  | "bad-signature"
  | "exp-missing"
  | "expired"
  | "not-yet-valid"
  | "iat-in-future"
  | "wrong-token-type"
  | "iss-mismatch"
  | "aud-mismatch"
  | "azp-mismatch"
  | "nonce-required"
  | "nonce-mismatch"
  | "sub-mismatch";

export class IdTokenError extends Error {
  constructor(readonly code: IdTokenErrorCode) {
    super(code);
  }
}

const SKEW_SECONDS = 60;
const FORCED_REFETCH_MIN_MS = 30_000;

export interface AuthClient {
  buildAuthorizationUrl(opts?: { scope?: string; prompt?: string }): Promise<AuthTransaction>;
  exchangeCode(opts: { code: string; codeVerifier: string }): Promise<TokenResponse>;
  refresh(refreshToken: string): Promise<TokenResponse>;
  /** Authorization-callback id_token: the nonce is mandatory and must equal the one sent in the authorization request. */
  verifyIdToken(idToken: string, opts: { nonce: string; now?: number }): Promise<Record<string, unknown>>;
  /**
   * id_token returned by a refresh-token grant (OIDC Core 12.2): the OP issues NO new nonce, so `nonce` must be absent or
   * equal to the ORIGINAL one. Pass `nonce` (and `sub`) from the session that obtained the refresh token. Without an
   * original nonce, any nonce in the token is rejected. Everything else is checked exactly as in verifyIdToken.
   */
  verifyRefreshedIdToken(idToken: string, opts?: { nonce?: string; sub?: string; now?: number }): Promise<Record<string, unknown>>;
  buildLogoutUrl(opts?: { idTokenHint?: string; postLogoutRedirectUri?: string }): string;
}

export function createAuthClient(config: AuthClientConfig): AuthClient {
  const doFetch = config.fetch ?? fetch;
  const issuer = config.issuer.replace(/\/$/, "");
  const nowMs = config.nowMs ?? Date.now;
  const ttlSeconds = config.jwksTtlSeconds;
  const ttlMs = (typeof ttlSeconds === "number" && Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 3600) * 1000;
  let jwksCache: { keys: JsonWebKey[]; fetchedAt: number } | null = null;
  let inflight: Promise<JsonWebKey[]> | null = null;
  let lastForcedAt: number | null = null;

  // Single-flight JWKS load. Fails closed and never stores bad data, so a good
  // previous cache survives an OP outage / garbage response.
  function loadJwks(): Promise<JsonWebKey[]> {
    inflight ??= (async () => {
      await null; // ensure `finally` runs after `inflight` is assigned even if fetch throws synchronously
      try {
        const res = await doFetch(`${issuer}/jwks`);
        if (!res.ok) throw new Error("status");
        const body = (await res.json()) as { keys?: unknown };
        if (!body || !Array.isArray(body.keys)) throw new Error("shape");
        // Keep only usable entries so a junk element can never poison the cache or crash `.find`.
        const keys = (body.keys as unknown[]).filter(
          (k): k is JsonWebKey => !!k && typeof k === "object" && typeof (k as { kid?: unknown }).kid === "string" && typeof (k as { kty?: unknown }).kty === "string",
        );
        if (keys.length === 0) throw new Error("no usable keys");
        jwksCache = { keys, fetchedAt: nowMs() };
        return jwksCache.keys;
      } catch {
        throw new IdTokenError("jwks-unavailable");
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  async function getKey(kid: string): Promise<JsonWebKey> {
    const find = (keys: JsonWebKey[]) => keys.find((k) => (k as { kid?: string }).kid === kid);
    const fresh = jwksCache && nowMs() - jwksCache.fetchedAt < ttlMs;
    const loadedNow = !fresh;
    const hit = find(fresh ? jwksCache!.keys : await loadJwks());
    if (hit) return hit;
    if (loadedNow) throw new IdTokenError("unknown-kid"); // keys were just fetched: a forced refetch cannot help
    // Unknown kid: at most one forced refetch (joining any in-flight one), and
    // at most one new forced fetch per 30s so garbage kids cannot hammer the OP.
    if (!inflight) {
      if (lastForcedAt !== null && nowMs() - lastForcedAt < FORCED_REFETCH_MIN_MS) throw new IdTokenError("unknown-kid");
      lastForcedAt = nowMs();
    }
    const again = find(await loadJwks());
    if (!again) throw new IdTokenError("unknown-kid");
    return again;
  }

  function clockSeconds(override?: number): number {
    const ms = nowMs();
    const now = override ?? Math.floor(ms / 1000);
    if (!Number.isFinite(ms) || typeof now !== "number" || !Number.isFinite(now)) throw new IdTokenError("bad-clock");
    return now;
  }

  async function postToken(body: Record<string, string>): Promise<TokenResponse> {
    const res = await doFetch(`${issuer}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });
    return (await res.json()) as TokenResponse;
  }

  return {
    async buildAuthorizationUrl(opts = {}) {
      const codeVerifier = randomUrlId(32);
      const challenge = b64urlEncode(await sha256(codeVerifier));
      const state = randomUrlId(16);
      const nonce = randomUrlId(16);
      const u = new URL(`${issuer}/authorize`);
      const set = (k: string, v: string) => u.searchParams.set(k, v);
      set("response_type", "code");
      set("client_id", config.clientId);
      set("redirect_uri", config.redirectUri);
      set("scope", opts.scope ?? "openid profile");
      set("state", state);
      set("nonce", nonce);
      set("code_challenge", challenge);
      set("code_challenge_method", "S256");
      if (opts.prompt) set("prompt", opts.prompt);
      return { url: u.toString(), state, nonce, codeVerifier };
    },

    exchangeCode(opts) {
      return postToken({
        grant_type: "authorization_code",
        code: opts.code,
        code_verifier: opts.codeVerifier,
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        ...(config.clientSecret ? { client_secret: config.clientSecret } : {}),
      });
    },

    refresh(refreshToken) {
      return postToken({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: config.clientId,
        ...(config.clientSecret ? { client_secret: config.clientSecret } : {}),
      });
    },

    async verifyIdToken(idToken, opts) {
      if (typeof opts?.nonce !== "string" || opts.nonce === "") throw new IdTokenError("nonce-required");
      return verifyEs256(idToken, getKey, { iss: issuer, aud: config.clientId, nonce: opts.nonce, now: clockSeconds(opts.now) });
    },

    async verifyRefreshedIdToken(idToken, opts = {}) {
      const original = opts.nonce === "" ? undefined : opts.nonce;
      const claims = await verifyEs256(idToken, getKey, { iss: issuer, aud: config.clientId, nonce: original, refreshed: true, now: clockSeconds(opts.now) });
      if (opts.sub !== undefined && claims.sub !== opts.sub) throw new IdTokenError("sub-mismatch");
      return claims;
    },

    buildLogoutUrl(opts = {}) {
      const u = new URL(`${issuer}/logout`);
      if (opts.idTokenHint) u.searchParams.set("id_token_hint", opts.idTokenHint);
      if (opts.postLogoutRedirectUri) u.searchParams.set("post_logout_redirect_uri", opts.postLogoutRedirectUri);
      return u.toString();
    },
  };
}

async function verifyEs256(
  token: string,
  getKey: (kid: string) => Promise<JsonWebKey>,
  opts: { iss: string; aud: string; nonce?: string; refreshed?: boolean; now: number },
): Promise<Record<string, unknown>> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new IdTokenError("malformed");
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(dec.decode(b64urlDecode(h)));
  } catch {
    throw new IdTokenError("malformed-header");
  }
  if (!header || typeof header !== "object") throw new IdTokenError("malformed-header");
  if (header.alg !== "ES256") throw new IdTokenError("alg-not-allowed");
  if (typeof header.kid !== "string") throw new IdTokenError("kid-missing");
  const jwk = await getKey(header.kid);
  let ok: boolean;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, b64urlDecode(s) as BufferSource, enc.encode(`${h}.${p}`));
  } catch {
    throw new IdTokenError("bad-signature");
  }
  if (!ok) throw new IdTokenError("bad-signature");
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(dec.decode(b64urlDecode(p)));
  } catch {
    throw new IdTokenError("malformed-payload");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new IdTokenError("malformed-payload");
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const now = opts.now;
  if (!num(payload.exp)) throw new IdTokenError("exp-missing");
  if (now > payload.exp + SKEW_SECONDS) throw new IdTokenError("expired");
  if (payload.nbf !== undefined && (!num(payload.nbf) || now + SKEW_SECONDS < payload.nbf)) throw new IdTokenError("not-yet-valid");
  if (payload.iat !== undefined && (!num(payload.iat) || payload.iat > now + SKEW_SECONDS)) throw new IdTokenError("iat-in-future");
  // Allow-list shared with the server: only typ "JWT" + token_use "id" is an id_token.
  if (!assertIdToken(header, payload) || "events" in payload) throw new IdTokenError("wrong-token-type"); // `events` marks a lifecycle token (logout / SET)
  if (payload.iss !== opts.iss) throw new IdTokenError("iss-mismatch");
  const aud = payload.aud;
  if (!(aud === opts.aud || (Array.isArray(aud) && aud.includes(opts.aud)))) throw new IdTokenError("aud-mismatch");
  if ((Array.isArray(aud) && aud.length > 1 && payload.azp !== opts.aud) || (payload.azp !== undefined && payload.azp !== opts.aud)) {
    throw new IdTokenError("azp-mismatch");
  }
  // Refresh (OIDC Core 12.2): the OP issues no nonce, so absent is fine; a present one must be the original.
  if (opts.refreshed ? payload.nonce !== undefined && payload.nonce !== opts.nonce : payload.nonce !== opts.nonce) throw new IdTokenError("nonce-mismatch");
  return payload;
}

/**
 * Config-as-code IaC (spec §9): declare a client in `auth.config.ts` and apply
 * it with {@link provision} (idempotent upsert via the Management API), so a new
 * project wires up auth without clicking the dashboard.
 */
export interface AuthClientManifest {
  name: string;
  displayName?: string;
  clientType?: "public" | "confidential";
  redirectUris: string[];
  postLogoutRedirectUris?: string[];
  scopes?: string[];
  verifiedOnly?: boolean;
  allowOfflineAccess?: boolean;
}

export function defineAuthClient(m: AuthClientManifest): AuthClientManifest {
  return m;
}

export interface ProvisionResult {
  created?: boolean;
  unchanged?: boolean;
  clientId?: string;
  clientSecret?: string;
  error?: string;
}

export async function provision(
  m: AuthClientManifest,
  opts: { issuer: string; managementToken: string; fetch?: typeof fetch },
): Promise<ProvisionResult> {
  const doFetch = opts.fetch ?? fetch;
  const res = await doFetch(`${opts.issuer.replace(/\/$/, "")}/mgmt/v1/clients`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.managementToken}` },
    body: JSON.stringify({
      name: m.name,
      display_name: m.displayName,
      client_type: m.clientType ?? "public",
      redirect_uris: m.redirectUris.join(" "),
      scopes: (m.scopes ?? []).join(" "),
      verified_only: m.verifiedOnly ? "true" : "false",
      offline: m.allowOfflineAccess ? "true" : "false",
    }),
  });
  return (await res.json()) as ProvisionResult;
}
