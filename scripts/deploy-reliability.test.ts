import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const INFRA = join(ROOT, "infra");
const SERVICES_JSON = join(INFRA, "services.json");
const GUARD = join(INFRA, "deploy-guard.sh");
const STATUS = join(INFRA, "deploy-status.sh");
const PLAN = join(ROOT, "scripts", "deploy-plan.ts");

type Svc = { paths: string[]; deployScript: string; preflightScripts: string[]; schemaPreflight: string | null; requiredEnv: string[]; provider: string; dependsOn: string[]; smoke: string };
type ServicesFile = { version: number; commonPaths: string[]; deployOrder: string[]; services: Record<string, Svc> };
const services = JSON.parse(readFileSync(SERVICES_JSON, "utf8")) as ServicesFile;

function sp(cmd: string, args: string[], cwd: string, env: Record<string, string | undefined> = {}) {
  return spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "meowerse-deploy-test-"));
  expect(sp("git", ["init", "-q"], dir).status).toBe(0);
  expect(sp("git", ["config", "user.email", "test@example.invalid"], dir).status).toBe(0);
  expect(sp("git", ["config", "user.name", "Deploy Test"], dir).status).toBe(0);
  mkdirSync(join(dir, "infra"), { recursive: true });
  cpSync(SERVICES_JSON, join(dir, "infra", "services.json"));
  for (const p of services.commonPaths) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    const content = p === "bunfig.toml" ? "[test]\n" : p === "bun.lock" ? "" : "{}\n";
    writeFileSync(join(dir, p), content);
  }
  for (const svc of Object.values(services.services)) {
    for (const p of svc.paths) {
      mkdirSync(join(dir, p), { recursive: true });
      writeFileSync(join(dir, p, "index.txt"), `initial:${p}\n`);
    }
  }
  return dir;
}

function commitAll(dir: string, message: string): string {
  expect(sp("git", ["add", "-A"], dir).status).toBe(0);
  const c = sp("git", ["commit", "-q", "-m", message], dir);
  expect(c.status, c.stderr).toBe(0);
  return sp("git", ["rev-parse", "HEAD"], dir).stdout.trim();
}

function cleanup(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

test("service map is valid and workspace dependency closures are covered", () => {
  const r = sp("python3", [join(ROOT, "infra", "service-info.py"), "validate"], ROOT);
  expect(r.status, r.stderr).toBe(0);
  expect(services.commonPaths).toEqual(["bun.lock", "package.json", "tsconfig.base.json", "bunfig.toml", "turbo.json"]);
  expect(services.services["auth-bot"]?.paths).toEqual(["workers/auth-bot", "packages/auth-shared"]);
  expect(services.services.api?.paths).toContain("packages/ts-shared");
  expect(services.services.auth?.dependsOn).toEqual([]);
  expect(services.services["auth-bot"]?.dependsOn).toEqual(["auth"]);
  expect(services.services.meowsenger?.dependsOn).toEqual(["auth"]);
  // meowsenger preflight handles its D1 schema check; no duplicate schema command.
  expect(services.services.meowsenger?.schemaPreflight).toBeNull();
  expect(services.services.auth?.schemaPreflight).toBe("bun workers/auth/scripts/schema-preflight.ts --deploy-check");

  // Derive the real workspace:* closure from package.json manifests and require the map to cover it.
  const pkgByDir = new Map<string, { name: string; deps: string[] }>();
  const nameByDir = new Map<string, string>();
  for (const [pkgFile, dir] of [
    ...["apps", "packages", "workers"].flatMap((base) =>
      [...new Set(
        spawnSync("find", [join(ROOT, base), "-maxdepth", "2", "-name", "package.json", "-not", "-path", "*/node_modules/*"], { encoding: "utf8" })
          .stdout.split("\n")
          .filter(Boolean)
          .map((f) => dirname(f))
          .map((d) => [join(d, "package.json"), d.slice(ROOT.length + 1)] as [string, string]),
      )],
    ),
  ]) {
    if (!existsSync(pkgFile)) continue;
    const p = JSON.parse(readFileSync(pkgFile, "utf8")) as { name: string; dependencies?: Record<string, string> };
    const deps = Object.entries(p.dependencies ?? {}).filter(([, v]) => String(v).startsWith("workspace:")).map(([k]) => k);
    pkgByDir.set(dir, { name: p.name, deps });
    nameByDir.set(p.name, dir);
  }
  const closure = (dir: string): string[] => {
    const seen = new Set<string>();
    const stack = [dir];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const meta = pkgByDir.get(cur);
      if (!meta) continue;
      for (const dep of meta.deps) {
        const depDir = nameByDir.get(dep);
        if (depDir) stack.push(depDir);
      }
    }
    return [...seen];
  };
  const rootByService: Record<string, string[]> = {
    api: ["workers/api"],
    worker: ["workers/edge"],
    web: ["apps/web"],
    auth: ["workers/auth", "apps/auth-web"],
    "auth-bot": ["workers/auth-bot"],
    meowsenger: ["workers/meowsenger", "apps/meowsenger-web"],
    ingest: ["workers/ingest"],
  };
  for (const [svc, roots] of Object.entries(rootByService)) {
    const needed = new Set(roots.flatMap((r) => closure(r)));
    for (const dir of needed) expect(services.services[svc]!.paths, `${svc} must include workspace dep ${dir}`).toContain(dir);
  }
  // brand is a non-package asset dependency for the UI-bearing services.
  for (const svc of ["web", "auth", "meowsenger"]) expect(services.services[svc]!.paths).toContain("packages/brand");
});

