/**
 * Account-lifecycle token formats (WP3 spec §2): OIDC Back-Channel Logout tokens and RFC 8417 / RISC security
 * event tokens (SETs). Shared by the sender (auth worker) and the receivers (`@meowerse/auth` validators).
 * Every class has its own `typ` and carries no `token_use`, so an ID token, an access token and each lifecycle
 * token can never be presented as one another (spec I3).
 */
export const LIFECYCLE_TYP = { LOGOUT: "logout+jwt", SET: "secevent+jwt" } as const;
export const EVT = {
  BCL: "http://schemas.openid.net/event/backchannel-logout",
  PURGED: "https://schemas.openid.net/secevent/risc/event-type/account-purged",
  VERIFY: "https://schemas.openid.net/secevent/ssf/event-type/verification",
} as const;
/** Signer: exp - iat at signing, seconds. */
export const LIFECYCLE_TOKEN_TTL = 120;
/** Validator: reject exp - iat above this. */
export const LIFECYCLE_MAX_LIFETIME = 300;
export const LIFECYCLE_SKEW = 60;
export const EVENT_ID_RE = /^evt_[0-9a-f]{32}$/;
export const SUB_RE = /^acct_[A-Za-z0-9_-]{6,64}$/;
