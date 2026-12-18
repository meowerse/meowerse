#!/usr/bin/env bash
# Shared service metadata accessors backed by the authoritative
# infra/services.json (via service-info.py). Sourced by record-deploy.sh,
# deploy-status.sh and deploy-guard.sh so "deployed version", dirty checks and
# change planning use the SAME paths: common root build inputs + service paths.
#
# MEOWERSE_ROOT overrides the JSON location for tests (see service-info.py).
services_list() {
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  python3 "$here/service-info.py" order
}

_service_info() {
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  python3 "$here/service-info.py" "$@"
}

# Effective paths of a service: common build inputs + service-specific paths.
service_paths() {
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  python3 "$here/service-info.py" paths "$1"
}

# Full SHA of the last commit that touched a service's effective paths.
service_source_commit() {
  local root="$1" svc="$2" paths_arg
  local -a path_arr
  paths_arg="$(service_paths "$svc")"
  read -r -a path_arr <<<"$paths_arg"
  git -C "$root" log -1 --format=%H -- "${path_arr[@]}" 2>/dev/null || echo none
}

# Short SHA (7) of the last commit that touched a service's effective paths.
service_source_sha() {
  local root="$1" svc="$2" full
  full="$(service_source_commit "$root" "$svc")"
  if [ "$full" = none ] || [ -z "$full" ]; then echo none; else echo "${full:0:7}"; fi
}

# "YES" if a service has uncommitted changes in its effective paths, else "no".
service_dirty() {
  local root="$1" svc="$2" paths_arg
  local -a path_arr
  paths_arg="$(service_paths "$svc")"
  read -r -a path_arr <<<"$paths_arg"
  if git -C "$root" status --porcelain -- "${path_arr[@]}" | grep -q .; then echo YES; else echo no; fi
}
