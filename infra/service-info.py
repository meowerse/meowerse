#!/usr/bin/env python3
"""Read-only CLI over the authoritative infra/services.json service map.

Shell consumers (services.sh, deploy-guard.sh, deploy-status.sh, just helpers)
query this instead of duplicating path/script/env lists. MEOWERSE_ROOT selects
the repository root (tests); SERVICES_FILE overrides the JSON file directly.
"""
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def services_file() -> Path:
    override = os.environ.get("SERVICES_FILE")
    if override:
        return Path(override)
    root = os.environ.get("MEOWERSE_ROOT")
    base = Path(root) / "infra" if root else HERE
    return base / "services.json"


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


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: service-info.py <order|services|paths|service-paths|deploy-script|preflight-scripts|required-env|provider|field|validate> [service] [key]", file=sys.stderr)
        return 2
    cmd = argv[0]
    data = load()
    if cmd == "validate":
        errors: list[str] = []
        if not isinstance(data.get("version"), int) or data["version"] < 1:
            errors.append("version must be a positive integer")
        common = data.get("commonPaths")
        if not isinstance(common, list) or not common or not all(isinstance(p, str) and p for p in common):
            errors.append("commonPaths must be a non-empty string list")
        order = data.get("deployOrder")
        services = data["services"]
        if not isinstance(order, list) or sorted(order) != sorted(services.keys()):
            errors.append("deployOrder must list every service exactly once")
        for name, svc in services.items():
            if not isinstance(svc, dict):
                errors.append(f"{name}: service must be an object")
                continue
            for key in ("paths", "preflightScripts", "requiredEnv", "dependsOn"):
                val = svc.get(key)
                if not isinstance(val, list) or not all(isinstance(x, str) and x for x in val):
                    errors.append(f"{name}: {key} must be a string list")
            if not isinstance(svc.get("paths"), list) or not svc["paths"]:
                errors.append(f"{name}: paths must be non-empty")
            for key in ("deployScript", "provider"):
                if not isinstance(svc.get(key), str) or not svc[key]:
                    errors.append(f"{name}: {key} must be a non-empty string")
            if svc.get("schemaPreflight") is not None and not isinstance(svc.get("schemaPreflight"), str):
                errors.append(f"{name}: schemaPreflight must be string or null")
            for dep in svc.get("dependsOn", []):
                if dep not in services:
                    errors.append(f"{name}: dependsOn references unknown service '{dep}'")
        if errors:
            for e in errors:
                print(f"ERROR: services.json: {e}", file=sys.stderr)
            return 1
        print(f"ok: {len(services)} services, version {data['version']}")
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
        print(val if isinstance(val, (str, type(None))) else json.dumps(val))
    else:
        print(f"ERROR: unknown command '{cmd}'", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