test("service-info validate rejects dependency cycles, non-topological deployOrder and overlarge depth", () => {
  const makeFixture = (mutate: (map: any) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "meowerse-map-"));
    mkdirSync(join(dir, "infra"), { recursive: true });
    writeFileSync(join(dir, "infra", "deploy-a.sh"), "#!/usr/bin/env bash\nexit 0\n");
    writeFileSync(join(dir, "infra", "preflight-a.sh"), "#!/usr/bin/env bash\nexit 0\n");
    const map: any = {
      version: 1,
      commonPaths: ["package.json"],
      deployOrder: ["a", "b"],
      services: {
        a: {
          paths: ["workers/a"],
          deployScript: "infra/deploy-a.sh",
          preflightScripts: ["infra/preflight-a.sh"],
          schemaPreflight: "bun schema.ts --check",
          requiredEnv: ["TOKEN"],
          provider: "cloudflare-worker",
          dependsOn: [],
          smoke: "curl",
        },
        b: {
          paths: ["workers/b"],
          deployScript: "infra/deploy-a.sh",
          preflightScripts: [],
          schemaPreflight: null,
          requiredEnv: [],
          provider: "cloudflare-pages",
          dependsOn: ["a"],
          smoke: "curl",
        },
      },
    };
    mutate(map);
    writeFileSync(join(dir, "infra", "services.json"), JSON.stringify(map));
    return dir;
  };
  const run = (dir: string) =>
    sp("python3", [join(INFRA, "service-info.py"), "validate"], ROOT, { MEOWERSE_ROOT: dir });

  let dir = makeFixture(() => {});
  try {
    const ok = run(dir);
    expect(ok.status, ok.stderr).toBe(0);
  } finally {
    cleanup(dir);
  }

  dir = makeFixture((m) => {
    m.services.a.dependsOn = ["b"];
  });
  try {
    const r = run(dir);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("cycle");
  } finally {
    cleanup(dir);
  }

  dir = makeFixture((m) => {
    m.deployOrder = ["b", "a"];
  });
  try {
    const r = run(dir);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("deployOrder must place dependency 'a' before 'b'");
  } finally {
    cleanup(dir);
  }

  dir = makeFixture((m) => {
    m.services.b.dependsOn = ["missing"];
  });
  try {
    const r = run(dir);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("unknown service 'missing'");
  } finally {
    cleanup(dir);
  }

  dir = makeFixture((m) => {
    m.deployOrder = ["a", "b", "c", "d", "e"];
    for (const name of ["c", "d", "e"]) {
      m.services[name] = {
        ...m.services.b,
        dependsOn: [name === "c" ? "b" : name === "d" ? "c" : "d"],
      };
    }
  });
  try {
    const r = run(dir);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("dependency layers");
  } finally {
    cleanup(dir);
  }
});

test("change plan handles accumulated multi-commit changes, shared paths and deploy order", () => {
  const dir = makeRepo();
  try {
    const base = commitAll(dir, "base");
    mkdirSync(join(dir, "workers/api"), { recursive: true });
    writeFileSync(join(dir, "workers/api/a.ts"), "a\n");
    commitAll(dir, "api change");
    mkdirSync(join(dir, "workers/auth-bot"), { recursive: true });
    writeFileSync(join(dir, "workers/auth-bot/b.ts"), "b\n");
    commitAll(dir, "auth-bot change");
    mkdirSync(join(dir, "packages/ui"), { recursive: true });
    writeFileSync(join(dir, "packages/ui/u.ts"), "u\n");
    const beforeShared = commitAll(dir, "ui change");
    mkdirSync(join(dir, "packages/ts-shared"), { recursive: true });
    writeFileSync(join(dir, "packages/ts-shared/t.ts"), "t\n");
    const head = commitAll(dir, "ts-shared change");

    const planFile = join(dir, "plan.json");
    const stepsFile = join(dir, "steps.tsv");
    const ghOut = join(dir, "gh.out");
    const r = sp("bun", [PLAN, "--base", base, "--plan-out", planFile, "--steps-out", stepsFile, "--github-output", ghOut], dir);
    expect(r.status, r.stderr).toBe(0);
    const plan = JSON.parse(readFileSync(planFile, "utf8"));
    expect(plan.base).toBe(base);
    expect(plan.head).toBe(head);
    expect(plan.changedFiles).toEqual([
      "packages/ts-shared/t.ts", "packages/ui/u.ts", "workers/api/a.ts", "workers/auth-bot/b.ts",
    ]);
    expect(plan.changedServices).toEqual(["api", "web", "auth", "auth-bot", "meowsenger"]);
    expect(plan.services.worker.changed).toBe(false);
    expect(plan.services.api.changed).toBe(true); // accumulated earlier commit, not just HEAD~1
    expect(plan.services.meowsenger.changed).toBe(true); // via packages/ts-shared
    const steps = readFileSync(stepsFile, "utf8").trim().split("\n").map((l) => l.split("\t"));
    expect(steps.map((s) => s[0])).toEqual(["api", "web", "auth", "auth-bot", "meowsenger"]);
    expect(steps.every(([svc, script]) => script === services.services[svc!]!.deployScript)).toBe(true);
    expect(steps.findIndex(([s]) => s === "auth")).toBeLessThan(steps.findIndex(([s]) => s === "auth-bot"));
    const gh = readFileSync(ghOut, "utf8");
    expect(gh).toContain(`base=${base}`);
    expect(gh).toContain(`head=${head}`);
    expect(gh).toContain("api=1");
    expect(gh).toContain("worker=0");
    expect(gh).toContain("auth_bot=1");
    expect(gh).toContain("changed_services=api,web,auth,auth-bot,meowsenger");

    // ts-shared alone affects api + meowsenger only.
    const sharedPlanFile = join(dir, "shared-plan.json");
    const r2 = sp("bun", [PLAN, "--base", beforeShared, "--head", head, "--plan-out", sharedPlanFile], dir);
    expect(r2.status, r2.stderr).toBe(0);
    const sharedPlan = JSON.parse(readFileSync(sharedPlanFile, "utf8"));
    expect(sharedPlan.changedServices).toEqual(["api", "meowsenger"]);
    expect(sharedPlan.services.web.changed).toBe(false);
  } finally {
    cleanup(dir);
  }
});

