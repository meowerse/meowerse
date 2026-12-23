# infra/cloudflare — Terraform

The single Terraform root (Cloudflare is the only provider managed by TF).
State lives in Terraform Cloud (HCP), workspace execution mode = Local.

## Files
- `versions.tf` — TF + provider versions, `cloud {}` backend
- `providers.tf` — Cloudflare provider (token from env)
- `variables.tf` — inputs + `enable_r2` gate
- `zone.tf` — zone data source (read-only)
- `r2.tf` — R2 bucket, gated behind `enable_r2`
- `outputs.tf` — zone + r2 outputs
- `pages.tf`, `dns.tf` — added at the deploy step (need real Pages/Northflank hostnames)

## Not managed here
- **Worker `bot0`** — owned by wrangler (`workers/edge/`), not TF, to avoid state
  churn on every code byte.
- **Turso / Northflank** — own tooling, see `../turso` and `../northflank`.

## Run
```bash
set -a; source ../../.env; set +a            # CF token, TFC token, org, workspace
export TF_VAR_cloudflare_account_id="$CLOUDFLARE_ACCOUNT_ID"
export TF_VAR_cloudflare_zone_id="$CLOUDFLARE_ZONE_ID"
export TF_VAR_cloudflare_zone_id_dev="$CLOUDFLARE_ZONE_ID_DEV"   # alxnko.dev zone (optional; empty = skip its cache/ratelimit rulesets)
terraform init      # state in TFC (org/workspace from env)
terraform plan
terraform apply     # infra only: deploy_apps defaults to false
```

## App deploys (`deploy_apps`)
`deploy_apps` defaults to **false**, so an infra reconcile never redeploys the apps/workers
(`deploy.tf`). To also deploy services whose source changed: `terraform apply -var deploy_apps=true`
(this is what `just deploy-all` runs; needs bun + wrangler + `.env`). The Terraform service map is
read from `../services.json` (api, worker, web, auth, auth-bot, meowsenger, ingest) with common root build
inputs included in each hash. `dependsOn` is enforced via Terraform dependency layers
(`deploy_0..3`; layer 1 waits for layer 0), so auth deploys before auth-bot and meowsenger;
independent services within one layer can deploy in parallel and `infra/deploy-record.ts` locks
the shared state file. Individual services: `just deploy-<name>`. See
`docs/runbooks/deployment-reliability.md`.

**Warning:** with the default (false) a plain `terraform apply` shows the `terraform_data.deploy_0` through `terraform_data.deploy_3`
resources as state-only destroys (nothing is deployed or undeployed). The next `just deploy-all` then
recreates them and redeploys **all** services from the local checkout, so run it from a fresh master,
or use `just deploy-<name>` for one service.

**Never apply with an empty `cloudflare_zone_id_dev`:** empty means "alxnko.dev not managed", so the plan
would DESTROY `edge_cache_dev` and the dev rate-limit ruleset. `just deploy-all` exports
`TF_VAR_cloudflare_zone_id_dev` from `CLOUDFLARE_ZONE_ID_DEV` in `.env`; check the plan shows no
`*_dev` destroys. (No `validation` added: empty is a legitimate "skip" value.)

## Enabling R2 later
1. Add a payment method + enable R2 in the Cloudflare dashboard.
2. `terraform apply -var enable_r2=true`.
3. (Optional) migrate TF state from TFC to R2's S3-compatible backend.

## Cache rules vs CORS (`cache.tf`)
The zone Cache Rules use `respect_origin`, and Cloudflare's edge cache key does **not** vary on
`Vary: Origin`. A cached path that reflects the request `Origin` would therefore serve the first
caller's `Access-Control-Allow-Origin` to everyone (or none, if the first caller had no/unlisted Origin)
until the TTL expires. Audit of the cached paths (2026-12-10):

| Path | Worker CORS | Edge-cached? | Verdict |
|---|---|---|---|
| auth `/jwks`, `/.well-known/*` | `ACAO: *`, no credentials, no Vary | yes (1h) | safe |
| meowsenger `/api/push/key` | reflected Origin + `Vary: Origin`, but `Cache-Control: no-store` | no (respect_origin honours no-store) | safe; rule is a no-op. Never loosen its Cache-Control without making CORS static |
| api `/api/meows` GET | was reflected Origin + `Vary: Origin`, `max-age=10` | yes (10s) | **potential defect**: the edge cache may serve the first caller's ACAO. Fixed to `ACAO: *`, no credentials, no Vary; safe under either cache model (no in-repo client sends credentials; tests in `index.test.ts`, `cache_db.test.ts`) |

Rule for any new cached path: static CORS (`*`, no credentials, no Vary) or `no-store`.

Post-deploy manual check (not run by CI; run against production after the api worker deploys):
```bash
for o in https://meow.alxnko.dev https://other.example; do
  curl -sI -H "Origin: $o" https://api.meow.alxnko.dev/api/meows | grep -iE 'cf-cache-status|access-control|vary|cache-control'
done   # repeat until cf-cache-status: HIT; expect access-control-allow-origin: * for both, no vary: origin
curl -sI -H 'Origin: https://meow.alxnko.dev' https://auth.alxnko.dev/jwks | grep -iE 'cf-cache-status|access-control|vary'
curl -sI -H 'Origin: https://meow.alxnko.dev' https://meowsenger.alxnko.dev/api/push/key | grep -iE 'cf-cache-status|cache-control'   # expect no HIT
```
