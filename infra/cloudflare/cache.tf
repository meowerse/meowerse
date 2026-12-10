# Edge Cache Rules for public, static/near-static GETs.
#
# WHY: a Worker's own Response is NOT written to Cloudflare's edge cache by default —
# Cache-Control only instructs the browser. So every hit to /jwks, discovery,
# /api/push/key, GET /api/meows is a full WORKER INVOCATION even though the payload is
# static/near-static. A zone Cache Rule (free plan) marks these cache-eligible so the
# edge serves a HIT WITHOUT invoking the worker — removing them from the worker-
# invocation attack surface (they no longer count against the 100k/day quota when hot)
# and making them faster.
#
# TTL = respect_origin: each endpoint's own Cache-Control drives the edge TTL (jwks +
# discovery = 1h, /api/meows = 10s, /api/push/key = its own). GET only (writes/POST are
# never cached). SAFETY: /jwks + discovery are served with `Access-Control-Allow-Origin:
# *` (no reflected-Origin, no credentials) by the worker, so a shared cached entry can't
# leak one origin's CORS to another — apply AFTER that auth change is live. The edge cache
# key does not vary on `Vary: Origin`, so every path matched here must emit static CORS
# (`*`, no credentials, no Vary) or be no-store; see README.md "Cache rules vs CORS".

variable "enable_cache_rules" {
  type        = bool
  default     = true
  description = "Create the edge Cache Rule that offloads public GETs from the workers. Set false if a free-plan apply rejects the ruleset."
}

resource "cloudflare_ruleset" "edge_cache" {
  count   = var.enable_cache_rules ? 1 : 0
  zone_id = var.cloudflare_zone_id
  name    = "meowerse edge cache for public GETs"
  kind    = "zone"
  phase   = "http_request_cache_settings"

  rules = [{
    ref         = "cache_public_gets"
    description = "Edge-cache public static/near-static GETs (jwks, discovery, push key, meows) so they don't invoke the worker"
    expression  = "(http.request.method eq \"GET\") and (((http.host in {\"auth.alxnko.eu.org\" \"auth.alxnko.dev\"}) and http.request.uri.path in {\"/jwks\" \"/.well-known/openid-configuration\" \"/.well-known/jwks.json\"}) or ((http.host in {\"meowsenger.alxnko.eu.org\" \"meowsenger.alxnko.dev\"}) and http.request.uri.path eq \"/api/push/key\") or ((http.host in {\"api.meow.alxnko.eu.org\" \"api.meow.alxnko.dev\"}) and http.request.uri.path eq \"/api/meows\"))"
    action      = "set_cache_settings"
    action_parameters = {
      cache = true
      edge_ttl = {
        mode = "respect_origin"
      }
      browser_ttl = {
        mode = "respect_origin"
      }
    }
  }]
}

# --- alxnko.dev zone -------------------------------------------------------------
# The rules above live in the alxnko.eu.org zone, where the *.alxnko.dev hosts never
# arrive (eu.org redirects to .dev at the edge). Real traffic is served from the
# alxnko.dev zone, so it gets its own entrypoint ruleset (one per zone+phase). The
# worker-GET rule is restricted to .dev hostnames; the Pages rules add what a Pages
# `_headers` file cannot do: Cloudflare ignores Cache-Control on .glb and on HTML unless
# a Cache Rule marks them eligible (curl: cf-cache-status DYNAMIC).
#
# HTML: fixed 60s edge TTL (NOT respect_origin = s-maxage 3600): a deploy removes the old
# content-hashed /_astro and /scene files, so stale HTML pointing at them would 404 its
# scripts for the whole TTL. Browsers still revalidate (max-age=0).
# Hashed assets: respect_origin (1y immutable). /scene/manifest.json (.json) is not matched.

locals {
  dev_pages_hosts = "http.host in {\"alxnko.dev\" \"meow.alxnko.dev\"}"
}

resource "cloudflare_ruleset" "edge_cache_dev" {
  count   = var.enable_cache_rules && var.cloudflare_zone_id_dev != "" ? 1 : 0
  zone_id = var.cloudflare_zone_id_dev
  name    = "meowerse edge cache (alxnko.dev)"
  kind    = "zone"
  phase   = "http_request_cache_settings"

  rules = [
    {
      ref         = "cache_public_gets"
      description = "Edge-cache public static/near-static worker GETs (jwks, discovery, push key, meows) so they don't invoke the worker"
      expression  = "(http.request.method eq \"GET\") and (((http.host eq \"auth.alxnko.dev\") and http.request.uri.path in {\"/jwks\" \"/.well-known/openid-configuration\" \"/.well-known/jwks.json\"}) or ((http.host eq \"meowsenger.alxnko.dev\") and http.request.uri.path eq \"/api/push/key\") or ((http.host eq \"api.meow.alxnko.dev\") and http.request.uri.path eq \"/api/meows\"))"
      action      = "set_cache_settings"
      action_parameters = {
        cache       = true
        edge_ttl    = { mode = "respect_origin" }
        browser_ttl = { mode = "respect_origin" }
      }
    },
    {
      ref         = "cache_pages_hashed_assets"
      description = "Pages: content-hashed build output and scene assets (glb/webp/avif), immutable per origin headers"
      expression  = "(http.request.method eq \"GET\") and (${local.dev_pages_hosts}) and ((starts_with(http.request.uri.path, \"/_astro/\")) or (starts_with(http.request.uri.path, \"/scene/\") and http.request.uri.path.extension in {\"glb\" \"webp\" \"avif\"}))"
      action      = "set_cache_settings"
      action_parameters = {
        cache       = true
        edge_ttl    = { mode = "respect_origin" }
        browser_ttl = { mode = "respect_origin" }
      }
    },
    {
      ref         = "cache_pages_html"
      description = "Pages: HTML cached 60s at the edge (short so a deploy is never stale for long); browsers revalidate"
      expression  = "(http.request.method eq \"GET\") and (${local.dev_pages_hosts}) and (http.request.uri.path.extension in {\"\" \"html\"})"
      action      = "set_cache_settings"
      action_parameters = {
        cache = true
        edge_ttl = {
          mode    = "override_origin"
          default = 60
        }
        browser_ttl = { mode = "respect_origin" }
      }
    },
  ]
}