test("change plan detects renames on both old and new service paths (no rename collapsing)", () => {
  const dir = makeRepo();
  const outDir = mkdtempSync(join(tmpdir(), "meowerse-plan-out-"));
  try {
    writeFileSync(join(dir, "workers/api/moved.ts"), "export const x = 1;\n");
    const base = commitAll(dir, "base with api file");
    expect(sp("git", ["mv", "workers/api/moved.ts", "workers/auth-bot/moved.ts"], dir).status).toBe(0);
    const head = commitAll(dir, "rename api file to auth-bot");
    const planFile = join(outDir, "rename-plan.json");
    const r = sp("bun", [PLAN, "--base", base, "--head", head, "--plan-out", planFile], dir);
    expect(r.status, r.stderr).toBe(0);
    const plan = JSON.parse(readFileSync(planFile, "utf8"));
    expect(plan.changedFiles).toEqual(["workers/api/moved.ts", "workers/auth-bot/moved.ts"]);
    expect(plan.services.api.changed).toBe(true);
    expect(plan.services["auth-bot"].changed).toBe(true);
    expect(plan.changedServices).toEqual(["api", "auth-bot"]);

    // Deletion also marks the old service changed.
    expect(sp("git", ["rm", "-q", "workers/api/index.txt"], dir).status).toBe(0);
    const deleted = commitAll(dir, "delete api file");
    const delFile = join(outDir, "delete-plan.json");
    const rDel = sp("bun", [PLAN, "--base", head, "--head", deleted, "--plan-out", delFile], dir);
    expect(rDel.status, rDel.stderr).toBe(0);
    const delPlan = JSON.parse(readFileSync(delFile, "utf8"));
    expect(delPlan.changedFiles).toEqual(["workers/api/index.txt"]);
    expect(delPlan.services.api.changed).toBe(true);
    expect(delPlan.services["auth-bot"].changed).toBe(false);
  } finally {
    cleanup(dir);
    cleanup(outDir);
  }
});

test("change plan marks all services changed on common root inputs", () => {
  const dir = makeRepo();
  try {
    const base = commitAll(dir, "base");
    writeFileSync(join(dir, "bun.lock"), "changed\n");
    const head = commitAll(dir, "lockfile");
    const planFile = join(dir, "plan.json");
    const r = sp("bun", [PLAN, "--base", base, "--head", head, "--plan-out", planFile], dir);
    expect(r.status, r.stderr).toBe(0);
    const plan = JSON.parse(readFileSync(planFile, "utf8"));
    expect(plan.commonChanged).toBe(true);
    expect(plan.changedServices).toEqual(services.deployOrder);
  } finally {
    cleanup(dir);
  }
});

