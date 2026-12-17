# @meowerse/auth

The relying-party SDK for **Auth with Meowerse** — add "continue with meowerse"
to any project in a few lines. Standard OpenID Connect: authorization-code flow
with mandatory PKCE (S256), ES256-signed tokens, refresh-token rotation, and the
RFC 9207 `iss` mix-up defense baked into the verify path.

Pure WebCrypto + an injectable `fetch`, so it runs in **Cloudflare Workers, Node,
and the browser** with no dependencies beyond `@meowerse/auth-shared`.

> Full walkthrough with copy-paste samples: **https://auth.alxnko.eu.org/docs**

## Install

```
bun add @meowerse/auth
```

## Log a user in

```ts
import { createAuthClient } from "@meowerse/auth";

const auth = createAuthClient({
  issuer: "https://auth.alxnko.eu.org",
  clientId: "your_client_id",
  redirectUri: "https://yourapp.example/callback",
  // clientSecret: process.env.CLIENT_SECRET  // confidential clients only
});

// 1. start login — PKCE + state + nonce are generated for you
const tx = await auth.buildAuthorizationUrl({ scope: "openid profile verified offline_access" });
// persist tx.state, tx.nonce, tx.codeVerifier, then redirect to tx.url

// 2. on your redirect_uri: verify state, redeem the code, verify the id_token
const tokens = await auth.exchangeCode({ code, codeVerifier });
const claims = await auth.verifyIdToken(tokens.id_token, { nonce });
const userId = claims.sub;

// 3. read profile / telegram / verified claims
const profile = await fetch("https://auth.alxnko.eu.org/userinfo", {
  headers: { Authorization: "Bearer " + tokens.access_token },
}).then((r) => r.json());

// 4. later — refresh (needs the offline_access scope)
const next = await auth.refresh(tokens.refresh_token);

// 5. log out (post-logout URI must be a registered redirect_uri)
location.href = auth.buildLogoutUrl({
  idTokenHint: tokens.id_token,
  postLogoutRedirectUri: "https://yourapp.example/",
});
```

## Verifying the id_token

`verifyIdToken(idToken, { nonce })` — `nonce` (the one from `buildAuthorizationUrl`)
is **required**; omitting it throws `IdTokenError("nonce-required")`. It pins
`alg` to ES256, checks the signature before reading claims, and requires:
`kid` header, matching `iss`, `aud` (string or array containing your client id;
multi-audience tokens need `azp` = your client id), numeric `exp` (60s skew),
`nbf`/`iat` not in the future (60s skew), `nonce` equal, and rejects access
tokens (`typ: at+jwt` / `token_use: access`).

Failures throw `IdTokenError` whose `code` (type `IdTokenErrorCode`, equal to
`message`) is one of: `malformed`, `malformed-header`, `malformed-payload`,
`alg-not-allowed`, `kid-missing`, `unknown-kid`, `jwks-unavailable`,
`bad-signature`, `exp-missing`, `expired`, `not-yet-valid`, `iat-in-future`,
`wrong-token-type`, `iss-mismatch`, `aud-mismatch`, `azp-mismatch`,
`nonce-required`, `nonce-mismatch`.

`id_token`s returned by the refresh grant carry no `nonce` (OIDC Core 12.2), so
`verifyIdToken` rejects them. Use `verifyRefreshedIdToken(idToken, { nonce?, sub? })`:
everything else is checked exactly as above; pass the ORIGINAL `nonce` of the login
that produced the refresh token (a token that carries a different nonce, or any nonce
when you pass none, is rejected) and the `sub` of that login (`sub-mismatch`).

The JWKS is cached for `jwksTtlSeconds` (finite and > 0, otherwise the default
3600 is used; Infinity does not mean forever). Only entries with a string `kid`
and `kty` are kept; a body with no usable keys is `jwks-unavailable`. An unknown `kid` triggers
one shared refetch (at most one forced refetch per 30s); a failing JWKS endpoint
fails closed with `jwks-unavailable` and never replaces a good cache.

## Lifecycle events (back-channel logout, account purge)

When Auth ends sessions (password change, sign out everywhere) or deletes an account it
POSTs a signed token to the endpoints a first-party relying party registered. Verify it
with the SDK; the three token kinds are separated by their `typ` header, so an id_token,
a logout token and a security event can never stand in for each other:

```ts
import { verifyLogoutToken, verifySecurityEvent, createJwksSource } from "@meowerse/auth";
const jwks = createJwksSource("https://auth.alxnko.eu.org"); // 600s TTL, one refetch per 60s on an unknown kid
// POST application/x-www-form-urlencoded logout_token=...  (OIDC Back-Channel Logout 1.0)
const { sub, jti } = await verifyLogoutToken(form.get("logout_token"), { issuer, clientId, jwks });
// POST application/secevent+jwt  (RFC 8417; RISC account-purged, and the endpoint verification event)
const ev = await verifySecurityEvent(body, { issuer, clientId, jwks });
```

Both throw `LifecycleTokenError` (`code`: `invalid_request`, `invalid_key`, `invalid_issuer`,
`invalid_audience`; answer the sender with RFC 8935 `400 {"err": code}`). Deliveries are
at-least-once: de-duplicate on `jti` and make the effect idempotent. Events are only sent
while the operator has enabled them for your client.

## Scopes

| scope | grants |
|---|---|
| `openid` | `sub` — stable user id (required) |
| `profile` | `preferred_username`, `name`, `picture` |
| `telegram` | `telegram_id`, `telegram_username` |
| `verified` | `verified` — whether the user linked Telegram |
| `offline_access` | issues a `refresh_token` |

## Config-as-code

Provision a client from a manifest instead of the dashboard (idempotent upsert
by name via a management token you create under `/account#management-tokens`):

```ts
import { defineAuthClient, provision } from "@meowerse/auth";

const manifest = defineAuthClient({
  name: "yourapp",
  clientType: "confidential",
  redirectUris: ["https://yourapp.example/callback"],
  scopes: ["openid", "profile", "verified"],
  allowOfflineAccess: true,
});

const result = await provision(manifest, {
  issuer: "https://auth.alxnko.eu.org",
  managementToken: process.env.MEOWERSE_MGMT_TOKEN,
});
// result.clientId + result.clientSecret (shown once)
```

## Generic OIDC clients

Not on a JS stack? Any RFC-compliant OIDC client works — point it at the
discovery document and it self-configures:

```
https://auth.alxnko.eu.org/.well-known/openid-configuration
```

Requirements: `response_type=code` with PKCE `S256`, id_token alg `ES256`
verified against the JWKS, and the `offline_access` scope for refresh tokens.
