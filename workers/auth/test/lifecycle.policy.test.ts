import { test, expect } from "vitest";
import { stack } from "./lstack";
import { isLifecycleClient } from "../src/lifecycle";
import { services } from "../src/lifecycle-policy";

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
