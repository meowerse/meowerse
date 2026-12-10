# Supplied via environment: TF_VAR_cloudflare_account_id, TF_VAR_cloudflare_zone_id,
# TF_VAR_cloudflare_zone_id_dev (optional)
# (sourced from the gitignored .env). CLOUDFLARE_API_TOKEN is read by the provider.

variable "cloudflare_account_id" {
  type        = string
  description = "Cloudflare account ID"
}

variable "cloudflare_zone_id" {
  type        = string
  description = "Zone ID for alxnko.eu.org"
}

variable "cloudflare_zone_id_dev" {
  type        = string
  default     = ""
  description = "Zone ID for alxnko.dev (set via TF_VAR_cloudflare_zone_id_dev). Empty = the alxnko.dev zone is not managed: its edge cache + rate-limit rulesets are skipped."
}

variable "enable_r2" {
  type        = bool
  default     = false
  description = "R2 needs a payment method even on the free tier. Keep false until enabled in the dashboard; true brings R2 into plan/apply."
}

variable "r2_bucket_name" {
  type        = string
  default     = "meowerse-media"
  description = "R2 bucket for object storage (only created when enable_r2 = true)."
}

variable "deploy_apps" {
  type        = bool
  default     = false
  description = <<-EOT
    Default false: an infra reconcile (DNS/R2/cache/WAF) never redeploys apps.
    When true, `terraform apply` also deploys app/worker code whose source
    changed since the last apply (via terraform_data + local-exec calling the
    deploy scripts). Opt in with `terraform apply -var deploy_apps=true`
    (`just deploy-all` does this). Requires local tooling: bun + wrangler, and
    a populated .env.
  EOT
}

