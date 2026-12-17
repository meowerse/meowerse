import { test, expect, vi } from "vitest";
import { createClient } from "@libsql/client";
import { readFileSync } from "node:fs";
import { SCHEMA, SEED } from "../src/db";
import { sha256Hex } from "../src/crypto";
import { deleteAccountForTest } from "./helpers";
import { schemaDiff, schemaOf } from "../../../scripts/schema-diff";
import { splitStatements } from "../scripts/apply-sql";
import {
  DEFAULT_MANAGEMENT_SCOPES,
  DEFAULT_MANAGEMENT_TOKEN_NAME,
  DEFAULT_MANAGEMENT_TOKEN_TTL_DAYS,
  MANAGEMENT_SCOPES,
  MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC,
  MANAGEMENT_TOKEN_TTL_DAYS,
  authenticateManagementToken,
  createManagementToken,
  createManagementTokenRecord,
  listManagementTokens,
  normalizeManagementScopes,
  normalizeManagementTokenName,
  parseManagementTokenTtlDays,
  revokeAllManagementTokens,
  revokeManagementToken,
  verifyManagementToken,
} from "../src/dashboard";
import type { DbClient } from "../src/types";

const NOW = 1_800_000_000;
const OWNER = "acct_owner00001";
const OTHER = "acct_other00001";

async function freshDb(): Promise<DbClient> {
  const c = createClient({ url: ":memory:" }) as unknown as DbClient;
  for (const stmt of [...SCHEMA, ...SEED]) await c.execute(stmt);
  await c.execute({ sql: "INSERT INTO accounts (id, username) VALUES (?, 'owner')", args: [OWNER] });
  await c.execute({ sql: "INSERT INTO accounts (id, username) VALUES (?, 'other')", args: [OTHER] });
  return c;
}

async function one(db: DbClient, sql: string, args: unknown[] = []): Promise<Record<string, unknown>> {
  return (await db.execute({ sql, args })).rows[0]!;
}

test("management token validation: names, expiry options and least-privilege scopes", () => {
  expect(normalizeManagementTokenName(" CI deploy ")).toEqual({ ok: true, name: "CI deploy" });
  expect(normalizeManagementTokenName("Кот deploy")).toEqual({ ok: true, name: "Кот deploy" });
  for (const bad of ["", "   ", "a".repeat(61), "bad\nname", "bad$name", "x".repeat(40), "mgmt_" + "a".repeat(43), "mws_" + "a".repeat(20), "mw_abcdef123456", "eyJhbGciOi.eyJzdWIi.sig", 42, null, undefined]) {
    expect(normalizeManagementTokenName(bad as never), String(bad)).toEqual({ ok: false, error: "invalid_name" });
  }

  expect(DEFAULT_MANAGEMENT_TOKEN_TTL_DAYS).toBe(30);
  expect(MANAGEMENT_TOKEN_TTL_DAYS).toEqual([30, 90, 180, 365]);
  expect(parseManagementTokenTtlDays(undefined)).toBe(30);
  expect(parseManagementTokenTtlDays("")).toBe(30);
  expect(parseManagementTokenTtlDays("90")).toBe(90);
  expect(parseManagementTokenTtlDays(365)).toBe(365);
  for (const bad of ["7", "0", "-30", "abc", "30.5", 0, 42, "100000"]) expect(parseManagementTokenTtlDays(bad), String(bad)).toBeNull();

  expect(MANAGEMENT_SCOPES).toEqual(["clients:write"]);
  expect(DEFAULT_MANAGEMENT_SCOPES).toEqual(["clients:write"]);
  expect(normalizeManagementScopes(undefined)).toEqual({ ok: true, scopes: ["clients:write"] });
  expect(normalizeManagementScopes("clients:write clients:write")).toEqual({ ok: true, scopes: ["clients:write"] });
  expect(normalizeManagementScopes(["clients:write"])).toEqual({ ok: true, scopes: ["clients:write"] });
  for (const bad of ["", [], "clients:read", ["clients:write", "gone"], 7]) expect(normalizeManagementScopes(bad as never), String(bad)).toEqual({ ok: false, error: "invalid_scope" });
});