test("change plan rejects missing, invalid, non-ancestor base and stale head (no HEAD~1 fallback)", () => {
  const dir = makeRepo();
  try {
    const base = commitAll(dir, "base");
    writeFileSync(join(dir, "workers/api/x.ts"), "x\n");
    const head = commitAll(dir, "second");

    const missing = sp("bun", [PLAN], dir);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("--base <sha> is required");

    const empty = sp("bun", [PLAN, "--base", ""], dir);
    expect(empty.status).not.toBe(0);
    expect(empty.stderr).toContain("--base <sha> is required");

    const zero = sp("bun", [PLAN, "--base", "0".repeat(40)], dir);
    expect(zero.status).not.toBe(0);
    expect(zero.stderr).toContain("all-zero");

    const invalid = sp("bun", [PLAN, "--base", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"], dir);
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toContain("not a valid commit");

    const stale = sp("bun", [PLAN, "--base", base, "--head", base], dir);
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain("stale candidate");

    expect(sp("git", ["checkout", "-q", "-b", "side", base], dir).status).toBe(0);
    writeFileSync(join(dir, "side.txt"), "side\n");
    const side = commitAll(dir, "side");
    expect(sp("git", ["checkout", "-q", "master"], dir).status).toBe(0);
    const notAncestor = sp("bun", [PLAN, "--base", side, "--head", head], dir);
    expect(notAncestor.status).not.toBe(0);
    expect(notAncestor.stderr).toContain("is not an ancestor");
  } finally {
    cleanup(dir);
  }
});

test("record-deploy CLI parses fake wrangler output, captures provider ids, records explicit unavailable and legacy state", () => {
  const dir = makeRepo();
  try {
    const head = commitAll(dir, "base");
    const stateFile = join(dir, "state.json");
    const outFile = join(dir, "deploy.out");
    const legacy = { sha: "d0376ea", at: "local" };
    writeFileSync(stateFile, JSON.stringify({ web: legacy }));
    const env = {
      DEPLOY_ROOT: dir,
      DEPLOY_STATE_FILE: stateFile,
      DEPLOY_OUTPUT_FILE: outFile,
      DEPLOY_ACTOR: "github:octocat",
      DEPLOY_RUN: "run-7",
      DEPLOY_AT: "2026-12-18T01:02:03.000Z",
    };
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    writeFileSync(outFile, `Uploaded meowerse-api (1.2 sec)\n\x1b[32mCurrent Version ID:\x1b[0m ${uuid}\n`);
    const r = sp("bun", [join(INFRA, "deploy-record.ts"), "api"], ROOT, env);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("recorded api=");
    let state = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(state.web).toEqual(legacy);
    expect(state.api.sha).toBe(state.api.sourceCommit);
    expect(state.api.sourceCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(state.api.deployedHead).toBe(head);
    expect(state.api.provider).toBe("cloudflare-worker");
    expect(state.api.providerId).toBe(uuid);
    expect(state.api.providerIdKind).toBe("worker-version-id");
    expect(state.api.providerIdStatus).toBe("captured");
    expect(state.api.artifactFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(state.api.actor).toBe("github:octocat");
    expect(state.api.run).toBe("run-7");
    expect(state.api.at).toBe("2026-12-18T01:02:03.000Z");

    // JSON Worker deploy output.
    writeFileSync(outFile, `{"version_id":"${uuid}"}\n`);
    const rJson = sp("bun", [join(INFRA, "deploy-record.ts"), "worker"], ROOT, env);
    expect(rJson.status, rJson.stderr).toBe(0);
    state = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(state.worker.providerId).toBe(uuid);

    // Pages deployment URL output.
    writeFileSync(outFile, "✨ Deployment complete! Take a peek over at https://abc12345.meowerse-web.pages.dev\n");
    const rPages = sp("bun", [join(INFRA, "deploy-record.ts"), "web"], ROOT, env);
    expect(rPages.status, rPages.stderr).toBe(0);
    state = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(state.web.provider).toBe("cloudflare-pages");
    expect(state.web.providerId).toBe("https://abc12345.meowerse-web.pages.dev");
    expect(state.web.providerIdKind).toBe("pages-deployment-url");
    expect(state.web.providerIdStatus).toBe("captured");

    // Pages deployment ID-only output.
    writeFileSync(outFile, "Deployment ID: dep-xyz-123\n");
    const rPagesId = sp("bun", [join(INFRA, "deploy-record.ts"), "web"], ROOT, env);
    expect(rPagesId.status, rPagesId.stderr).toBe(0);
    state = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(state.web.providerId).toBe("dep-xyz-123");
    expect(state.web.providerIdKind).toBe("pages-deployment-id");

    // No recognizable provider id: explicit unavailable, never fabricated.
    writeFileSync(outFile, "nothing useful here\n");
    const rMissing = sp("bun", [join(INFRA, "deploy-record.ts"), "auth-bot"], ROOT, env);
    expect(rMissing.status, rMissing.stderr).toBe(0);
    expect(rMissing.stderr).toContain("provider deployment id unavailable");
    state = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(state["auth-bot"].providerId).toBeNull();
    expect(state["auth-bot"].providerIdStatus).toBe("unavailable");
    expect(state["auth-bot"].providerIdNote).toContain("Worker version ID");
    expect(state.web.providerId).toBe("dep-xyz-123");
  } finally {
    cleanup(dir);
  }
});

test("record-deploy preserves all records under concurrent processes and handles lock/stale/malformed state", async () => {
  const dir = makeRepo();
  const lockFile = join(tmpdir(), `meowerse-deploy-state-${createHash("sha256").update(join(dir, "state.json")).digest("hex").slice(0, 16)}.lock`);
  try {
    commitAll(dir, "base");
    const stateFile = join(dir, "state.json");
    const names = ["api", "worker", "web", "auth", "auth-bot", "meowsenger"];
    // A stale leftover lock file from a crashed deploy must not confuse kernel flock.
    writeFileSync(lockFile, "dead-owner\n0\n999999\n");
    const results = await Promise.all(
      names.map(
        (svc) =>
          new Promise<{ status: number | null; stderr: string }>((resolve) => {
            const child = spawn("bun", [join(INFRA, "deploy-record.ts"), svc], {
              cwd: ROOT,
              env: {
                ...process.env,
                DEPLOY_ROOT: dir,
                DEPLOY_STATE_FILE: stateFile,
                DEPLOY_PROVIDER_ID: `provider-${svc}`,
                DEPLOY_PROVIDER_ID_KIND: "test",
                DEPLOY_ACTOR: "test",
                DEPLOY_RUN: "concurrency",
                DEPLOY_AT: "2026-12-18T00:00:00.000Z",
                DEPLOY_LOCK_TIMEOUT_MS: "30000",
              },
            });
            let stderr = "";
            child.stderr.on("data", (d) => (stderr += String(d)));
            child.on("close", (status) => resolve({ status, stderr }));
          }),
      ),
    );
    for (const [i, r] of results.entries()) expect(r.status, `${names[i]}: ${r.stderr}`).toBe(0);
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(Object.keys(state).sort()).toEqual([...names].sort());
    for (const svc of names) expect(state[svc].providerId).toBe(`provider-${svc}`);

    // A fresh record still succeeds with the leftover lock file present.
    writeFileSync(lockFile, "stale-again\n");
    const nextEnv = {
      DEPLOY_ROOT: dir,
      DEPLOY_STATE_FILE: stateFile,
      DEPLOY_PROVIDER_ID: "provider-api-2",
      DEPLOY_PROVIDER_ID_KIND: "test",
      DEPLOY_LOCK_TIMEOUT_MS: "2000",
    };
    const stale = sp("bun", [join(INFRA, "deploy-record.ts"), "api"], ROOT, nextEnv);
    expect(stale.status, stale.stderr).toBe(0);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).api.providerId).toBe("provider-api-2");

    // Malformed state fails closed, releases the lock, and the next valid record succeeds.
    writeFileSync(stateFile, "{not json\n");
    const malformed = sp("bun", [join(INFRA, "deploy-record.ts"), "api"], ROOT, nextEnv);
    expect(malformed.status).not.toBe(0);
    expect(malformed.stderr).toContain("malformed deploy state");
    expect(malformed.stderr).not.toContain("deploy state lock unavailable");
    writeFileSync(stateFile, "{}\n");
    const recovered = sp("bun", [join(INFRA, "deploy-record.ts"), "api"], ROOT, nextEnv);
    expect(recovered.status, recovered.stderr).toBe(0);

    // If another process holds the flock longer than the timeout, fail closed without writing.
    const before = readFileSync(stateFile, "utf8");
    const holder = spawn("flock", ["-x", lockFile, "sleep", "30"], { detached: true, stdio: "ignore" });
    const holderClosed = new Promise<void>((resolve) => holder.on("close", () => resolve()));
    try {
      // Wait until the holder actually owns the lock rather than guessing with a fixed sleep.
      let held = false;
      for (let i = 0; i < 100 && !held; i++) {
        const probe = spawnSync("flock", ["-n", lockFile, "true"], { stdio: "ignore" });
        held = probe.status !== 0;
        if (!held) await new Promise((r) => setTimeout(r, 20));
      }
      expect(held, "holder acquired lock").toBe(true);
      const timed = sp("bun", [join(INFRA, "deploy-record.ts"), "api"], ROOT, { ...nextEnv, DEPLOY_LOCK_TIMEOUT_MS: "100" });
      expect(timed.status).toBe(75);
      expect(timed.stderr).toContain("deploy state lock unavailable");
      expect(readFileSync(stateFile, "utf8")).toBe(before);
    } finally {
      if (holder.pid) {
        try {
          process.kill(-holder.pid, "SIGKILL");
        } catch {
          holder.kill("SIGKILL");
        }
      }
      await holderClosed;
    }
    const after = sp("bun", [join(INFRA, "deploy-record.ts"), "api"], ROOT, nextEnv);
    expect(after.status, after.stderr).toBe(0);
  } finally {
    cleanup(dir);
    rmSync(lockFile, { force: true });
  }
});

test("provider parsers prefer documented deployment fields and ignore aliases/old versions", () => {
  const dir = makeRepo();
  try {
    commitAll(dir, "base");
    const stateFile = join(dir, "state.json");
    const outFile = join(dir, "deploy.out");
    const env = {
      DEPLOY_ROOT: dir,
      DEPLOY_STATE_FILE: stateFile,
      DEPLOY_OUTPUT_FILE: outFile,
      DEPLOY_ACTOR: "test",
      DEPLOY_RUN: "parser",
      DEPLOY_AT: "2026-12-18T00:00:00.000Z",
    };
    const record = (svc: string, output: string) => {
      writeFileSync(outFile, output);
      const r = sp("bun", [join(INFRA, "deploy-record.ts"), svc], ROOT, env);
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(readFileSync(stateFile, "utf8"))[svc];
    };

    // Wrangler prints deployment URL first, then a separate alias URL line.
    let rec = record(
      "web",
      "✨ Deployment complete! Take a peek over at https://abc12345.meowerse-web.pages.dev\n✨ Deployment alias URL: https://meowerse-web.pages.dev\n",
    );
    expect(rec.providerId).toBe("https://abc12345.meowerse-web.pages.dev");
    expect(rec.providerIdKind).toBe("pages-deployment-url");

    rec = record(
      "web",
      JSON.stringify({
        type: "pages-deploy-detailed",
        deployment_id: "dep-json-1",
        url: "https://abc12345.meowerse-web.pages.dev",
        alias: "https://meowerse-web.pages.dev",
      }),
    );
    expect(rec.providerId).toBe("dep-json-1");
    expect(rec.providerIdKind).toBe("pages-deployment-id");

    rec = record("web", JSON.stringify({ type: "pages-deploy", url: "https://abc12345.meowerse-web.pages.dev" }));
    expect(rec.providerId).toBe("https://abc12345.meowerse-web.pages.dev");

    rec = record("web", JSON.stringify({ url: "https://evil.example/not-a-deployment" }));
    expect(rec.providerId).toBeNull();
    expect(rec.providerIdStatus).toBe("unavailable");

    rec = record("web", "Project URL: https://meowerse-web.pages.dev\nDocs: https://developers.pages.dev/guide\n");
    expect(rec.providerId).toBeNull();
    expect(rec.providerIdStatus).toBe("unavailable");

    rec = record("web", "Project URL: https://meowerse-web.pages.dev\nDeployment: https://abc12345.meowerse-web.pages.dev\n");
    expect(rec.providerId).toBe("https://abc12345.meowerse-web.pages.dev");
    expect(rec.providerIdKind).toBe("pages-deployment-url");

    const oldId = "11111111-1111-4111-8111-111111111111";
    const newId = "22222222-2222-4222-8222-222222222222";
    rec = record("worker", `Version ID: ${oldId}\nCurrent Version ID: ${newId}\n`);
    expect(rec.providerId).toBe(newId);
    expect(rec.providerIdKind).toBe("worker-version-id");
    rec = record(
      "worker",
      `${JSON.stringify({ type: "deploy", version_id: oldId })}\n${JSON.stringify({ type: "deploy", version_id: newId })}\n`,
    );
    expect(rec.providerId).toBe(newId);
  } finally {
    cleanup(dir);
  }
});

test("deploy-status displays legacy short and new full records, provider ids, and all services", () => {
  const dir = makeRepo();
  try {
    const head = commitAll(dir, "base");
    const stateFile = join(dir, "state.json");
    const apiPaths: string[] = (() => {
      const paths = sp("python3", [join(INFRA, "service-info.py"), "paths", "api"], ROOT, { MEOWERSE_ROOT: dir });
      return paths.stdout.trim().split(/\s+/);
    })();
    const apiSource = sp("git", ["log", "-1", "--format=%H", "--", ...apiPaths], dir).stdout.trim();
    const webPaths = sp("python3", [join(INFRA, "service-info.py"), "paths", "web"], ROOT, { MEOWERSE_ROOT: dir }).stdout.trim().split(/\s+/);
    const webSource = sp("git", ["log", "-1", "--format=%H", "--", ...webPaths], dir).stdout.trim();
    writeFileSync(
      stateFile,
      JSON.stringify({
        api: {
          sha: apiSource,
          sourceCommit: apiSource,
          deployedHead: head,
          provider: "cloudflare-worker",
          providerId: "123e4567-e89b-12d3-a456-426614174000",
          providerIdKind: "worker-version-id",
          providerIdStatus: "captured",
          artifactFingerprint: "sha256:" + "a".repeat(64),
          actor: "ci",
          run: "run-1",
          at: "2026-12-18T00:00:00.000Z",
        },
        web: { sha: webSource.slice(0, 7), at: "local" },
        "auth-bot": { sha: "deadbee", sourceCommit: "none", deployedHead: head, provider: "cloudflare-worker", providerId: null, providerIdStatus: "unavailable", at: "local" },
      }),
    );
    const env = { DEPLOY_ROOT: dir, DEPLOY_STATE_FILE: stateFile };
    const short = sp("bash", [STATUS], dir, env);
    expect(short.status, short.stderr).toBe(0);
    for (const svc of services.deployOrder) expect(short.stdout, svc).toContain(svc);
    expect(short.stdout).toContain("api");
    expect(short.stdout).toContain("123e4567-e89b-12d3-a456-426614174000");
    expect(short.stdout).toContain("(legacy)");
    expect(short.stdout).toContain(webSource.slice(0, 12));
    expect(short.stdout).toContain("unavailable");
    expect(short.stdout).toContain("up-to-date");
    const botLine = short.stdout.split("\n").find((line) => line.startsWith("auth-bot"));
    expect(botLine, "auth-bot row present").toBeDefined();
    expect(botLine).toContain("none");
    expect(botLine).not.toContain("deadbee");
    expect(botLine).not.toContain("(legacy)");
    const full = sp("bash", [STATUS, "--full"], dir, env);
    expect(full.status, full.stderr).toBe(0);
    expect(full.stdout).toContain(apiSource);
    expect(full.stdout).toContain(webSource);
  } finally {
    cleanup(dir);
  }
});

test("deploy-status is read-only and never creates a missing state file", () => {
  const dir = makeRepo();
  try {
    commitAll(dir, "base");
    const missingState = join(dir, "does-not-exist", "deploy-state.json");
    const r = sp("bash", [STATUS], dir, { DEPLOY_ROOT: dir, DEPLOY_STATE_FILE: missingState });
    expect(r.status, r.stderr).toBe(0);
    for (const svc of services.deployOrder) expect(r.stdout).toContain(svc);
    expect(r.stdout).toContain("never deployed");
    expect(existsSync(missingState)).toBe(false);
    expect(existsSync(dirname(missingState))).toBe(false);
  } finally {
    cleanup(dir);
  }
});

test("deploy guard enforces expected SHA, dirty check + ALLOW_DIRTY, required env and base ancestry", () => {
  const dir = makeRepo();
  try {
    const firstHead = commitAll(dir, "base");
    expect(sp("git", ["commit", "-q", "--allow-empty", "-m", "second"], dir).status).toBe(0);
    const head = sp("git", ["rev-parse", "HEAD"], dir).stdout.trim();
    const baseEnv: Record<string, string> = {
      DEPLOY_ROOT: dir,
      EXPECTED_SHA: head,
      CLOUDFLARE_API_TOKEN: "test-token",
      CLOUDFLARE_ACCOUNT_ID: "test-account",
    };
    const ok = sp("bash", [GUARD, "api"], dir, baseEnv);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("deploy guard ok: api");

    const mismatch = sp("bash", [GUARD, "api"], dir, { ...baseEnv, EXPECTED_SHA: firstHead });
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toContain("stale candidate");
    expect(mismatch.stderr).toContain(firstHead);
    expect(mismatch.stderr).toContain(head);

    const invalidExpected = sp("bash", [GUARD, "api"], dir, { ...baseEnv, EXPECTED_SHA: "deadbeef" });
    expect(invalidExpected.status).not.toBe(0);
    expect(invalidExpected.stderr).toContain("not a valid commit");

    const missingEnv = sp("bash", [GUARD, "api"], dir, { ...baseEnv, CLOUDFLARE_API_TOKEN: "" });
    expect(missingEnv.status).not.toBe(0);
    expect(missingEnv.stderr).toContain("required env CLOUDFLARE_API_TOKEN");

    const authMissing = sp("bash", [GUARD, "auth"], dir, baseEnv);
    expect(authMissing.status).not.toBe(0);
    expect(authMissing.stderr).toContain("required env DATABASE_URL");

    const baseOk = sp("bash", [GUARD, "api"], dir, { ...baseEnv, BASE_SHA: firstHead });
    expect(baseOk.status, baseOk.stderr).toBe(0);

    const baseBad = sp("bash", [GUARD, "api"], dir, { ...baseEnv, BASE_SHA: "deadbeef" });
    expect(baseBad.status).not.toBe(0);
    expect(baseBad.stderr).toContain("not a valid commit");

    writeFileSync(join(dir, "workers/api/a.ts"), "dirty\n");
    const dirty = sp("bash", [GUARD, "api"], dir, baseEnv);
    expect(dirty.status).not.toBe(0);
    expect(dirty.stderr).toContain("uncommitted api changes");
    const allowDirty = sp("bash", [GUARD, "api"], dir, { ...baseEnv, ALLOW_DIRTY: "1" });
    expect(allowDirty.status, allowDirty.stderr).toBe(0);
    expect(allowDirty.stderr).toContain("ALLOW_DIRTY=1");

    // Common root inputs are part of every service's dirty check.
    writeFileSync(join(dir, "bun.lock"), "dirty lock\n");
    const dirtyCommon = sp("bash", [GUARD, "web"], dir, { ...baseEnv, CLOUDFLARE_API_TOKEN: "t", ALLOW_DIRTY: "" });
    expect(dirtyCommon.status).not.toBe(0);
    expect(dirtyCommon.stderr).toContain("uncommitted web changes");
  } finally {
    cleanup(dir);
  }
});

test("auth-bot preflight verifies secret names only and fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "meowerse-authbot-pf-"));
  try {
    const listing = JSON.stringify([
      { name: "TELEGRAM_BOT_TOKEN", type: "secret_text" },
      { name: "TELEGRAM_WEBHOOK_SECRET", type: "secret_text" },
      { name: "INTERNAL_HMAC_KEY", type: "secret_text" },
      { name: "PATH_SECRET", type: "secret_text" },
    ]);
    const fake = join(dir, "fake-wrangler");
    writeFileSync(fake, `#!/bin/sh\ncat <<'EOF'\n${listing}\nEOF\nexit 0\n`);
    chmodSync(fake, 0o755);
    const ok = sp("bash", [join(INFRA, "cloudflare/preflight-auth-bot.sh")], ROOT, { WRANGLER_CMD: fake });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("preflight ok");
    expect(ok.stdout + ok.stderr).not.toContain("secret_text");
    expect(ok.stdout + ok.stderr).not.toContain("TELEGRAM_BOT_TOKEN");

    writeFileSync(
      fake,
      `#!/bin/sh\ncat <<'EOF'\n[{"name":"TELEGRAM_BOT_TOKEN","type":"secret_text"},{"name":"TELEGRAM_WEBHOOK_SECRET","type":"secret_text"},{"name":"INTERNAL_HMAC_KEY","type":"secret_text"}]\nEOF\nexit 0\n`,
    );
    const missing = sp("bash", [join(INFRA, "cloudflare/preflight-auth-bot.sh")], ROOT, { WRANGLER_CMD: fake });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("PATH_SECRET");
    expect(missing.stderr).not.toContain("secret_text");

    writeFileSync(fake, "#!/bin/sh\nexit 1\n");
    const broken = sp("bash", [join(INFRA, "cloudflare/preflight-auth-bot.sh")], ROOT, { WRANGLER_CMD: fake });
    expect(broken.status).toBe(1);
    expect(broken.stderr).toContain("could not list");
  } finally {
    cleanup(dir);
  }
});

test("ingest preflight refuses the placeholder D1 id and missing secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "meowerse-ingest-pf-"));
  try {
    const fake = join(dir, "fake-wrangler");
    const config = join(dir, "wrangler.jsonc");
    const secrets = (names: string[]) => {
      const listing = JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));
      writeFileSync(fake, `#!/bin/sh\ncat <<'EOF'\n${listing}\nEOF\n`);
      chmodSync(fake, 0o755);
    };
    const run = () =>
      sp("bash", [join(INFRA, "cloudflare/preflight-ingest.sh")], ROOT, { WRANGLER_CMD: fake, WRANGLER_CONFIG: config });
    secrets(["UPLOAD_TOKEN_PRESENTER", "READ_TOKEN"]);
    writeFileSync(config, '{ "database_id": "00000000-0000-0000-0000-000000000000" }');
    expect(run().stderr).toContain("placeholder");
    writeFileSync(config, '{ "database_id": "11111111-1111-4111-8111-111111111111" }');
    const ok = run();
    expect(ok.status, ok.stderr).toBe(0);
    secrets(["UPLOAD_TOKEN_PRESENTER"]);
    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("READ_TOKEN");
  } finally {
    cleanup(dir);
  }
});

