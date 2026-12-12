import { defineAuthClient } from "@meowerse/auth";

/** meowsenger's OIDC client, registered via `bun run provision` (config-as-code). */
export const meowsengerClient = defineAuthClient({
  name: "meowsenger",
  displayName: "meowsenger",
  clientType: "confidential",
  // Use separate developer clients for loopback. Production is a lifecycle recipient.
  redirectUris: ["https://meowsenger.alxnko.dev/auth/callback"],
  postLogoutRedirectUris: ["https://meowsenger.alxnko.dev"],
  scopes: ["openid", "profile", "verified"],
  allowOfflineAccess: true,
});
