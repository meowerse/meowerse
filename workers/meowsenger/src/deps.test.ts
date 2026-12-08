import { describe, it, expect } from "vitest";
import { prodDeps, jwksCachingFetch } from "./deps";
import type { Env } from "./types";

// Minimal fake D1Database: prodDeps only needs d1Client(env.DB) to construct an
// adapter (it does not touch the DB until a query runs), so an empty object with
// the right shape is enough to exercise the memoization + factory wiring.
const fakeD1 = {} as unknown as D1Database;

const env = {
  DB: fakeD1,
  OIDC_ISSUER: "https://auth-api.alxnko.eu.org",
  OIDC_CLIENT_ID: "cid",
  OIDC_CLIENT_SECRET: "secret",
  OIDC_REDIRECT_URI: "https://meowsenger-api.alxnko.eu.org/auth/callback",
} as Env;

describe("prodDeps", () => {
  it("memoizes getDb() (same instance on repeat calls)", () => {
    const deps = prodDeps(env);
    expect(deps.getDb()).toBe(deps.getDb());
  });
  it("memoizes auth() (same instance on repeat calls)", () => {
    const deps = prodDeps(env);
    expect(deps.auth()).toBe(deps.auth());
  });
  it("auth clients are per request (no shared in-flight promise)", () => {
    expect(prodDeps(env).auth()).not.toBe(prodDeps(env).auth());
  });
  it("jwksCachingFetch serves the last good JWKS within the TTL, refetches after it, never caches junk or other URLs", async () => {
    let t = 0, calls = 0, body = JSON.stringify({ keys: [{ kid: "a", kty: "EC" }] });
    const f = jwksCachingFetch((async () => { calls++; return new Response(body); }) as unknown as typeof fetch, () => t);
    const u = "https://iss/jwks";
    expect(await (await f(u)).text()).toBe(body);
    expect(await (await f(u)).text()).toBe(body);
    expect(calls).toBe(1);
    t = 61_000; await f(u);
    expect(calls).toBe(2);
    await f("https://iss/token"); await f("https://iss/token");
    expect(calls).toBe(4);
    body = "<html>"; t = 200_000; await f(u); await f(u);
    expect(calls).toBe(6); // junk was not cached
  });
  it("newId() returns a non-empty base64url string", () => {
    const id = prodDeps(env).newId();
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
  });
  it("now() returns a number (epoch ms)", () => {
    const t = prodDeps(env).now();
    expect(typeof t).toBe("number");
    expect(t).toBeGreaterThan(0);
  });
});