test("create stores only the hash, validates inputs, and rejects a disappeared owner", async () => {
  const db = await freshDb();
  const r = await createManagementTokenRecord(db, OWNER, { name: " CI deploy ", expiresInDays: "90", scopes: "clients:write", now: NOW });
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.token).toMatch(/^mgmt_[A-Za-z0-9_-]{40,}$/);
  expect(r.tokenInfo).toMatchObject({
    name: "CI deploy",
    legacy: false,
    scopes: ["clients:write"],
    expiresAt: NOW + 90 * 86400,
    lastUsedAt: null,
  });
  expect(r.tokenInfo.id).toMatch(/^mt_/);
  const row = await one(db, "SELECT * FROM management_tokens WHERE id = ?", [r.tokenInfo.id]);
  expect(row.token_hash).toBe(await sha256Hex(r.token));
  expect(row.owner_account_id).toBe(OWNER);
  expect(row.label).toBe("CI deploy");
  expect(row.scopes).toBe('["clients:write"]');
  expect(row.expires_at).toBe(NOW + 90 * 86400);
  expect(row.last_used_at).toBeNull();
  expect(row.revoked_at).toBeNull();
  expect(JSON.stringify(row)).not.toContain(r.token); // the raw secret is never stored

  const dflt = await createManagementTokenRecord(db, OWNER, { now: NOW });
  expect(dflt.ok).toBe(true);
  if (dflt.ok) {
    expect(dflt.tokenInfo).toMatchObject({ name: DEFAULT_MANAGEMENT_TOKEN_NAME, expiresAt: NOW + 30 * 86400, legacy: false, scopes: ["clients:write"] });
  }
  const legacyHelper = await createManagementToken(db, OWNER, "helper token", { now: NOW, expiresInDays: 180 });
  expect(legacyHelper).toMatch(/^mgmt_/);

  expect(await createManagementTokenRecord(db, OWNER, { name: "x".repeat(40), now: NOW })).toEqual({ ok: false, error: "invalid_name" });
  expect(await createManagementTokenRecord(db, OWNER, { name: "ok", expiresInDays: 7, now: NOW })).toEqual({ ok: false, error: "invalid_expiry" });
  expect(await createManagementTokenRecord(db, OWNER, { name: "ok", scopes: "clients:read", now: NOW })).toEqual({ ok: false, error: "invalid_scope" });
  expect(await createManagementTokenRecord(db, "acct_missing", { name: "ok", now: NOW })).toEqual({ ok: false, error: "account_gone" });
  expect(await createManagementToken(db, "acct_missing", "x")).toBeNull();
});