test("run-preflights executes every map preflight then schemaPreflight and fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "meowerse-preflights-"));
  try {
    mkdirSync(join(dir, "infra"), { recursive: true });
    const log = join(dir, "order.log");
    writeFileSync(join(dir, "infra", "pre.sh"), '#!/usr/bin/env bash\nprintf "preflight\\n" >> "$MARKER_LOG"\n');
    writeFileSync(join(dir, "infra", "schema.sh"), '#!/usr/bin/env bash\nprintf "schema:%s\\n" "$*" >> "$MARKER_LOG"\n');
    const writeMap = (over: Record<string, unknown>) => {
      writeFileSync(
        join(dir, "infra", "services.json"),
        JSON.stringify({
          version: 1,
          commonPaths: ["package.json"],
          deployOrder: ["demo"],
          services: {
            demo: {
              paths: ["workers/demo"],
              deployScript: "infra/pre.sh",
              preflightScripts: ["infra/pre.sh"],
              schemaPreflight: "bash infra/schema.sh --deploy-check",
              requiredEnv: [],
              provider: "cloudflare-worker",
              dependsOn: [],
              smoke: "curl",
              ...over,
            },
          },
        }),
      );
    };
    const run = () =>
      sp("bash", [join(INFRA, "run-preflights.sh"), "demo"], ROOT, { DEPLOY_ROOT: dir, MARKER_LOG: log });

    writeMap({});
    expect(run().status, "passing preflights").toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["preflight", "schema:--deploy-check"]);

    writeFileSync(log, "");
    writeFileSync(join(dir, "infra", "pre.sh"), '#!/usr/bin/env bash\nprintf "preflight\\n" >> "$MARKER_LOG"\nexit 3\n');
    const failed = run();
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("preflight script 'infra/pre.sh' failed");
    expect(readFileSync(log, "utf8").trim()).toBe("preflight");

    writeFileSync(log, "");
    writeMap({ preflightScripts: ["infra/missing.sh"] });
    const missing = run();
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("does not exist");
    expect(readFileSync(log, "utf8").trim()).toBe("");

    writeFileSync(log, "");
    writeFileSync(join(dir, "infra", "pre.sh"), '#!/usr/bin/env bash\nprintf "preflight\\n" >> "$MARKER_LOG"\n');
    writeFileSync(join(dir, "infra", "schema.sh"), '#!/usr/bin/env bash\nprintf "schema:%s\\n" "$*" >> "$MARKER_LOG"\nexit 1\n');
    writeMap({});
    const schemaFailed = run();
    expect(schemaFailed.status).not.toBe(0);
    expect(schemaFailed.stderr).toContain("schema preflight failed");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["preflight", "schema:--deploy-check"]);

    // Malformed schema metadata must be rejected before any preflight runs.
    writeFileSync(log, "");
    writeFileSync(join(dir, "infra", "pre.sh"), '#!/usr/bin/env bash\nprintf "preflight\\n" >> "$MARKER_LOG"\n');
    for (const bad of [[], "", "   "]) {
      writeMap({ schemaPreflight: bad });
      const invalid = run();
      expect(invalid.status, JSON.stringify(bad)).not.toBe(0);
      expect(invalid.stderr).toContain("services.json validation failed");
      expect(readFileSync(log, "utf8")).toBe("");
      const direct = sp("python3", [join(INFRA, "service-info.py"), "schema-preflight", "demo"], ROOT, { MEOWERSE_ROOT: dir });
      expect(direct.status, JSON.stringify(bad)).not.toBe(0);
    }
  } finally {
    cleanup(dir);
  }
});

