import { test, expect } from "vitest";
import { createClient } from "@libsql/client";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA, SEED } from "../src/db";
import { run, readOnly, authSchemaDiff, MEOWSENGER_CLIENT, type ReadDb, type Deps } from "../scripts/schema-preflight";

const REAL_ROOT = new URL("../../../", import.meta.url).pathname;
const ACCT = "acct_t1secret001";

async function prod(opts: { client?: boolean; recipient?: string } = {}) {
  const raw = createClient({ url: ":memory:" });
  for (const s of [...SCHEMA, ...SEED]) await raw.execute(s);
  if (opts.client !== false) {
    await raw.execute({ sql: "INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes, first_party) VALUES (?, 'mw', 'acct_system', 'confidential', '[\"openid\",\"profile\",\"verified\"]', 0)", args: [MEOWSENGER_CLIENT] });
    await raw.execute({ sql: "INSERT INTO oauth_client_redirect_uris VALUES (?, 'https://meowsenger.alxnko.dev/auth/callback')", args: [MEOWSENGER_CLIENT] });
  }
  if (opts.recipient) await raw.execute({ sql: "INSERT INTO lifecycle_recipients (client_id, status, created_at, logout_uri, events_uri) VALUES (?, ?, 1, 'https://meowsenger.alxnko.dev/oidc/backchannel-logout', 'https://meowsenger.alxnko.dev/oidc/security-events')", args: [MEOWSENGER_CLIENT, opts.recipient] });
  return raw;
}
async function exec(argv: string[], raw: Awaited<ReturnType<typeof prod>> | undefined, over: Partial<Deps> = {}) {
  const lines: string[] = [];
  const code = await run(argv, { db: raw && readOnly(raw as unknown as ReadDb), fetch, wrangler: () => "", out: (l) => lines.push(l), rootDir: REAL_ROOT, ...over });
  return { code, text: lines.join("\n") };
}

test("clean prod: no diff, client eligible, recipient state reported, exit 0", async () => {
  const r = await exec([], await prod({ recipient: "pending" }));
  expect(r.text).toContain("schema_diff=none");
  expect(r.text).toContain("mgmt_token_missing_ids=0");
  expect(r.text).toContain("mgmt_token_id_trigger=present");
  expect(r.text).toContain("client=eligible recipient=pending recipient_hosts_ok=true");
  expect(r.code).toBe(0);
});

test("management token rollout checks fail on a NULL token id or a missing id trigger", async () => {
  const raw = await prod();
  await raw.execute({
    sql: "INSERT INTO management_tokens (token_hash, owner_account_id, label) VALUES (?, 'acct_system', 'legacy')",
    args: ["a".repeat(64)],
  });
  await raw.execute("UPDATE management_tokens SET id = NULL"); // unique index permits NULLs
  const missing = await exec([], raw);
  expect(missing.code).toBe(1);
  expect(missing.text).toContain("mgmt_token_missing_ids=1");
  expect(missing.text).toContain("mgmt_token_missing_ids_nonzero");

  const raw2 = await prod();
  await raw2.execute("DROP TRIGGER trg_mgmt_tokens_id");
  const noTrigger = await exec([], raw2);
  expect(noTrigger.code).toBe(1);
  expect(noTrigger.text).toContain("mgmt_token_id_trigger=missing");
});

test("a missing table, index and column are each reported exactly (planted drop turns the check red)", async () => {
  const raw = await prod();
  await raw.execute("DROP TABLE rp_session_revocations");
  await raw.execute("DROP INDEX idx_acct_rev_at");
  await raw.execute("ALTER TABLE refresh_tokens DROP COLUMN revoked_at");
  expect(await authSchemaDiff(raw as unknown as ReadDb)).toEqual(["idx_acct_rev_at", "idx_rp_sess_rev_at", "refresh_tokens.revoked_at", "rp_session_revocations"]);
  const r = await exec(["--deploy-check"], raw);
  expect(r.code).toBe(1);
  expect(r.text).toContain("schema_diff=idx_acct_rev_at,idx_rp_sess_rev_at,refresh_tokens.revoked_at,rp_session_revocations");
});