test("authenticate: expiry, revocation, scopes, legacy rows, last-used throttling and metadata", async () => {
  const db = await freshDb();
  const created = await createManagementTokenRecord(db, OWNER, { name: "CI", expiresInDays: 30, now: NOW });
  if (!created.ok) throw new Error("create failed");
  const tok = created.token;
  const hash = await sha256Hex(tok);

  expect(await authenticateManagementToken(db, tok, NOW)).toEqual({ ownerId: OWNER, scopes: ["clients:write"], tokenHash: hash });
  expect((await one(db, "SELECT last_used_at FROM management_tokens WHERE token_hash = ?", [hash])).last_used_at).toBe(NOW);

  // Within the throttle interval: no write and the timestamp stays at NOW.
  await authenticateManagementToken(db, tok, NOW + MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC - 1);
  expect((await one(db, "SELECT last_used_at FROM management_tokens WHERE token_hash = ?", [hash])).last_used_at).toBe(NOW);
  // At the interval boundary it updates once.
  await authenticateManagementToken(db, tok, NOW + MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC);
  expect((await one(db, "SELECT last_used_at FROM management_tokens WHERE token_hash = ?", [hash])).last_used_at).toBe(NOW + MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC);
  // Further calls inside the next interval do not write again.
  await authenticateManagementToken(db, tok, NOW + MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC + 1);
  expect((await one(db, "SELECT last_used_at FROM management_tokens WHERE token_hash = ?", [hash])).last_used_at).toBe(NOW + MANAGEMENT_TOKEN_LAST_USED_UPDATE_SEC);

  expect(await authenticateManagementToken(db, "", NOW)).toBeNull();
  expect(await authenticateManagementToken(db, "mgmt_unknown", NOW)).toBeNull();
  expect(await verifyManagementToken(db, tok, NOW)).toBe(OWNER);

  // Legacy row: no expires_at and no scope value (migration keeps old rows as non-expiring clients:write).
  const legacyToken = "mgmt_legacy_existing";
  const legacyHash = await sha256Hex(legacyToken);
  await db.execute({
    sql: "INSERT INTO management_tokens (id, token_hash, owner_account_id, label, created_at) VALUES ('mt_legacy', ?, ?, NULL, datetime(?, 'unixepoch'))",
    args: [legacyHash, OWNER, NOW - 86400],
  });
  expect(await verifyManagementToken(db, legacyToken, NOW)).toBe(OWNER);

  // Active list: no secret/hash, legacy explicitly flagged, fields available for UI.
  const list = await listManagementTokens(db, OWNER, NOW);
  expect(list).toHaveLength(2);
  const legacyItem = list.find((t) => t.id === "mt_legacy")!;
  expect(legacyItem).toMatchObject({ name: DEFAULT_MANAGEMENT_TOKEN_NAME, legacy: true, expiresAt: null, scopes: ["clients:write"], lastUsedAt: NOW });
  expect(JSON.stringify(list)).not.toContain(tok);
  expect(JSON.stringify(list)).not.toContain(hash);
  expect(JSON.stringify(list)).not.toContain(legacyToken);
  expect(JSON.stringify(list)).not.toContain(legacyHash);
  expect(Object.keys(list[0]!)).not.toContain("tokenHash");
  expect(Object.keys(list[0]!)).not.toContain("token_hash");

  // Expiry is enforced and expired rows drop out of the active list.
  expect(await authenticateManagementToken(db, tok, NOW + 30 * 86400)).toBeNull();
  expect(await verifyManagementToken(db, tok, NOW + 30 * 86400 + 1)).toBeNull();
  expect((await listManagementTokens(db, OWNER, NOW + 30 * 86400)).map((t) => t.id)).toEqual(["mt_legacy"]);
  expect((await listManagementTokens(db, OTHER, NOW))).toEqual([]);

  // A malformed/unknown stored scope fails closed for authorization (empty scopes); a valid legacy scope still works.
  const badScopeToken = "mgmt_bad_scope";
  await db.execute({
    sql: "INSERT INTO management_tokens (id, token_hash, owner_account_id, label, scopes, expires_at) VALUES ('mt_bad', ?, ?, 'bad', '[\"clients:read\"]', ?)",
    args: [await sha256Hex(badScopeToken), OWNER, NOW + 3600],
  });
  expect(await authenticateManagementToken(db, badScopeToken, NOW)).toEqual({ ownerId: OWNER, scopes: [], tokenHash: await sha256Hex(badScopeToken) });

  // Empty stored scopes are malformed (fails closed); only NULL/missing keeps the legacy clients:write default.
  const emptyScopeToken = "mgmt_empty_scope";
  await db.execute({
    sql: "INSERT INTO management_tokens (id, token_hash, owner_account_id, label, scopes, expires_at) VALUES ('mt_empty', ?, ?, 'empty', '', ?)",
    args: [await sha256Hex(emptyScopeToken), OWNER, NOW + 3600],
  });
  expect(await authenticateManagementToken(db, emptyScopeToken, NOW)).toEqual({ ownerId: OWNER, scopes: [], tokenHash: await sha256Hex(emptyScopeToken) });
  expect((await listManagementTokens(db, OWNER, NOW)).find((t) => t.id === "mt_empty")).toMatchObject({ scopes: [] });
});