test("deploy-steps validates all planned services up front and scopes Turso secrets to auth only", () => {
  const dir = mkdtempSync(join(tmpdir(), "meowerse-steps-"));
  const log = join(dir, "deploy.log");
  try {
    const scripts = {
      api: '#!/usr/bin/env bash\nprintf "api url=%s token=%s\\n" "${DATABASE_URL:+set}" "${DATABASE_AUTH_TOKEN:+set}" >> "$MARKER_LOG"\n',
      auth: '#!/usr/bin/env bash\nprintf "auth url=%s token=%s\\n" "${DATABASE_URL:+set}" "${DATABASE_AUTH_TOKEN:+set}" >> "$MARKER_LOG"\n',
      "auth-bot": '#!/usr/bin/env bash\nprintf "bot url=%s token=%s\\n" "${DATABASE_URL:+set}" "${DATABASE_AUTH_TOKEN:+set}" >> "$MARKER_LOG"\n',
    };
    const paths: Record<string, string> = {};
    for (const [svc, body] of Object.entries(scripts)) {
      paths[svc] = join(dir, `${svc}.sh`);
      writeFileSync(paths[svc]!, body);
    }
    const steps = join(dir, "steps.tsv");
    writeFileSync(steps, `api\t${paths.api}\nauth\t${paths.auth}\nauth-bot\t${paths["auth-bot"]}\n`);
    const baseEnv: Record<string, string> = {
      DEPLOY_ROOT: ROOT,
      MARKER_LOG: log,
      CLOUDFLARE_API_TOKEN: "test-token",
      CLOUDFLARE_ACCOUNT_ID: "test-account",
      DATABASE_URL: "test-db-url",
      DATABASE_AUTH_TOKEN: "test-db-token",
    };

    // Missing credential for a later planned service fails before any script runs.
    const missing = sp("bash", [join(INFRA, "deploy-steps.sh"), "check-env", steps], ROOT, {
      ...baseEnv,
      DATABASE_URL: "",
    });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("missing required env DATABASE_URL for planned service auth");
    expect(existsSync(log)).toBe(false);

    const checked = sp("bash", [join(INFRA, "deploy-steps.sh"), "check-env", steps], ROOT, baseEnv);
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout).toContain("deploy env ok");

    const ran = sp("bash", [join(INFRA, "deploy-steps.sh"), "run", steps], ROOT, baseEnv);
    expect(ran.status, ran.stderr).toBe(0);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toEqual(["api url= token=", "auth url=set token=set", "bot url= token="]);
    // Never print secret values.
    expect(ran.stdout + ran.stderr).not.toContain("test-db-url");
    expect(ran.stdout + ran.stderr).not.toContain("test-db-token");
  } finally {
    cleanup(dir);
  }
});