test("--expect-missing passes only on an exact match", async () => {
  const raw = await prod();
  await raw.execute("DROP TABLE account_revocations"); // takes its index with it
  expect((await exec(["--expect-missing", "account_revocations,idx_acct_rev_at"], raw)).code).toBe(0);
  expect((await exec(["--expect-missing", "account_revocations"], raw)).code).toBe(1); // diff has more
  expect((await exec(["--expect-missing", "account_revocations,idx_acct_rev_at,rp_session_revocations"], raw)).code).toBe(1); // expected more
  expect((await exec([], raw)).code).toBe(1);
});

test("client checks: absent, non-confidential or deleted client is not eligible", async () => {
  expect((await exec([], await prod({ client: false }))).text).toContain("client=NOT_ELIGIBLE");
  const raw = await prod();
  await raw.execute("UPDATE oauth_clients SET deleted_at = datetime('now')");
  expect((await exec([], raw)).code).toBe(1);
});

test("the handle is read-only: writes, PRAGMA and multi-statement are refused before reaching the database", async () => {
  const seen: string[] = [];
  const ro = readOnly({ execute: async (q) => (seen.push(typeof q === "string" ? q : q.sql), { rows: [] }) });
  for (const bad of ["DELETE FROM accounts", "INSERT INTO accounts (id) VALUES ('x')", "PRAGMA table_info(accounts)", "SELECT 1; DROP TABLE accounts", " update accounts set verified=1"]) {
    expect(() => ro.execute(bad)).toThrow(/read_only/);
  }
  await ro.execute("SELECT 1;");
  expect(seen).toEqual(["SELECT 1;"]);
});

test("--probe runs the subject-status SELECTs; a missing table fails it", async () => {
  const raw = await prod();
  expect((await exec(["--probe"], raw)).code).toBe(0);
  await raw.execute("DROP TABLE account_revocations");
  const r = await exec(["--probe"], raw);
  expect(r.code).toBe(1);
  expect(r.text).toContain("probe FAILED account_revocations");
});

test("--account: counts only, never the id; --require-session fails without a fresh session (wrong database)", async () => {
  const raw = await prod();
  await raw.execute("PRAGMA foreign_keys = OFF");
  const none = await exec(["--account", ACCT, "--require-session"], raw);
  expect(none.code).toBe(1);
  expect(none.text).toContain("sessions_last10m=0");
  await raw.execute({ sql: "INSERT INTO sessions (id_hash, account_id, auth_time, csrf_token, idle_expires_at, absolute_expires_at) VALUES ('h1', ?, 1, 'c', 1, 1)", args: [ACCT] });
  await raw.execute({ sql: "INSERT INTO sessions (id_hash, account_id, auth_time, csrf_token, idle_expires_at, absolute_expires_at, created_at) VALUES ('h2', ?, 1, 'c', 1, 1, datetime('now','-1 hour'))", args: [ACCT] });
  await raw.execute({ sql: "INSERT INTO account_revocations (account_id, revoked_before) VALUES (?, 5)", args: [ACCT] });
  const r = await exec(["--account", ACCT, "--require-session"], raw);
  expect(r.code).toBe(0);
  expect(r.text).toBe("sessions_last10m=1 account_revocations=1 tombstones=0");
  expect(r.text).not.toContain(ACCT);
});

test("--rp-revocations counts rows for the client", async () => {
  const raw = await prod();
  await raw.execute({ sql: "INSERT INTO rp_session_revocations (client_id, session_id, revoked_at) VALUES (?, 's1', 1)", args: [MEOWSENGER_CLIENT] });
  expect((await exec(["--rp-revocations", MEOWSENGER_CLIENT], raw)).text).toBe("rp_session_revocations=1");
});

test("--post-deploy: unauthenticated session-revocations must answer 401 invalid_client", async () => {
  const mk = (cfg: number, st: number, error: string) => (async (u: string | URL | Request) => String(u).includes("openid") ? new Response("{}", { status: cfg }) : new Response(JSON.stringify({ error }), { status: st })) as typeof fetch;
  expect((await exec(["--post-deploy", "https://auth.test"], undefined, { fetch: mk(200, 401, "invalid_client") })).code).toBe(0);
  expect((await exec(["--post-deploy", "https://auth.test"], undefined, { fetch: mk(200, 404, "not_found") })).code).toBe(1); // route not live
  expect((await exec(["--post-deploy", "https://auth.test"], undefined, { fetch: mk(200, 401, "invalid_token") })).code).toBe(1);
  expect((await exec(["--post-deploy", "https://auth.test"], undefined, { fetch: mk(500, 401, "invalid_client") })).code).toBe(1);
});

