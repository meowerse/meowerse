import type { DbClient, Env } from "./types";
import { d1Client } from "./db";
import { createAuthClient, type AuthClient } from "@meowerse/auth";

export interface Deps {
  getDb(): DbClient;
  auth(): AuthClient;
  fetchFn: typeof fetch;
  now(): number;
  newId(): string;
}

// Cross-request JWKS reuse WITHOUT sharing a promise: the SDK client (and its single-flight
// in-flight fetch) is built per request, because a promise started in one request must not be
// awaited from another (workerd: "Cannot perform I/O on behalf of a different request"). Only
// plain data is module-scope: the last good JWKS body, served for JWKS_TTL_MS (<= the SDK's own
// 30 s forced-refetch guard x2, so a key rotation is picked up within a minute).
const JWKS_TTL_MS = 60_000;
export function jwksCachingFetch(inner: typeof fetch, now: () => number = Date.now): typeof fetch {
  let cached: { url: string; body: string; at: number } | undefined;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const isJwks = url.endsWith("/jwks") && (init?.method ?? "GET") === "GET";
    if (isJwks && cached?.url === url && now() - cached.at < JWKS_TTL_MS) {
      return new Response(cached.body, { status: 200, headers: { "content-type": "application/json", "Cache-Control": "no-store" } });
    }
    const res = await inner(input, init);
    if (isJwks && res.ok) {
      const body = await res.clone().text();
      try { if (Array.isArray((JSON.parse(body) as { keys?: unknown }).keys)) cached = { url, body, at: now() }; } catch { /* never cache junk */ }
    }
    return res;
  }) as typeof fetch;
}
const sharedJwksFetch = jwksCachingFetch((i, n) => fetch(i, n));

export function prodDeps(env: Env): Deps {
  let db: DbClient | undefined;
  let ac: AuthClient | undefined;
  return {
    getDb: () => (db ??= d1Client(env.DB)),
    auth: () =>
      (ac ??= createAuthClient({
        issuer: env.OIDC_ISSUER!,
        clientId: env.OIDC_CLIENT_ID!,
        clientSecret: env.OIDC_CLIENT_SECRET,
        redirectUri: env.OIDC_REDIRECT_URI!,
        fetch: sharedJwksFetch,
      })),
    // Bind to globalThis: workerd throws "Illegal invocation" if `fetch` is
    // called as a method (deps.fetchFn(...)) with `this` !== the global.
    fetchFn: fetch.bind(globalThis),
    now: () => Date.now(),
    newId: () => b64url(crypto.getRandomValues(new Uint8Array(32))),
  };
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
