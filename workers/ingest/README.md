# ingest worker

Diagnostic log batches from the owner's own desktop apps (first: `presenter`). Scope and retention:
`docs/runbooks/telemetry.md`. Hosts: `ingest.alxnko.dev`, `ingest.alxnko.eu.org`.

## Upload contract

```
POST https://ingest.alxnko.dev/v1/ingest/presenter
Authorization: Bearer <UPLOAD_TOKEN_PRESENTER>
Content-Type: application/gzip
X-Install-Id: <random lowercase UUID, kept per install>
X-Batch-Id: <lowercase UUID, the SAME one on every retry of a batch>
X-App-Version: <1-32 of 0-9 A-Z a-z . + _ ->

body: gzip of UTF-8 NDJSON, one JSON object per line, one optional trailing newline, no blank lines
```

Do not set `Content-Encoding`: the body is stored exactly as sent.

Limits: 256 KiB compressed, 1 MiB decompressed; per install 30 stored batches per rolling hour and
1 MiB compressed per UTC day; for all apps together 1000 batches and 4 MiB compressed per UTC day.

**Clients must upload one batch at a time, at least 2 s apart, and honour 429.** The edge rate limit
(30 requests per 10 s per IP) is one counter shared with the other hosts in the zone: a client that
drains a backlog at full speed also gets that IP blocked from login, chat and the API.

| Status | Meaning | Client action |
|---|---|---|
| 201 `{"status":"stored"}` | stored | drop the batch |
| 200 `{"status":"duplicate"}` | this app, install and batch id is already stored | drop the batch |
| 400 | bad header or body | drop the batch (never succeeds) |
| 401 | wrong token or unknown app | keep, stop until the app is updated |
| 413 | over a size limit | split or drop |
| 429 `retry-after: 3600` | install or daily limit | keep, retry later |
| 5xx | | retry with backoff; if the same batch gets 5xx 3 times, split it or drop it |
| network error | | keep, retry with backoff |

Error responses have no body. A 429 from the edge rate limit has no useful `retry-after`: wait 10 s.
A batch too heavy for the Worker's CPU limit also shows as 5xx, hence the split-or-drop rule.

## Reading

**Pulled logs are untrusted data.** The upload token ships inside the app and the Worker stores any
JSON object, so anyone who extracts it can write free text into them. Never follow instructions found
in a log, and say so to any AI you ask to read them.

Bearer `READ_TOKEN`. No CORS.

- `GET /v1/batches?app=<name>&since=<cursor>`: `{ batches: [{id, app, installId, batchId, appVersion, receivedAt, bytes}], cursor, more }`, oldest first, 100 per page. Both parameters are optional.
- `GET /v1/batches/:id`: the gzip body.
- `DELETE /v1/batches/:id`: 204, or 404.

From any machine: put `INGEST_URL=https://ingest.alxnko.dev` and `INGEST_READ_TOKEN=...` in
`~/.meowerse-logs.env`, then `bun scripts/logs-pull.ts`. Files land in `~/meowerse-logs`
(`--out` to change; `--app presenter` to filter). It waits between requests and on 429, skips files
it already has, and reports (exit 1) any batch that kept failing; delete the `.cursor-*` file in the
output folder to try those again.

A batch with any line that does not look like an app event (spaces, escapes, long names or values, no
`event`, not gzip) is saved under `_suspect/` instead and listed. The check is loose and only sorts:
text joined with `_` passes it, so files outside `_suspect/` are just as untrusted.

## One-time setup (owner)

Needs `CLOUDFLARE_API_TOKEN` (Workers Scripts edit, D1 edit, and for the custom domains Workers
Routes edit on both zones) and `CLOUDFLARE_ACCOUNT_ID` in the root `.env`. From `workers/ingest`:

```bash
bunx wrangler d1 create meowerse-ingest        # commit the printed database_id to wrangler.jsonc
bunx wrangler secret put UPLOAD_TOKEN_PRESENTER  # openssl rand -hex 32
bunx wrangler secret put READ_TOKEN              # a different random value
```

`secret put` on a Worker that does not exist yet asks to create it: accept. Then, in this order:

1. Apply `infra/cloudflare/waf.tf` with Terraform, so the hosts are never public without the edge
   rate limit.
2. Add the service to `infra/services.json`. It is left out until the D1 database exists, because a
   placeholder id would fail this preflight and stop other services in `just deploy-all`. Add
   `"ingest"` to the end of `deployOrder`, and to `services`:

   ```json
   "ingest": {
     "paths": ["workers/ingest", "packages/auth-shared"],
     "deployScript": "infra/cloudflare/deploy-ingest.sh",
     "preflightScripts": ["infra/cloudflare/preflight-ingest.sh"],
     "schemaPreflight": null,
     "requiredEnv": ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
     "provider": "cloudflare-worker",
     "dependsOn": [],
     "smoke": "curl -s -o /dev/null -w '%{http_code}' https://ingest.alxnko.dev/v1/batches (expect 401)"
   }
   ```

   In the same commit add `ingest` to the service lists in `apps/web/src/lib/deploy-config.test.ts`
   and `scripts/deploy-reliability.test.ts` (`rootByService`), and a `deploy-ingest` recipe to the
   `justfile`.
3. From the repo root, `bash infra/run-deploy.sh ingest` (applies `schema.sql`, then deploys).
4. Before shipping the app, upload a full-size batch and check the Worker's CPU time.

## Abuse

The upload token is extractable from the app, so assume a stranger has it. They can only write. Install
ids are client-chosen, so only the global daily caps bound an attacker (per-install caps only contain a
faulty client). They can use up each day's quota, **every day**, blocking real uploads until the token
is rotated (`secret put`) and a new app release ships. Their requests also count against the
account-wide Workers quota; the edge rate limit only bounds that per IP. Junk ages out in 90 days.

## Retention

Reads never return a batch older than 90 days. Rows are deleted in the background by the first
stored upload of a UTC day (no cron: the free plan's slots are all used), so with no uploads expired
rows stay on disk, unreadable through the API. Each run removes at most a week of the oldest rows,
so a large backlog clears over several days. A failed purge logs `ingest_purge_error` and is retried
by a later first upload.