test("--flags matches HEAD wrangler.jsonc and fails on a flipped flag; --secrets and --versions report names/ids only", async () => {
  expect((await exec(["--flags"], undefined)).code).toBe(0);
  const dir = mkdtempSync(join(tmpdir(), "flags-"));
  for (const w of ["auth", "meowsenger"]) mkdirSync(join(dir, "workers", w), { recursive: true });
  writeFileSync(join(dir, "workers/auth/wrangler.jsonc"), '{ "vars": { "LIFECYCLE_EVENTS": "0" } }');
  writeFileSync(join(dir, "workers/meowsenger/wrangler.jsonc"), `{
    // "LIFECYCLE_RECEIVER": "1"
    "env": { "dev": { "vars": { "LIFECYCLE_RECEIVER": "1" } } },
    "vars": { "LIFECYCLE_RECEIVER": "0", "LIFECYCLE_RECONCILE": "0", "LIFECYCLE_ORPHAN_CLEANUP": "0", "LIFECYCLE_RESTORE_GATE": "", }
  }`);
  const bad = await exec(["--flags"], undefined, { rootDir: `${dir}/` });
  expect(bad.code).toBe(1);
  expect(bad.text).toContain('auth.LIFECYCLE_EVENTS="0" DIFFERS');
  expect(bad.text).toContain('meowsenger.LIFECYCLE_RECEIVER="0" DIFFERS');

  const wrangler = (w: string, a: string[]) => a[0] === "secret"
    ? (w === "auth" ? '[{"name":"STATE_SECRET","type":"secret_text"}]' : "[]")
    : JSON.stringify([{ id: "aaaaaaaa-1111", created_on: "2026-12-01", versions: [{ version_id: "a39a1923-xxxx" }] }, { id: "bbbbbbbb-2222", created_on: "2026-12-05", versions: [{ version_id: "cccccccc-yyyy" }] }]);
  const s = await exec(["--secrets"], undefined, { wrangler });
  expect(s.code).toBe(1);
  expect(s.text).toContain("secret auth.STATE_SECRET present");
  expect(s.text).toContain("secret meowsenger.OIDC_CLIENT_SECRET MISSING");
  const v = await exec(["--versions"], undefined, { wrangler });
  expect(v.text.split("\n")[0]).toBe("auth deployment=bbbbbbbb version=cccccccc at=2026-12-05");
});

test("no database configured is an error, not a silent pass", async () => {
  await expect(exec(["--deploy-check"], undefined)).rejects.toThrow(/preflight_no_db/);
});

test("Quiz registration and preflight pin its distinct app and receiver hosts", async () => {
  const { registerRecipient } = await import("../scripts/apply-sql");
  const raw = await prod({ client: false });
  const id = "mw_1659b4776b90452887c1b7ee8992af02";
  await raw.execute({ sql: `INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes, first_party)
    VALUES (?, 'quiz', 'acct_system', 'confidential', '["openid","offline_access"]', 0)`, args: [id] });
  await raw.execute({ sql: "INSERT INTO oauth_client_redirect_uris VALUES (?, 'https://quiz.alxnko.dev/api/auth/callback')", args: [id] });
  const db = raw as unknown as Parameters<typeof registerRecipient>[0];
  expect(await registerRecipient(db, id, "quiz.alxnko.dev", true, () => {})).toBe(1);
  expect(await registerRecipient(db, id, "quiz-lc.alxnko.dev", true, () => {})).toBe(0);
  expect((await exec(["--client", id], raw)).code).toBe(0);
  await raw.execute("UPDATE lifecycle_recipients SET events_uri = 'https://quiz.alxnko.dev/oidc/security-events'");
  expect((await exec(["--client", id], raw)).code).toBe(1);
});
