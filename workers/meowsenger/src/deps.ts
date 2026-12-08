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

// One AuthClient per isolate (it owns the JWKS cache + single-flight), keyed by the env
// values it is built from: bindings arrive per request, but they are constant for an isolate,
// and a changed value (rotated secret, other issuer) gets a fresh client.
let shared: { key: string; client: AuthClient } | undefined;
function sharedAuth(env: Env): AuthClient {
  const key = JSON.stringify([env.OIDC_ISSUER, env.OIDC_CLIENT_ID, env.OIDC_CLIENT_SECRET, env.OIDC_REDIRECT_URI]);
  if (shared?.key !== key) {
    shared = {
      key,
      client: createAuthClient({
        issuer: env.OIDC_ISSUER!,
        clientId: env.OIDC_CLIENT_ID!,
        clientSecret: env.OIDC_CLIENT_SECRET,
        redirectUri: env.OIDC_REDIRECT_URI!,
      }),
    };
  }
  return shared.client;
}

export function prodDeps(env: Env): Deps {
  let db: DbClient | undefined;
  return {
    getDb: () => (db ??= d1Client(env.DB)),
    auth: () => sharedAuth(env),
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
