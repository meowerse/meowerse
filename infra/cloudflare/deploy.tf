# App/worker deploys orchestrated by Terraform.
#
# Terraform has no Northflank/wrangler providers, so this is the documented
# escape hatch: one terraform_data per service whose triggers_replace = a
# per-service source hash. When a service's source changes, its trigger changes,
# Terraform replaces the resource, and the local-exec provisioner runs that
# service's deploy script (the SAME scripts `just deploy-*` and CI use — DRY).
# Unchanged services keep their trigger and are NOT redeployed.
#
# The service list, dependency paths, common build inputs and deploy scripts
# come from the single authoritative infra/services.json (jsondecode(file(...)));
# do not duplicate the service map here.
#
# WARNING: with deploy_apps=false (the default) the for_each is empty, so a plain
# `terraform apply` shows the terraform_data.deploy[*] as STATE-ONLY destroys (no
# deploy runs, nothing is undeployed). The next apply with deploy_apps=true (`just
# deploy-all`) then recreates them and redeploys ALL services from the local checkout.
# Run it from a fresh master, or use `just deploy-<name>` for a single service.
#
# Caveat: imperative work inside declarative TF — a failed deploy fails the
# apply, with no rollback beyond redeploying a previous commit. var.deploy_apps
# defaults to false (infra-only applies); pass -var deploy_apps=true to deploy.

locals {
  service_defs = jsondecode(file("${path.module}/../services.json"))
  services = {
    for name, svc in local.service_defs.services : name => {
      # Common root build/toolchain inputs are part of every service's hash so a
      # lockfile/config change redeploys every service, matching the change plan.
      paths  = join(" ", concat(local.service_defs.commonPaths, svc.paths))
      script = svc.deployScript
    }
  }
}

# Per-service source hash (only evaluated when deploy_apps = true).
data "external" "version" {
  for_each = var.deploy_apps ? local.services : {}
  program  = ["bash", "${path.module}/../version-hash.sh"]
  query    = { paths = each.value.paths }
}

resource "terraform_data" "deploy" {
  for_each         = var.deploy_apps ? local.services : {}
  triggers_replace = data.external.version[each.key].result.hash

  provisioner "local-exec" {
    working_dir = "${path.module}/../.."
    interpreter = ["bash", "-c"]
    command     = "set -a; source .env; set +a; bash ${each.value.script}"
  }
}
