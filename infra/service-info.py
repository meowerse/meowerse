#!/usr/bin/env python3
"""Read-only CLI over the authoritative infra/services.json service map.

Shell consumers (services.sh, deploy-guard.sh, deploy-status.sh, just helpers)
query this instead of duplicating path/script/env lists. MEOWERSE_ROOT selects
the repository root (tests); SERVICES_FILE overrides the JSON file directly.
"""
import json
import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MAX_DEPENDENCY_LAYERS = 4  # infra/cloudflare/deploy.tf models four ordered layers
ALLOWED_PROVIDERS = {"cloudflare-worker", "cloudflare-pages"}
SAFE_PATH_RE = re.compile(r"^[A-Za-z0-9_./-]+$")
SCHEMA_CMD_RE = re.compile(r"^[A-Za-z0-9_./-]+(?: [A-Za-z0-9_./-]+)*$")
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def services_file() -> Path:
    override = os.environ.get("SERVICES_FILE")
    if override:
        return Path(override)
    root = os.environ.get("MEOWERSE_ROOT")
    base = Path(root) / "infra" if root else HERE
    return base / "services.json"


def repository_root() -> Path:
    root = os.environ.get("MEOWERSE_ROOT")
    return Path(root) if root else HERE.parent


def load() -> dict:
    with services_file().open(encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or not isinstance(data.get("services"), dict):
        raise SystemExit(f"ERROR: malformed service map: {services_file()}")
    return data


def service(data: dict, name: str) -> dict:
    svc = data["services"].get(name)
    if not isinstance(svc, dict):
        known = " ".join(data.get("deployOrder", data["services"].keys()))
        raise SystemExit(f"ERROR: unknown service '{name}' (known: {known})")
    return svc


def safe_rel_path(value: object) -> bool:
    return (
        isinstance(value, str)
        and bool(value)
        and not value.startswith("/")
        and SAFE_PATH_RE.fullmatch(value) is not None
        and ".." not in Path(value).parts
    )


def validate(data: dict) -> list[str]:
    errors: list[str] = []
    root = repository_root()
    if not isinstance(data.get("version"), int) or data["version"] < 1:
        errors.append("version must be a positive integer")
    common = data.get("commonPaths")
    if not isinstance(common, list) or not common or not all(isinstance(p, str) and p for p in common):
        errors.append("commonPaths must be a non-empty string list")
    services = data["services"]
    if not services:
        errors.append("services must define at least one service")
    order = data.get("deployOrder")
    if (
        not isinstance(order, list)
        or not all(isinstance(x, str) and x for x in order)
        or sorted(order) != sorted(services.keys())
    ):
        errors.append("deployOrder must list every service exactly once")
    depends: dict[str, list[str]] = {}
    for name, svc in services.items():
        if not isinstance(svc, dict):
            errors.append(f"{name}: service must be an object")
            continue
        for key in ("paths", "preflightScripts", "requiredEnv", "dependsOn"):
            val = svc.get(key)
            if not isinstance(val, list) or not all(isinstance(x, str) and x for x in val):
                errors.append(f"{name}: {key} must be a string list")
        paths = svc.get("paths")
        if not isinstance(paths, list) or not paths:
            errors.append(f"{name}: paths must be non-empty")
        elif not all(safe_rel_path(p) for p in paths):
            errors.append(f"{name}: paths must be relative safe repository paths")
        deploy_script = svc.get("deployScript")
        if not isinstance(deploy_script, str) or not deploy_script:
            errors.append(f"{name}: deployScript must be a non-empty string")
        elif not safe_rel_path(deploy_script):
            errors.append(f"{name}: deployScript must be a relative safe path")
        elif not (root / deploy_script).is_file():
            errors.append(f"{name}: deployScript does not exist: {deploy_script}")
        provider = svc.get("provider")
        if not isinstance(provider, str) or not provider:
            errors.append(f"{name}: provider must be a non-empty string")
        elif provider not in ALLOWED_PROVIDERS:
            errors.append(f"{name}: provider '{provider}' is not supported (known: {', '.join(sorted(ALLOWED_PROVIDERS))})")
        smoke = svc.get("smoke")
        if not isinstance(smoke, str) or not smoke.strip():
            errors.append(f"{name}: smoke must be a non-empty string")
        schema = svc.get("schemaPreflight")
        if schema is not None:
            if not isinstance(schema, str) or not schema.strip():
                errors.append(f"{name}: schemaPreflight must be a non-empty string or null")
            elif not SCHEMA_CMD_RE.fullmatch(schema):
                errors.append(f"{name}: schemaPreflight contains unsupported shell characters")
        preflights = svc.get("preflightScripts")
        if isinstance(preflights, list):
            for pre in preflights:
                if not isinstance(pre, str) or not pre:
                    continue
                if not safe_rel_path(pre):
                    errors.append(f"{name}: preflight script must be a relative safe path: {pre}")
                elif not (root / pre).is_file():
                    errors.append(f"{name}: preflight script does not exist: {pre}")
        env_names = svc.get("requiredEnv")
        if isinstance(env_names, list):
            for env_name in env_names:
                if not isinstance(env_name, str) or not env_name:
                    continue
                if not ENV_NAME_RE.fullmatch(env_name):
                    errors.append(f"{name}: invalid requiredEnv name '{env_name}'")
            if len(env_names) != len(set(x for x in env_names if isinstance(x, str))):
                errors.append(f"{name}: requiredEnv contains duplicate names")
        deps = svc.get("dependsOn", [])
        if isinstance(deps, list) and all(isinstance(d, str) and d for d in deps):
            if len(deps) != len(set(deps)):
                errors.append(f"{name}: dependsOn contains duplicates")
            if name in deps:
                errors.append(f"{name}: dependsOn cannot reference itself")
            for dep in deps:
                if dep not in services:
                    errors.append(f"{name}: dependsOn references unknown service '{dep}'")
            depends[name] = deps

    # Topological validation: cycle detection, depth limit (Terraform layers) and deployOrder.
    if not errors and len(depends) == len(services):
        depths: dict[str, int] = {}
        remaining = set(services.keys())
        while remaining:
            ready = [n for n in remaining if all(d in depths for d in depends[n])]
            if not ready:
                cycle = ", ".join(sorted(remaining))
                errors.append(f"dependsOn graph has a cycle involving: {cycle}")
                break
            for n in ready:
                deps = depends[n]
                depths[n] = 0 if not deps else 1 + max(depths[d] for d in deps)
            remaining -= set(ready)
        if depths:
            layers = max(depths.values()) + 1
            if layers > MAX_DEPENDENCY_LAYERS:
                errors.append(
                    f"dependsOn graph has {layers} dependency layers; "
                    f"at most {MAX_DEPENDENCY_LAYERS} are supported by Terraform deploy.tf"
                )
        if isinstance(order, list) and all(isinstance(x, str) and x for x in order) and sorted(order) == sorted(services.keys()):
            position = {name: i for i, name in enumerate(order)}
            for name, deps in depends.items():
                for dep in deps:
                    if dep in position and position[dep] >= position[name]:
                        errors.append(
                            f"{name}: deployOrder must place dependency '{dep}' before '{name}'"
                        )
    return errors


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: service-info.py <order|services|paths|service-paths|deploy-script|preflight-scripts|schema-preflight|required-env|provider|field|validate> [service] [key]", file=sys.stderr)
        return 2
    cmd = argv[0]
    data = load()
    if cmd == "validate":
        errors = validate(data)
        if errors:
            for e in errors:
                print(f"ERROR: services.json: {e}", file=sys.stderr)
            return 1
        print(f"ok: {len(data['services'])} services, version {data['version']}")
        return 0

    if cmd == "order":
        print(" ".join(data["deployOrder"]))
        return 0
    if cmd == "services":
        print(" ".join(data["services"].keys()))
        return 0
    if not argv[1:]:
        print(f"ERROR: {cmd} requires a service name", file=sys.stderr)
        return 2
    name = argv[1]
    svc = service(data, name)
    if cmd == "service-paths":
        print(" ".join(svc["paths"]))
    elif cmd == "paths":
        print(" ".join(data["commonPaths"] + svc["paths"]))
    elif cmd == "deploy-script":
        print(svc["deployScript"])
    elif cmd == "preflight-scripts":
        print(" ".join(svc["preflightScripts"]))
    elif cmd == "schema-preflight":
        val = svc.get("schemaPreflight")
        if val is None:
            return 0
        if not isinstance(val, str) or not val.strip():
            print(f"ERROR: {name}: schemaPreflight must be a non-empty string or null", file=sys.stderr)
            return 1
        print(val)
    elif cmd == "required-env":
        for item in svc["requiredEnv"]:
            print(item)
    elif cmd == "provider":
        print(svc["provider"])
    elif cmd == "field":
        key = argv[2] if len(argv) > 2 else None
        if key not in svc:
            print(f"ERROR: {name} has no field '{key}'", file=sys.stderr)
            return 2
        val = svc[key]
        if isinstance(val, (str, type(None))):
            print("null" if val is None else val)
        else:
            print(json.dumps(val))
    else:
        print(f"ERROR: unknown command '{cmd}'", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
