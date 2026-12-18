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
# Ordering: dependsOn is enforced with ordered Terraform layers (layer 0 has no
# dependencies; layer N depends_on layer N-1). Within a layer independent
# services can deploy in parallel; infra/deploy-record.ts locks the shared
# deploy-state file so parallel local-exec writes cannot lose records. The
# dependency graph is validated by infra/service-info.py validate and checked
# again by the precondition below (acyclic, <= 4 layers, dependencies known).
#
# WARNING: with deploy_apps=false (the default) the for_each is empty, so a plain
# `terraform apply` shows the terraform_data.deploy_* resources as STATE-ONLY
# destroys (no deploy runs, nothing is undeployed). The next apply with
# deploy_apps=true (`just deploy-all`) then recreates them and redeploys ALL
# services from the local checkout. Run it from a fresh master, or use
# `just deploy-<name>` for a single service.
#
# Caveat: imperative work inside declarative TF — a failed deploy fails the
# apply, with no rollback beyond redeploying a previous commit. var.deploy_apps
# defaults to false (infra-only applies); pass -var deploy_apps=true to deploy.

locals {
  service_defs  = jsondecode(file("${path.module}/../services.json"))
  services_raw  = local.service_defs.services
  service_names = keys(local.services_raw)
  services = {
    for name, svc in local.services_raw : name => {
      # Common root build/toolchain inputs are part of every service's hash so a
      # lockfile/config change redeploys every service, matching the change plan.
      paths  = join(" ", concat(local.service_defs.commonPaths, svc.paths))
      script = svc.deployScript
    }
  }
  # Repeated passes compute the longest dependency path over at most 4 layers.
  # If the graph has a cycle, an unknown dependency, or needs >4 layers, the
  # passes keep changing (or exceed 3) and local.graph_ok fails the precondition.
  depth_0 = { for name, _ in local.services_raw : name => - 1 }
  depth_1 = { for name, svc in local.services_raw : name => 1 + max(concat([-1], [for d in svc.dependsOn : lookup(local.depth_0, d, -1)])...) }
  depth_2 = { for name, svc in local.services_raw : name => 1 + max(concat([-1], [for d in svc.dependsOn : lookup(local.depth_1, d, -1)])...) }
  depth_3 = { for name, svc in local.services_raw : name => 1 + max(concat([-1], [for d in svc.dependsOn : lookup(local.depth_2, d, -1)])...) }
  depth_4 = { for name, svc in local.services_raw : name => 1 + max(concat([-1], [for d in svc.dependsOn : lookup(local.depth_3, d, -1)])...) }
  depth_5 = { for name, svc in local.services_raw : name => 1 + max(concat([-1], [for d in svc.dependsOn : lookup(local.depth_4, d, -1)])...) }
  deps_known = alltrue([
    for name, svc in local.services_raw : alltrue([
      for d in svc.dependsOn : contains(local.service_names, d)
    ])
  ])
  depth_stable = alltrue([
    for name, d in local.depth_5 : d == lookup(local.depth_4, name, -2)
  ])
  depth_layers_ok = alltrue([
    for name, d in local.depth_4 : d >= 0 && d <= 3
  ])
  graph_ok = local.deps_known && local.depth_stable && local.depth_layers_ok
  layer_0  = { for name, d in local.depth_4 : name => local.services[name] if d == 0 }
  layer_1  = { for name, d in local.depth_4 : name => local.services[name] if d == 1 }
  layer_2  = { for name, d in local.depth_4 : name => local.services[name] if d == 2 }
  layer_3  = { for name, d in local.depth_4 : name => local.services[name] if d == 3 }
}

# Per-service source hash (only evaluated when deploy_apps = true).
data "external" "version" {
  for_each = var.deploy_apps ? local.services : {}
  program  = ["bash", "${path.module}/../version-hash.sh"]
  query    = { paths = each.value.paths }
}

resource "terraform_data" "deploy_graph_guard" {
  count = var.deploy_apps ? 1 : 0

  lifecycle {
    precondition {
      condition     = local.graph_ok
      error_message = "services.json dependsOn graph is invalid (cycle, unknown service, or >4 dependency layers); run python3 infra/service-info.py validate."
    }
  }
}

resource "terraform_data" "deploy_0" {
  for_each         = var.deploy_apps ? local.layer_0 : {}
  depends_on       = [terraform_data.deploy_graph_guard]
  triggers_replace = data.external.version[each.key].result.hash

  provisioner "local-exec" {
    working_dir = "${path.module}/../.."
    interpreter = ["bash", "-c"]
    command     = "set -a; source .env; set +a; bash ${each.value.script}"
  }
}

resource "terraform_data" "deploy_1" {
  for_each         = var.deploy_apps ? local.layer_1 : {}
  depends_on       = [terraform_data.deploy_0]
  triggers_replace = data.external.version[each.key].result.hash

  provisioner "local-exec" {
    working_dir = "${path.module}/../.."
    interpreter = ["bash", "-c"]
    command     = "set -a; source .env; set +a; bash ${each.value.script}"
  }
}

resource "terraform_data" "deploy_2" {
  for_each         = var.deploy_apps ? local.layer_2 : {}
  depends_on       = [terraform_data.deploy_1]
  triggers_replace = data.external.version[each.key].result.hash

  provisioner "local-exec" {
    working_dir = "${path.module}/../.."
    interpreter = ["bash", "-c"]
    command     = "set -a; source .env; set +a; bash ${each.value.script}"
  }
}

resource "terraform_data" "deploy_3" {
  for_each         = var.deploy_apps ? local.layer_3 : {}
  depends_on       = [terraform_data.deploy_2]
  triggers_replace = data.external.version[each.key].result.hash

  provisioner "local-exec" {
    working_dir = "${path.module}/../.."
    interpreter = ["bash", "-c"]
    command     = "set -a; source .env; set +a; bash ${each.value.script}"
  }
}
