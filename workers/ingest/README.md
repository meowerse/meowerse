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

Limits: 1 MiB compressed, 4 MiB decompressed, 30 stored batches per install per rolling hour, and
for all apps together 1000 batches and 4 MiB per UTC day.

| Status | Meaning | Client action |
|---|---|---|
| 201 `{"status":"stored"}` | stored | drop the batch |
| 200 `{"status":"duplicate"}` | this app, install and batch id is already stored | drop the batch |
| 400 | bad header or body | drop the batch (never succeeds) |
| 401 | wrong token or unknown app | keep, stop until the app is updated |
| 413 | over a size limit | split or drop |
| 429 `retry-after: 3600` | install or daily limit | keep, retry later |
| 5xx, network error | | keep, retry with backoff |

Error responses have no body. The WAF may also answer 429 to more than 30 requests in 10 s per IP.

## Reading

Bearer `READ_TOKEN`. No CORS.

- `GET /v1/batches?app=<name>&since=<cursor>`: `{ batches: [{id, app, installId, batchId, appVersion, receivedAt, bytes}], cursor, more }`, oldest first, 100 per page. Both parameters are optional.
- `GET /v1/batches/:id`: the gzip body.
- `DELETE /v1/batches/:id`: 204, or 404.

From any machine: put `INGEST_URL=https://ingest.alxnko.dev` and `INGEST_READ_TOKEN=...` in
`~/.meowerse-logs.env`, then `bun scripts/logs-pull.ts`. Files land in `~/meowerse-logs`
(`--out` to change; `--app presenter` to filter).

## One-time setup (owner)

Needs `CLOUDFLARE_API_TOKEN` (Workers Scripts edit, D1 edit, and for the custom domains Workers
Routes edit on both zones) and `CLOUDFLARE_ACCOUNT_ID` in the root `.env`. From `workers/ingest`:

```bash
bunx wrangler d1 create meowerse-ingest        # commit the printed database_id to wrangler.jsonc
bunx wrangler secret put UPLOAD_TOKEN_PRESENTER  # openssl rand -hex 32
bunx wrangler secret put READ_TOKEN              # a different random value
```

`secret put` on a Worker that does not exist yet asks to create it: accept. Then, from the repo root,
`just deploy-ingest` (applies `schema.sql`, then deploys). Apply `infra/cloudflare/waf.tf` with
Terraform to add the edge rate limit for the two hosts.

## Abuse

The upload token is extractable from the app, so assume a stranger has it. They can only write. Install
ids are client-chosen, so the daily caps are the real bound: the worst case is one day of rejected real
uploads and junk that ages out in 90 days. Rotate with `secret put` plus an app release.