test("a last_used_at metadata write failure never rejects a valid management token and logs no secret", async () => {
  const db = await freshDb();
  const created = await createManagementTokenRecord(db, OWNER, { name: "CI", now: NOW });
  if (!created.ok) throw new Error("create failed");
  const failing: DbClient = {
    execute: async (stmt) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      if (/UPDATE management_tokens SET last_used_at/.test(sql)) throw new Error("db metadata down");
      return db.execute(stmt);
    },
    batch: (stmts, mode) => db.batch(stmts, mode),
  };
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await authenticateManagementToken(failing, created.token, NOW)).toEqual({
      ownerId: OWNER,
      scopes: ["clients:write"],
      tokenHash: await sha256Hex(created.token),
    });
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).toContain("mgmt_token_last_used_failed");
    expect(logged).not.toContain(created.token);
  } finally {
    spy.mockRestore();
  }
});

test("individual revoke and revoke-all are owner-scoped and idempotent", async () => {
  const db = await freshDb();
  const a = await createManagementTokenRecord(db, OWNER, { name: "one", now: NOW });
  const b = await createManagementTokenRecord(db, OWNER, { name: "two", now: NOW });
  const c = await createManagementTokenRecord(db, OTHER, { name: "other", now: NOW });
  if (!a.ok || !b.ok || !c.ok) throw new Error("create failed");

  expect(await revokeManagementToken(db, OWNER, "")).toBe(false);
  expect(await revokeManagementToken(db, OWNER, c.tokenInfo.id)).toBe(false); // another owner's token
  expect(await verifyManagementToken(db, c.token, NOW)).toBe(OTHER);

  expect(await revokeManagementToken(db, OWNER, a.tokenInfo.id)).toBe(true);
  expect(await revokeManagementToken(db, OWNER, a.tokenInfo.id)).toBe(false);
  expect(await verifyManagementToken(db, a.token, NOW)).toBeNull();
  expect((await listManagementTokens(db, OWNER, NOW)).map((t) => t.id)).toEqual([b.tokenInfo.id]);

  expect(await revokeAllManagementTokens(db, OWNER)).toBe(1);
  expect(await listManagementTokens(db, OWNER, NOW)).toEqual([]);
  expect(await revokeAllManagementTokens(db, OWNER)).toBe(0);
  expect(await verifyManagementToken(db, b.token, NOW)).toBeNull();
  expect(await verifyManagementToken(db, c.token, NOW)).toBe(OTHER); // bystander untouched
});

test("account deletion removes every management token for that owner", async () => {
  const db = await freshDb();
  const a = await createManagementTokenRecord(db, OWNER, { name: "one", now: NOW });
  const b = await createManagementTokenRecord(db, OWNER, { name: "two", now: NOW });
  const c = await createManagementTokenRecord(db, OTHER, { name: "bystander", now: NOW });
  if (!a.ok || !b.ok || !c.ok) throw new Error("create failed");
  await deleteAccountForTest(db, OWNER, undefined, NOW);
  expect(await verifyManagementToken(db, a.token, NOW)).toBeNull();
  expect(await verifyManagementToken(db, b.token, NOW)).toBeNull();
  const left = await db.execute({ sql: "SELECT owner_account_id FROM management_tokens", args: [] });
  expect(left.rows.map((r) => String(r.owner_account_id))).toEqual([OTHER]);
  expect(await verifyManagementToken(db, c.token, NOW)).toBe(OTHER);
});

test("fresh SCHEMA trigger assigns ids to old-worker inserts without id/expires_at", async () => {
  const db = await freshDb();
  const oldToken = "mgmt_old_worker_insert";
  const oldHash = await sha256Hex(oldToken);
  // Exact INSERT shape of the pre-lifecycle worker: no id, scopes, expires_at or last_used_at columns.
  await db.execute({
    sql: "INSERT INTO management_tokens (token_hash, owner_account_id, label) VALUES (?, ?, 'old worker')",
    args: [oldHash, OWNER],
  });
  const row = await one(db, "SELECT * FROM management_tokens WHERE token_hash = ?", [oldHash]);
  expect(row.id).toMatch(/^mt_[0-9a-f]{24}$/);
  expect(row.scopes).toBe('["clients:write"]');
  expect(row.expires_at).toBeNull();
  expect(row.revoked_at).toBeNull();
  const list = await listManagementTokens(db, OWNER, NOW);
  expect(list).toEqual([expect.objectContaining({ id: row.id, name: "old worker", legacy: true, scopes: ["clients:write"] })]);
  expect(await revokeManagementToken(db, OWNER, String(row.id))).toBe(true);
  expect(await verifyManagementToken(db, oldToken, NOW)).toBeNull();
});

