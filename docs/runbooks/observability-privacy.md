# Worker observability and privacy configuration

All deployed Meowerse Workers declare an explicit privacy-safe `observability` block in
`workers/*/wrangler.jsonc` (api, auth, auth-bot, edge, ingest, meowsenger):

```jsonc
"observability": {
  "enabled": true,
  "redact_query_string": true,
  "head_sampling_rate": 1,
  "logs": {
    "enabled": true,
    "head_sampling_rate": 1,
    "invocation_logs": false,
    "persist": true,
    "destinations": []
  },
  "traces": { "enabled": false }
}
```

What this does:

- Keeps application `console.log` / `console.error` operational logs (health, lifecycle, error tags)
  in Cloudflare Workers Logs, persisted with full sampling.
- Disables platform invocation logs, which otherwise default to request URL/query strings and selected
  request headers including `cf-connecting-ip`. This matters for query paths such as
  `/tg/status?ticket=...` and `/auth/callback?code=...&state=...`, and for webhook paths carrying
  `PATH_SECRET`.
- Sets `redact_query_string: true` as defence in depth if invocation logs or traces are ever enabled.
- Disables traces and declares no log/trace destinations (no Logpush/OpenTelemetry/third-party sink).

Error logs on Meowsenger fetch/callback failures and Auth journal failures emit only a safe error
code or class name (never raw driver messages, stacks, request bodies, query strings or secrets).
API/error responses are unchanged.

Schema checked against the installed Wrangler `4.173.1` `config-schema.json`
(`definitions.Observability`: `enabled`, `head_sampling_rate`, `redact_query_string`, `logs.enabled`,
`logs.head_sampling_rate`, `logs.invocation_logs`, `logs.persist`, `logs.destinations`,
`traces.enabled`). `wrangler deploy --dry-run` validates each config against that schema.

## Verification

```bash
bun run test:root
bun run observability:preflight
bun run --filter @meowerse/api-worker test
bun run --filter @meowerse/auth-worker test
bun run --filter @meowerse/meowsenger-worker test
bun run --filter @meowerse/auth-bot test
bun run --filter @meowerse/ingest-worker test
```

## Residual owner verification (after review and deploy)

This repository change does not deploy Workers or change production flags/secrets. Before relying on
these settings in production, the owner must:

1. Review and deploy each changed Worker through the normal deploy path.
2. In the Cloudflare dashboard, confirm each Worker's live Observability settings match the committed
   block: logs enabled, invocation logs OFF, query-string redaction ON, no destination configured.
   Repository config does not prove dashboard/account-level state.
3. Confirm there is no account-level Logpush job, Tail Worker or other destination exporting Worker
   logs outside Cloudflare, and record the account retention setting.
4. Spot-check app logs with `wrangler tail` (live only) to confirm app logs still appear, and check
   persisted Workers Logs in the dashboard/query (for example `cf observability tail`) to confirm
   no URL/query/header invocation metadata is persisted.
5. If future operations need invocation logs, do not flip `invocation_logs` on without an owner privacy
   review; keep `redact_query_string: true` and verify headers/IP are not retained.