test("justfile and package deploy entries consult the canonical service map/shared scripts", () => {
  const just = readFileSync(join(ROOT, "justfile"), "utf8");
  expect(just).toContain("deploy-auth-bot");
  expect(just).toContain("bash infra/run-deploy.sh {{quote(svc)}}");
  expect(just).toContain("bun scripts/deploy-plan.ts --base {{quote(base)}}");
  const run = readFileSync(join(INFRA, "run-deploy.sh"), "utf8");
  expect(run).toContain("service-info.py");
  expect(run).toContain("deploy-script");
  const pkgDirs: Record<string, string> = {
    api: "workers/api",
    worker: "workers/edge",
    auth: "workers/auth",
    "auth-bot": "workers/auth-bot",
    meowsenger: "workers/meowsenger",
    ingest: "workers/ingest",
  };
  for (const [svc, dir] of Object.entries(pkgDirs)) {
    const pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.deploy, svc).toBe(`bash ../../${services.services[svc]!.deployScript}`);
  }
  const wf = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");
  expect(wf).toContain("bun scripts/deploy-plan.ts --base");
  expect(wf).toContain("bash infra/deploy-steps.sh check-env");
  expect(wf).toContain("bash infra/deploy-steps.sh run");
  expect(wf).toContain("actions/upload-artifact@");
});

test("just deploy/deploy-plan quote arguments so malicious input cannot execute", () => {
  const dir = mkdtempSync(join(tmpdir(), "meowerse-just-"));
  try {
    const marker = join(dir, "pwned");
    const injected = `api$(touch ${marker})`;
    const deploy = sp("just", ["--justfile", join(ROOT, "justfile"), "deploy", injected], ROOT);
    expect(deploy.status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    const base = sp("just", ["--justfile", join(ROOT, "justfile"), "deploy-plan", `master; touch ${marker}`], ROOT);
    expect(base.status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    const listed = sp("just", ["--justfile", join(ROOT, "justfile"), "--list"], ROOT);
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout).toContain("deploy svc");
  } finally {
    cleanup(dir);
  }
});