test("schema-management-tokens.sql migrates legacy rows in place, preserves them and matches SCHEMA", async () => {
  const db = createClient({ url: ":memory:" }) as unknown as DbClient;
  for (const stmt of SCHEMA.filter((s) => !/management_tokens|idx_mgmt_tokens/.test(s))) await db.execute(stmt);
  await db.execute(`CREATE TABLE management_tokens (
    token_hash TEXT PRIMARY KEY, owner_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    label TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), revoked_at TEXT
  )`);
  await db.execute({ sql: "INSERT INTO accounts (id, username) VALUES (?, 'legacy')", args: [OWNER] });
  const legacyToken = "mgmt_preexisting_token";
  const legacyHash = await sha256Hex(legacyToken);
  await db.execute({
    sql: "INSERT INTO management_tokens (token_hash, owner_account_id, label) VALUES (?, ?, 'existing ci')",
    args: [legacyHash, OWNER],
  });
  const migration = readFileSync(new URL("../schema-management-tokens.sql", import.meta.url), "utf8");
  for (const stmt of splitStatements(migration)) await db.execute(stmt);

  const row = await one(db, "SELECT * FROM management_tokens WHERE token_hash = ?", [legacyHash]);
  expect(row.id).toMatch(/^mt_[0-9a-f]{24}$/);
  expect(row.expires_at).toBeNull();
  expect(row.last_used_at).toBeNull();
  expect(row.scopes).toBe('["clients:write"]');
  expect(row.revoked_at).toBeNull();
  expect(JSON.stringify(row)).not.toContain(legacyToken);

  // Existing integration keeps working after migration and is surfaced explicitly as legacy.
  expect(await verifyManagementToken(db, legacyToken, NOW)).toBe(OWNER);
  const list = await listManagementTokens(db, OWNER, NOW);
  expect(list).toEqual([expect.objectContaining({ id: row.id, name: "existing ci", legacy: true, expiresAt: null, scopes: ["clients:write"] })]);

  // The trigger covers old-worker inserts between migration and deploy (and after rollback).
  const oldWorkerToken = "mgmt_post_migration_old_worker";
  await db.execute({
    sql: "INSERT INTO management_tokens (token_hash, owner_account_id, label) VALUES (?, ?, 'between deploy')",
    args: [await sha256Hex(oldWorkerToken), OWNER],
  });
  const inserted = await one(db, "SELECT * FROM management_tokens WHERE token_hash = ?", [await sha256Hex(oldWorkerToken)]);
  expect(inserted.id).toMatch(/^mt_[0-9a-f]{24}$/);
  expect(inserted.expires_at).toBeNull();
  expect(inserted.scopes).toBe('["clients:write"]');

  // Backfill remediation is idempotent (never churns existing ids) and the trigger is present in both schemas.
  await db.execute("UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE id IS NULL");
  await db.execute("UPDATE management_tokens SET id = 'mt_' || lower(hex(randomblob(12))) WHERE id IS NULL");
  expect((await one(db, "SELECT id FROM management_tokens WHERE token_hash = ?", [legacyHash])).id).toBe(row.id);
  expect((await one(db, "SELECT id FROM management_tokens WHERE token_hash = ?", [await sha256Hex(oldWorkerToken)])).id).toBe(inserted.id);
  expect((await one(db, "SELECT COUNT(*) AS n FROM management_tokens WHERE id IS NULL")).n).toBe(0);
  expect((await one(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_mgmt_tokens_id'")).n).toBe(1);

  const actualDdl = (await db.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index') AND name NOT LIKE 'sqlite_%'")).rows.map((r) => String(r.sql));
  expect(schemaDiff(schemaOf(SCHEMA), schemaOf(actualDdl))).toEqual([]);
  // Every legacy row got a public id so individual revocation works.
  expect((await one(db, "SELECT COUNT(*) AS n FROM management_tokens WHERE id IS NULL")).n).toBe(0);
});
