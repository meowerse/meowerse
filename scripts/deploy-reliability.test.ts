import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
  };
  for (const [svc, roots] of Object.entries(rootByService)) {
    const needed = new Set(roots.flatMap((r) => closure(r)));
    for (const dir of needed) expect(services.services[svc]!.paths, `${svc} must include workspace dep ${dir}`).toContain(dir);
  }
  // brand is a non-package asset dependency for the UI-bearing services.
  for (const svc of ["web", "auth", "meowsenger"]) expect(services.services[svc]!.paths).toContain("packages/brand");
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
        "auth-bot": { sha: "abc", sourceCommit: "none", provider: "cloudflare-worker", providerId: null, providerIdStatus: "unavailable", at: "local" },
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
    const full = sp("bash", [STATUS, "--full"], dir, env);
    expect(full.status, full.stderr).toBe(0);
    expect(full.stdout).toContain(apiSource);
    expect(full.stdout).toContain(webSource);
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

test("justfile and package deploy entries consult the canonical service map/shared scripts", () => {
  const just = readFileSync(join(ROOT, "justfile"), "utf8");
  expect(just).toContain("deploy-auth-bot");
  expect(just).toContain("bash infra/run-deploy.sh {{svc}}");
  expect(just).toContain("bun scripts/deploy-plan.ts --base");
  const run = readFileSync(join(INFRA, "run-deploy.sh"), "utf8");
  expect(run).toContain("service-info.py");
  expect(run).toContain("deploy-script");
  const authBotPkg = JSON.parse(readFileSync(join(ROOT, "workers/auth-bot/package.json"), "utf8")) as { scripts: Record<string, string> };
  expect(authBotPkg.scripts.deploy).toBe("bash ../../infra/cloudflare/deploy-auth-bot.sh");
  const wf = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");
  expect(wf).toContain("bun scripts/deploy-plan.ts --base");
  expect(wf).toContain("actions/upload-artifact@");
});
