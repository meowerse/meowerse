import { test, expect } from "vitest";
import { stack } from "./lstack";
import { isLifecycleClient } from "../src/lifecycle";
import { updateClient, upsertClientByName } from "../src/dashboard";
import { meowsengerClient } from "../../meowsenger/auth.config";
import { enqueueStmt } from "../src/lifecycle";
import { RECIPIENT } from "./lstack";
import type { DbClient } from "../src/types";

const services = [
  { id: RECIPIENT, callback: "https://meowsenger.alxnko.dev/auth/callback", host: "meowsenger.alxnko.dev" },
  { id: "mw_1659b4776b90452887c1b7ee8992af02", callback: "https://quiz.alxnko.dev/api/auth/callback", host: "quiz-lc.alxnko.dev" },
] as const;

for (const { id, host, callback } of [...services, { id: "mw_other", host: services[0].host, callback: services[0].callback }]) {
  test(`lifecycle trust and prior consent are independent for ${id}`, async () => {
    const s = await stack();
    const account = "acct_alice0001";
    await s.account(account, { username: "alice" });
    const sess = (await s.session(account)).raw;
    await s.raw.execute({
      sql: `INSERT INTO oauth_clients (client_id, name, owner_account_id, client_type, allowed_scopes, allow_offline_access, first_party)
            VALUES (?, 'service', 'acct_system', 'confidential', '["openid","offline_access"]', 1, 1)`,
      args: [id],
    });
    await s.raw.execute({ sql: "INSERT INTO oauth_client_redirect_uris VALUES (?, ?)", args: [id, callback] });
    await s.raw.execute({
      sql: "INSERT INTO lifecycle_recipients (client_id, logout_uri, events_uri, status, created_at) VALUES (?, ?, ?, 'verified', 1)",
      args: [id, `https://${host}/oidc/backchannel-logout`, `https://${host}/oidc/security-events`],
    });
    const official = id !== "mw_other";
    expect(await isLifecycleClient(s.db, id)).toBe(official);
    const authorize = async (scope: string) => {
      const url = new URL(s.authorizeUrl(), "https://iss");
      url.searchParams.set("client_id", id);
      url.searchParams.set("redirect_uri", callback);
      url.searchParams.set("scope", scope);
      return (await s.call(url.pathname + url.search, { sess })).headers.get("Location");
    };
    if (!official) {
      expect(await authorize("openid")).toContain(callback + "?");
      return;
    }
    expect(await authorize("openid")).toBe("https://web/consent");
    await s.raw.execute({
      sql: `INSERT INTO consents (account_id, client_id, scope_set_max, approved_scope_snapshot) VALUES (?, ?, '["openid"]', '["openid"]')`,
      args: [account, id],
    });
    expect(await authorize("openid")).toContain(callback + "?");
    expect(await authorize("openid offline_access")).toBe("https://web/consent");
  });
}

test("production manifest and both maintenance paths never expose an empty redirect set", async () => {
  const s = await stack();
  await s.recipient();
  expect(meowsengerClient.redirectUris).toEqual([services[0].callback]);
  const writeBoundary = async () => {
    const inserted = await s.db.execute(enqueueStmt("purge", "acct_alice0001", 500));
    expect(inserted.rowsAffected).toBe(1);
  };
  const db: DbClient = {
    execute: async (stmt) => {
      const result = await s.db.execute(stmt);
      if (/^(DELETE|INSERT|UPDATE)/.test(typeof stmt === "string" ? stmt : stmt.sql)) await writeBoundary();
      return result;
    },
    batch: async (stmts, mode) => {
      const result = await s.db.batch(stmts, mode);
      await writeBoundary();
      return result;
    },
  };
  const input = { name: "recv", clientType: "confidential", redirectUris: [...meowsengerClient.redirectUris], allowedScopes: ["openid"] };
  expect(await updateClient(db, "acct_system", { clientId: RECIPIENT, redirectUris: input.redirectUris })).toEqual({ ok: true });
  expect(await upsertClientByName(db, "acct_system", input)).toMatchObject({ unchanged: false });
  const wrong = ["https://quiz.alxnko.dev/api/auth/callback"];
  expect(await updateClient(db, "acct_system", { clientId: RECIPIENT, redirectUris: wrong })).toMatchObject({ error: "invalid_redirect_uri" });
  expect(await upsertClientByName(db, "acct_system", { ...input, redirectUris: wrong })).toMatchObject({ error: "invalid_redirect_uri" });
  expect(await isLifecycleClient(db, RECIPIENT)).toBe(true);
});
