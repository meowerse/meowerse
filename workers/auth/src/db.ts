import { createClient } from "@libsql/client/web";
import type { DbClient, Env } from "./types";

/**
 * The full slice-1 schema (spec §4). Additive `CREATE … IF NOT EXISTS`, so
 * re-running is a no-op. Tables that only get written from later slices
 * (telegram_links, refresh_tokens, login_tickets, …) are created now so the
 * shape is stable and migrations stay strictly additive. Every statement is one
 * `execute` call; ensureSchema runs them once per isolate.
 */
export const SCHEMA: string[] = [
  // --- Identity ---
  `CREATE TABLE IF NOT EXISTS accounts (
    id           TEXT PRIMARY KEY,
    username     TEXT UNIQUE,
    display_name TEXT, avatar_url TEXT,
    verified     INTEGER NOT NULL DEFAULT 0,
    identity_epoch INTEGER NOT NULL DEFAULT 0,
    token_version  INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS password_credentials (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    phc        TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS telegram_links (
    telegram_id       INTEGER PRIMARY KEY,
    account_id        TEXT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
    telegram_username TEXT, display_name TEXT, avatar_url TEXT,
    linked_at TEXT DEFAULT (datetime('now')), updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS recovery_codes (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    used_at    TEXT, PRIMARY KEY (account_id, code_hash)
  )`,
  // --- Sessions ---
  `CREATE TABLE IF NOT EXISTS sessions (
    id_hash    TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    auth_time  INTEGER NOT NULL,
    amr        TEXT,
    csrf_token TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen  TEXT NOT NULL DEFAULT (datetime('now')),
    idle_expires_at     INTEGER NOT NULL,
    absolute_expires_at INTEGER NOT NULL,
    revoked_at TEXT
  )`,
  // --- Authorization request object (state preservation) ---
  `CREATE TABLE IF NOT EXISTS login_requests (
    rid            TEXT PRIMARY KEY,
    owner_hash     TEXT NOT NULL,
    client_id      TEXT NOT NULL, redirect_uri TEXT NOT NULL, scope TEXT NOT NULL,
    state TEXT, nonce TEXT, code_challenge TEXT NOT NULL, code_challenge_method TEXT NOT NULL DEFAULT 'S256',
    prompt TEXT, max_age INTEGER, login_hint TEXT,
    account_id TEXT,
    step       TEXT NOT NULL DEFAULT 'awaiting_login',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at INTEGER NOT NULL, consumed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_login_requests_exp ON login_requests(expires_at)`,
  // --- Authorization codes ---
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash  TEXT PRIMARY KEY,
    client_id  TEXT NOT NULL, redirect_uri TEXT NOT NULL, scope TEXT NOT NULL,
    nonce TEXT, code_challenge TEXT NOT NULL, code_challenge_method TEXT NOT NULL,
    account_id TEXT NOT NULL, session_id_hash TEXT NOT NULL, auth_time INTEGER NOT NULL,
    jti_family TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), expires_at INTEGER NOT NULL,
    consumed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_codes_exp ON oauth_codes(expires_at)`,
  // logout resolves the token families minted from a session (oauth_codes.session_id_hash -> jti_family).
  `CREATE INDEX IF NOT EXISTS idx_oauth_codes_session ON oauth_codes(session_id_hash)`,
  // --- Token revocation index + refresh (refresh = slice 2) ---
  `CREATE TABLE IF NOT EXISTS access_tokens (
    jti TEXT PRIMARY KEY, account_id TEXT NOT NULL, client_id TEXT NOT NULL,
    scope TEXT NOT NULL, family_id TEXT NOT NULL,
    issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at TEXT
  )`,
  // family revoke (replay/reuse) + per-user-per-client revoke (revokeGrant) both
  // scan these columns; without an index they were full table scans.
  `CREATE INDEX IF NOT EXISTS idx_access_family ON access_tokens(family_id)`,
  `CREATE INDEX IF NOT EXISTS idx_access_acct_client ON access_tokens(account_id, client_id)`,
  `CREATE TABLE IF NOT EXISTS refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    family_id  TEXT NOT NULL, client_id TEXT NOT NULL, account_id TEXT NOT NULL, scope TEXT NOT NULL,
    prev_id TEXT, used_at TEXT,
    -- deliberate revocation (logout, sign-out-everywhere, RFC 7009): a later presentation is a plain invalid_grant, never reuse
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    idle_expires_at INTEGER NOT NULL, absolute_expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens(family_id)`,
  `CREATE INDEX IF NOT EXISTS idx_refresh_acct_client ON refresh_tokens(account_id, client_id)`,
  // housekeeping retention sweep (absolute expiry + grace)
  `CREATE INDEX IF NOT EXISTS idx_refresh_abs ON refresh_tokens(absolute_expires_at)`,
  // --- Clients / consent ---
  `CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id    TEXT PRIMARY KEY,
    name         TEXT UNIQUE NOT NULL,
    owner_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    client_type  TEXT NOT NULL CHECK(client_type IN ('public','confidential')),
    display_name TEXT, logo_url TEXT, homepage_url TEXT, privacy_policy_url TEXT, description TEXT,
    allowed_scopes TEXT NOT NULL,
    allow_offline_access INTEGER NOT NULL DEFAULT 0,
    verified_only INTEGER NOT NULL DEFAULT 0,
    first_party   INTEGER NOT NULL DEFAULT 0,
    status        TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
    rate_limit_per_min INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT, deleted_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_client_redirect_uris (
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    PRIMARY KEY (client_id, redirect_uri)
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_client_secrets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    secret_phc TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), not_after TEXT
  )`,
  // authenticateClient looks secrets up by client_id on every confidential /token.
  `CREATE INDEX IF NOT EXISTS idx_client_secrets_client ON oauth_client_secrets(client_id)`,
  `CREATE TABLE IF NOT EXISTS consents (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    client_id  TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    scope_set_max TEXT NOT NULL,
    approved_scope_snapshot TEXT NOT NULL,
    granted_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT,
    PRIMARY KEY (account_id, client_id)
  )`,
  `CREATE TABLE IF NOT EXISTS management_tokens (
    token_hash TEXT PRIMARY KEY, owner_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    label TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), revoked_at TEXT,
    id TEXT, scopes TEXT NOT NULL DEFAULT '["clients:write"]',
    expires_at INTEGER, last_used_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_mgmt_tokens_id ON management_tokens(id)`,
  `CREATE INDEX IF NOT EXISTS idx_mgmt_tokens_owner ON management_tokens(owner_account_id, revoked_at)`,
  // Old workers during rollout/rollback insert rows without id; assign a public id so unique NULLs never collide.
  `CREATE TRIGGER IF NOT EXISTS trg_mgmt_tokens_id
    AFTER INSERT ON management_tokens
    WHEN NEW.id IS NULL
    BEGIN
      UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE token_hash = NEW.token_hash;
    END`,
  // --- Telegram ticket (slice 2) ---
  `CREATE TABLE IF NOT EXISTS login_tickets (
    ticket_id  TEXT PRIMARY KEY, nonce_hash TEXT NOT NULL,
    owner_hash TEXT NOT NULL,
    kind   TEXT NOT NULL CHECK(kind IN ('SIGNIN_OR_SIGNUP','VERIFY_EXISTING','RESET_APPROVAL')),
    status TEXT NOT NULL DEFAULT 'pending',
    account_id TEXT,
    rid TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), expires_at INTEGER NOT NULL
  )`,
  // Per-ticket Telegram sign-in state: coarse context shown to the Telegram user, and (after the bot confirm) the
  // HASH of the one-time code + attempt counter + the confirming identity until the owning browser proves the code.
  `CREATE TABLE IF NOT EXISTS login_ticket_ctx (
    ticket_id TEXT PRIMARY KEY, country TEXT, browser TEXT, os TEXT,
    created_at INTEGER NOT NULL,
    code_hash TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    tg_id TEXT, tg_username TEXT, tg_display TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tickets_status ON login_tickets(status, expires_at)`,
  // findPendingTicketByNonce (the internal bot confirm) resolves a ticket by nonce_hash.
  `CREATE INDEX IF NOT EXISTS idx_tickets_nonce ON login_tickets(nonce_hash)`,
  // --- Abuse counters / audit ---
  `CREATE TABLE IF NOT EXISTS rate_limits (
    bucket TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL, last_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL DEFAULT (datetime('now')),
    -- event MUST stay NOT NULL: deleteAccount's in-batch active-client guard relies on the constraint failing.
    event TEXT NOT NULL, account_id TEXT, client_id TEXT, ip_trunc TEXT, ua_hash TEXT
  )`,
  // Retention prune (ts range scan) + per-account audit lookups.
  `CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_account ON audit_log(account_id, ts)`,
  // Single-use, session-bound, 5-minute step-up confirmation for account self-deletion (only the token's SHA-256 is stored).
  `CREATE TABLE IF NOT EXISTS account_delete_confirmations (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    session_id_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_delete_confirm_account ON account_delete_confirmations(account_id)`,
  // --- Account lifecycle events (WP3 spec §4.1). Written only while LIFECYCLE_EVENTS is on. ---
  `CREATE TABLE IF NOT EXISTS lifecycle_recipients (
    client_id    TEXT PRIMARY KEY REFERENCES oauth_clients(client_id),
    logout_uri   TEXT,
    events_uri   TEXT,
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','disabled')),
    verify_state TEXT,
    verified_at  INTEGER,
    created_at   INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS lifecycle_outbox (
    event_id        TEXT PRIMARY KEY,
    recipient       TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('logout','purge','verify')),
    sub             TEXT NOT NULL,
    toe             INTEGER NOT NULL,
    state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','dead','resolved')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    deadline_at     INTEGER NOT NULL,
    lease_owner     TEXT,
    lease_until     INTEGER,
    last_status     INTEGER,
    last_error      TEXT,
    alerted_at      INTEGER,
    escalated_at    INTEGER,
    created_at      INTEGER NOT NULL,
    delivered_at    INTEGER,
    CHECK ((kind = 'verify' AND sub = '') OR (kind <> 'verify' AND sub LIKE 'acct\\_%' ESCAPE '\\'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_due ON lifecycle_outbox(state, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_sub ON lifecycle_outbox(sub)`,
  `CREATE TABLE IF NOT EXISTS account_tombstones (
    account_id   TEXT PRIMARY KEY,
    deleted_at   INTEGER NOT NULL,
    minimised_at INTEGER
  )`,
  // --- Lifecycle completion (design 2026-12-09 §2.1). Written ALWAYS (no flag). Epoch SECONDS. ---
  // One monotone row per account: every session/token of the account issued at or before revoked_before is dead. No FK:
  // it must survive the account's deletion.
  `CREATE TABLE IF NOT EXISTS account_revocations (
    account_id     TEXT PRIMARY KEY,
    revoked_before INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_acct_rev_at ON account_revocations(revoked_before)`,
  // Individual RP-session revocations reported by a lifecycle client (Meowsenger local logout). No sub is stored.
  `CREATE TABLE IF NOT EXISTS rp_session_revocations (
    client_id  TEXT NOT NULL,
    session_id TEXT NOT NULL,
    revoked_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, session_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_rp_sess_rev_at ON rp_session_revocations(revoked_at)`,
  // --- Security journal outbox (design 2026-12-10 §1.2 + Addendum 7). Written in the SAME batch as the change. `seq` is
  // AUTOINCREMENT: monotonic in commit order, rolled back with an aborted batch, never reused (the completeness proof).
  `CREATE TABLE IF NOT EXISTS journal_pending (
    seq      INTEGER PRIMARY KEY AUTOINCREMENT,
    id       TEXT NOT NULL UNIQUE,
    at       INTEGER NOT NULL,
    kind     TEXT NOT NULL,
    body     TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_journal_pending_at ON journal_pending(at)`,
];

/**
 * Idempotent seed (spec §12): a system account + one demo OAuth client so the
 * end-to-end loop is exercisable immediately. `INSERT OR IGNORE` keeps it a
 * no-op on every subsequent isolate. The demo client is third-party
 * (`first_party=0`) so the consent screen is shown — the point of slice 1.
 */
export const SEED: string[] = [
  `INSERT OR IGNORE INTO accounts (id, username, display_name, verified)
     VALUES ('acct_system', 'meowerse', 'Meowerse', 1)`,
  `INSERT OR IGNORE INTO oauth_clients
     (client_id, name, owner_account_id, client_type, display_name, allowed_scopes, verified_only, first_party, status)
     VALUES ('mw_demo', 'meowerse-demo', 'acct_system', 'public', 'Meowerse Demo', '["openid","profile"]', 0, 0, 'active')`,
  `INSERT OR IGNORE INTO oauth_client_redirect_uris (client_id, redirect_uri)
     VALUES ('mw_demo', 'http://localhost:4321/callback')`,
];

/** All migration statements, run in order: DDL then seed. */
export const STATEMENTS: string[] = [...SCHEMA, ...SEED];

/**
 * Dependencies injected into request handlers. Tests pass a fake `getDb` and
 * leave `schemaReady` unset; production uses the real libsql client and caches
 * the migration promise so it runs at most ONCE per isolate.
 */
export interface Deps {
  getDb: () => DbClient;
  schemaReady?: Promise<void>;
  /** Unix-seconds clock; injected in tests for determinism. Defaults to wall time. */
  clock?: () => number;
  /** Outbound fetch (Turnstile siteverify, Telegram avatar proxy). Injectable so tests never hit the network; defaults to global fetch. */
  fetch?: typeof fetch;
  /** Jitter source in [0,1) for the lifecycle outbox backoff; injectable so retry schedules are deterministic in tests. */
  random?: () => number;
  /** ExecutionContext for off-response-path work (e.g. edge cache.put). Present in prod, unset in tests. */
  ctx?: ExecutionContext;
}

/** Build production Deps from env, lazily creating one libsql/web client. */
export function prodDeps(env: Env): Deps {
  let client: DbClient | undefined;
  return {
    getDb() {
      client ??= createClient({
        url: env.DATABASE_URL!,
        authToken: env.DATABASE_AUTH_TOKEN,
      }) as unknown as DbClient;
      return client;
    },
  };
}

/**
 * PROD ONE-SHOT (indexes): production runs with SKIP_MIGRATIONS=1, so `ensureSchema`
 * is skipped and the `CREATE INDEX IF NOT EXISTS` statements added above never run
 * against the live Turso DB. Apply them once by hand (idempotent — safe to re-run):
 *
 *   turso db shell <db> "CREATE INDEX IF NOT EXISTS idx_access_family ON access_tokens(family_id);
 *     CREATE INDEX IF NOT EXISTS idx_access_acct_client ON access_tokens(account_id, client_id);
 *     CREATE INDEX IF NOT EXISTS idx_refresh_acct_client ON refresh_tokens(account_id, client_id);
 *     CREATE INDEX IF NOT EXISTS idx_tickets_nonce ON login_tickets(nonce_hash);
 *     CREATE INDEX IF NOT EXISTS idx_client_secrets_client ON oauth_client_secrets(client_id);
 *     CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
 *     CREATE INDEX IF NOT EXISTS idx_audit_account ON audit_log(account_id, ts);
 *     CREATE INDEX IF NOT EXISTS idx_refresh_abs ON refresh_tokens(absolute_expires_at);
 *     CREATE INDEX IF NOT EXISTS idx_oauth_codes_exp ON oauth_codes(expires_at);"
 *
 * A fresh DB (tests, new deploy without SKIP_MIGRATIONS) gets them automatically.
 *
 * PROD ONE-SHOT (WP3 auth lifecycle; additive, idempotent EXCEPT the ALTER, which SQLite cannot make conditional:
 * run it once, and a "duplicate column name" error on a re-run is harmless). Apply BEFORE deploying the auth worker
 * that contains this code. The `revoked_at` column and the logout index are read/used on EVERY refresh and logout, flag
 * or not; the three lifecycle tables are touched only while LIFECYCLE_EVENTS is on (and by /lifecycle/subject-status,
 * which answers 503 until lifecycle_recipients exists). NOT run by this change: the owner applies it.
 *
 *   turso db shell <db> "ALTER TABLE refresh_tokens ADD COLUMN revoked_at TEXT;
 *   CREATE INDEX IF NOT EXISTS idx_oauth_codes_session ON oauth_codes(session_id_hash);
 *   CREATE TABLE IF NOT EXISTS lifecycle_recipients (
 *     client_id TEXT PRIMARY KEY REFERENCES oauth_clients(client_id),
 *     logout_uri TEXT, events_uri TEXT,
 *     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','disabled')),
 *     verify_state TEXT, verified_at INTEGER, created_at INTEGER NOT NULL);
 *   CREATE TABLE IF NOT EXISTS lifecycle_outbox (
 *     event_id TEXT PRIMARY KEY, recipient TEXT NOT NULL,
 *     kind TEXT NOT NULL CHECK (kind IN ('logout','purge','verify')),
 *     sub TEXT NOT NULL, toe INTEGER NOT NULL,
 *     state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','dead','resolved')),
 *     attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL,
 *     lease_owner TEXT, lease_until INTEGER, last_status INTEGER, last_error TEXT,
 *     alerted_at INTEGER, escalated_at INTEGER, created_at INTEGER NOT NULL, delivered_at INTEGER,
 *     CHECK ((kind = 'verify' AND sub = '') OR (kind <> 'verify' AND sub LIKE 'acct\_%' ESCAPE '\')));
 *   CREATE INDEX IF NOT EXISTS idx_outbox_due ON lifecycle_outbox(state, next_attempt_at);
 *   CREATE INDEX IF NOT EXISTS idx_outbox_sub ON lifecycle_outbox(sub);
 *   CREATE TABLE IF NOT EXISTS account_tombstones (
 *     account_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL, minimised_at INTEGER);"
 *
 * Rollback: the tables/column are additive and stay; DROP only after LIFECYCLE_EVENTS has been off 30 days with no
 * pending/dead outbox rows.
 *
 * PROD ONE-SHOT (lifecycle completion, design 2026-12-09 §2.1/§2.3): `workers/auth/schema-lifecycle-checkpoint.sql` (additive,
 * idempotent; mirrors the two tables above). Apply BEFORE deploying this worker: password change, sign-out-everywhere and
 * account deletion write `account_revocations` in their own batch UNCONDITIONALLY and fail without it. The file carries the
 * ordered verify-or-STOP checks. NOT run by this change: the owner applies it.
 *
 * PROD ONE-SHOT (security journal outbox, design 2026-12-10 §1.2): `workers/auth/schema-journal.sql` (additive, idempotent; mirrors
 * `journal_pending` above). Apply BEFORE deploying this worker: password change, sign-out-everywhere, account deletion, Telegram unlink,
 * consent revoke, client delete and RP session reports write it in their own batch and fail atomically without it. The D1 side is
 * `workers/auth/journal-d1.sql` (separate database, owner-created). NOT run by this change: the owner applies both.
 *
 * PROD ONE-SHOT (Telegram sign-in code confirmation; additive, idempotent). Apply BEFORE deploying the auth
 * worker that writes it (/tg/start inserts a row here and fails closed without the table):
 *
 *   turso db shell <db> "CREATE TABLE IF NOT EXISTS login_ticket_ctx (
 *     ticket_id TEXT PRIMARY KEY, country TEXT, browser TEXT, os TEXT,
 *     created_at INTEGER NOT NULL,
 *     code_hash TEXT, attempts INTEGER NOT NULL DEFAULT 0,
 *     tg_id TEXT, tg_username TEXT, tg_display TEXT
 *   );"
 *
 * PROD ONE-SHOT (management token lifecycle; additive columns + backfill, run ONCE BEFORE deploying the worker that
 * reads them): `workers/auth/schema-management-tokens.sql` adds id/scopes/expires_at/last_used_at, gives every existing
 * row a public id, and keeps existing tokens as explicitly non-expiring legacy tokens (expires_at NULL) with the
 * least-privilege clients:write scope. It also adds an idempotent UPDATE backfill and an AFTER INSERT trigger that
 * assigns ids to old-worker rows. Prefer `bun workers/auth/scripts/apply-management-tokens.ts --apply` (dry run
 * without --apply; idempotent/interruption-safe: skips existing columns, backfills ids, creates indexes/trigger IF NOT
 * EXISTS, verifies postconditions; works without turso CLI). The raw file may instead be applied once with
 * `turso db shell`, but it is not fully rerunnable after a partial apply (unconditional ALTER TABLE); `apply-sql.ts`
 * refuses the file (UPDATE/trigger). Verify with `bun workers/auth/scripts/schema-preflight.ts` expecting
 * `schema_diff=none`, `mgmt_token_missing_ids=0` and `mgmt_token_id_trigger=present` before deploy. Rollback: prefer a
 * compatible worker/hotfix preserving expires_at/scopes; before reverting to old code, if any unrevoked finite-lifetime
 * or scope-restricted token exists, revoke ALL currently unrevoked tokens and verify count 0 (see runbook). The new
 * columns/indexes/trigger stay and old code ignores them; never drop columns while new-format tokens may exist.
 *
 * PROD ONE-SHOT (account self-deletion step-up table; additive, idempotent, safe to re-run). Apply BEFORE
 * enabling ACCOUNT_DELETE_ENABLED. Until then the cron prune of this table is skipped (housekeeping checks
 * sqlite_master and reports it as `skipped`, not `failed`):
 *
 *   turso db shell <db> "CREATE TABLE IF NOT EXISTS account_delete_confirmations (
 *     token_hash TEXT PRIMARY KEY,
 *     account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 *     session_id_hash TEXT NOT NULL,
 *     created_at INTEGER NOT NULL,
 *     expires_at INTEGER NOT NULL,
 *     used_at INTEGER
 *   );
 *   CREATE INDEX IF NOT EXISTS idx_delete_confirm_account ON account_delete_confirmations(account_id);"
 */

/** Run every migration statement once per Deps object (once per isolate). */
export function ensureSchema(deps: Deps): Promise<void> {
  deps.schemaReady ??= (async () => {
    const db = deps.getDb();
    for (const stmt of STATEMENTS) await db.execute(stmt);
  })();
  return deps.schemaReady;
}
