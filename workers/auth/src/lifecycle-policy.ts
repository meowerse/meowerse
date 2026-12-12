/** Official receivers are a closed list. Lifecycle trust never grants silent OAuth consent.
 * Only compile-time constants from this list are interpolated into the SQL below. */
export const services = [
  { id: "mw_3r2h7kHnfV_tOLGTTND4Yw", callback: "https://meowsenger.alxnko.dev/auth/callback", host: "meowsenger.alxnko.dev" },
  { id: "mw_1659b4776b90452887c1b7ee8992af02", callback: "https://quiz.alxnko.dev/api/auth/callback", host: "quiz-lc.alxnko.dev" },
] as const;

export const serviceFor = (id: string) => services.find((service) => service.id === id);

// Alias c is the OAuth client. Recheck on every use, including after registration.
export const eligibleClient = `c.client_type = 'confidential' AND c.owner_account_id = 'acct_system'
  AND c.status = 'active' AND c.deleted_at IS NULL AND (
    ${services.map(({ id, callback }) => `(c.client_id = '${id}' AND
      (SELECT count(*) FROM oauth_client_redirect_uris u WHERE u.client_id = c.client_id) = 1 AND
      EXISTS (SELECT 1 FROM oauth_client_redirect_uris u WHERE u.client_id = c.client_id AND u.redirect_uri = '${callback}'))`).join(" OR ")}
  )`;

// Alias r is the recipient. Neither service may redirect events to the other.
export const approvedEndpoints = `(${services.map(({ id, host }) => `(r.client_id = '${id}'
  AND r.logout_uri = 'https://${host}/oidc/backchannel-logout'
  AND r.events_uri = 'https://${host}/oidc/security-events')`).join(" OR ")})`;
