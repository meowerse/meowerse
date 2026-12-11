/**
 * Runtime environment bindings. DATABASE_URL, DATABASE_AUTH_TOKEN and
 * AUTH_SIGNING_KEYS are Worker SECRETS (set via `wrangler secret put`); the rest
 * are plain vars with safe defaults baked into wrangler.jsonc.
 */
export interface Env {
  CORS_ORIGINS?: string;
  ISSUER?: string;
  WEB_ORIGIN?: string;
  RESOURCE_AUD?: string;
  DATABASE_URL?: string;
  DATABASE_AUTH_TOKEN?: string;
  AUTH_SIGNING_KEYS?: string;
  STATE_SECRET?: string;
  /** "1" = local dev/test: allows loopback/.local Origins and the STATE_SECRET fallback. Never set in production. */
  AUTH_DEV?: string;
  /** Comma-separated account ids exempt from the reserved-brand client-name check (acct_system always is). Empty/unset = none. */
  BRAND_OWNER_ACCOUNT_IDS?: string;
  BOT_USERNAME?: string;
  TELEGRAM_BOT_TOKEN?: string;
  INTERNAL_HMAC_KEY?: string;
  WRITE_BUDGET_PER_MIN?: string;
  SKIP_MIGRATIONS?: string;
  /** "1"/"true" enables POST /api/account/delete; anything else/unset ⇒ 503 deletion_unavailable. */
  ACCOUNT_DELETE_ENABLED?: string;
  /**
   * "1"/"true" turns the account-lifecycle outbox ON (enqueue in the revoking batches, signed delivery, alerts).
   * Anything else/unset = OFF: no enqueue, no drain, no outbox alerts, pending rows untouched. Ships "0".
   */
  LIFECYCLE_EVENTS?: string;
  /** Comma list of hosts a lifecycle recipient URI may point at (https only): the SSRF guard against a bad DB row. */
  LIFECYCLE_RECIPIENT_HOSTS?: string;
  /** Telegram chat id for ops alerts (sent with TELEGRAM_BOT_TOKEN). Empty/unset = alerts are log-only. */
  OPS_ALERT_CHAT_ID?: string;
  /** Cloudflare Turnstile secret (bot protection on /signup + /login). Unset ⇒ disabled. */
  TURNSTILE_SECRET_KEY?: string;
  /** Static-assets binding (the Astro auth UI). Cloudflare serves matching assets
   *  before the worker; the router hands unmatched paths here so page routes + the
   *  Astro 404 render. Unbound in tests ⇒ the handler falls back to the JSON 404. */
  ASSETS?: Fetcher;
  /** Security journal (D1 `meowerse-auth-journal`), bound ONLY to this Worker. Unbound/unset: records stay pending in Auth's DB, an alert fires, handlers are unaffected. */
  JOURNAL_DB?: D1Database;
  /** Worker SECRET `<kid>:<base64url 32 bytes>`: AES-256-GCM key of the security journal. Never in .env or the repo. */
  JOURNAL_KEY?: string;
}

/**
 * Minimal libsql client surface the worker depends on. Declaring our own
 * structural type (instead of importing @libsql/client's) lets tests inject a
 * tiny fake without pulling the real driver into the test runtime. Mirrors
 * workers/api, plus `rowsAffected` for single-use UPDATE/DELETE consume checks.
 */
export interface DbClient {
  execute(stmt: string | { sql: string; args: unknown[] }): Promise<{
    rows: Record<string, unknown>[];
    rowsAffected?: number;
    lastInsertRowid?: bigint | number;
  }>;
  /**
   * Run several statements in ONE round-trip (libsql runs them as a transaction).
   * Used only where the writes are known up front and are NOT a read-decide-write
   * CAS (batching a CAS would double-spend). The real @libsql client provides
   * this; the test fakes implement it as a sequential `execute` loop.
   */
  batch(stmts: (string | { sql: string; args: unknown[] })[], mode?: "write" | "read" | "deferred"): Promise<{
    rows: Record<string, unknown>[];
    rowsAffected?: number;
    lastInsertRowid?: bigint | number;
  }[]>;
}

export interface AccountRow {
  id: string;
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
  verified: number;
  identity_epoch: number;
  token_version: number;
}

export interface OAuthClientRow {
  client_id: string;
  name: string;
  owner_account_id: string;
  client_type: "public" | "confidential";
  display_name: string | null;
  logo_url: string | null;
  allowed_scopes: string;
  verified_only: number;
  first_party: number;
  status: "active" | "disabled";
}

export interface SessionRow {
  id_hash: string;
  account_id: string;
  auth_time: number;
  amr: string | null;
  csrf_token: string;
  idle_expires_at: number;
  absolute_expires_at: number;
  revoked_at: string | null;
}

export interface ConsentRow {
  account_id: string;
  client_id: string;
  scope_set_max: string;
  approved_scope_snapshot: string;
}

export interface OAuthCodeRow {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  nonce: string | null;
  code_challenge: string;
  code_challenge_method: string;
  account_id: string;
  session_id_hash: string;
  auth_time: number;
  jti_family: string;
  expires_at: number;
}
