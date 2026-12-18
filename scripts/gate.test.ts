import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireLock,
  unsoundKeys,
  appendLedger,
  affectedPackages,
  KEYED_ENV,
  pickReuseSample,
  reuseSound,
  attemptNo,
  cleanStageDirs,
  computeStageHash,
  execStage,
  EXIT,
  findGreen,
  findStageGreen,
  GATE_VERSION,
  interrupt,
  isInterrupted,
  reapStale,
  resetInterrupt,
  setPidfileDir,
  loadWorkspaceGraph,
  parseLedger,
  runDag,
  settle,
  stageDotenvFiles,
  stageInputFiles,
  STAGES,
  transitiveDeps,
  verdictOf,
  type Entry,
  type Toolchain,
} from "./gate-lib";

const ROOT = join(import.meta.dir, "..");
const tc: Toolchain = { gate: GATE_VERSION, bun: "1", node: "20", playwright: "1.65.1:cr-1255" };
const e = (o: Partial<Entry>): Entry => ({
  tree: "T",
  bun: "1",
  node: "20",
  playwright: "1.65.1:cr-1255",
  gate: GATE_VERSION,
  dirty: false,
  full: true,
  result: "pass",
  sha: "deadbeef",
  ts: "2026-12-08T00:00:00Z",
  ...o,
});

test("dedupe only on a clean, full, green entry with the same tree and toolchain", () => {
  expect(findGreen([e({})], "T", tc, false)).toBeDefined();
  expect(findGreen([e({})], "T", tc, true)).toBeUndefined(); // dirty now
  expect(findGreen([e({ dirty: true })], "T", tc, false)).toBeUndefined();
  expect(findGreen([e({ full: false })], "T", tc, false)).toBeUndefined(); // --only run
  expect(findGreen([e({ result: "fail" })], "T", tc, false)).toBeUndefined();
  expect(findGreen([e({ bun: "2" })], "T", tc, false)).toBeUndefined();
  expect(findGreen([e({ node: "22" })], "T", tc, false)).toBeUndefined(); // toolchain change
  expect(findGreen([e({ playwright: "1.66.0:cr-1260" })], "T", tc, false)).toBeUndefined(); // browser change
  expect(findGreen([e({ gate: GATE_VERSION - 1 })], "T", tc, false)).toBeUndefined(); // gate semantics change
  expect(findGreen([e({ gate: undefined })], "T", tc, false)).toBeUndefined(); // pre-v2 ledger entry
  expect(findGreen([e({ result: "invalid" })], "T", tc, false)).toBeUndefined(); // invalid is never reusable
  expect(findGreen([e({ tree: "U" })], "T", tc, false)).toBeUndefined();
});

test("stage reuse requires clean pass, matching hash, and matching toolchain (incl. playwright for browser stages)", () => {
  const withStage = (o: Partial<Entry> = {}) =>
    e({ stages: [{ name: "e2e-web", sec: 20, rc: 0, hash: "H1" }, { name: "budget", sec: 0.2, rc: 0, hash: "B1" }], ...o });

  expect(findStageGreen([withStage()], "e2e-web", "H1", tc, false, true)?.entry.sha).toBe("deadbeef");
  expect(findStageGreen([withStage()], "e2e-web", "H1", tc, true, true)).toBeUndefined(); // dirty now
  expect(findStageGreen([withStage({ dirty: true })], "e2e-web", "H1", tc, false, true)).toBeUndefined();
  expect(findStageGreen([withStage({ result: "fail" })], "e2e-web", "H1", tc, false, true)).toBeUndefined();
  expect(findStageGreen([withStage({ result: "invalid" })], "e2e-web", "H1", tc, false, true)).toBeUndefined();
  expect(findStageGreen([withStage()], "e2e-web", "H2", tc, false, true)).toBeUndefined(); // input hash changed
  expect(findStageGreen([withStage({ bun: "2" })], "e2e-web", "H1", tc, false, true)).toBeUndefined();
  expect(findStageGreen([withStage({ node: "22" })], "e2e-web", "H1", tc, false, true)).toBeUndefined();
  expect(findStageGreen([withStage({ playwright: "old" })], "e2e-web", "H1", tc, false, true)).toBeUndefined();
  // --only entries (full: false) never supply stage reuse: they may have passed against a stale gitignored dist
  expect(findStageGreen([withStage({ full: false })], "e2e-web", "H1", tc, false, true)).toBeUndefined();
  // an unresolved Playwright fingerprint never matches, not even another "unresolved"
  const unres: Toolchain = { ...tc, playwright: "unresolved" };
  expect(findStageGreen([withStage({ playwright: "unresolved" })], "e2e-web", "H1", unres, false, true)).toBeUndefined();
  expect(findGreen([e({ playwright: "unresolved" })], "T", unres, false)).toBeUndefined();
  // Non-browser stage ignores playwright version changes
  expect(findStageGreen([withStage({ playwright: "old" })], "budget", "B1", tc, false, false)).toBeDefined();
  // Picks the newest matching entry that actually executed the stage (never chains through reusedFrom)
  const older = withStage({ sha: "oldsha" });
  const newer = withStage({ sha: "newsha" });
  const chained = e({ sha: "chainsha", stages: [{ name: "e2e-web", sec: 0, rc: 0, hash: "H1", reusedFrom: "newsha" }] });
  expect(findStageGreen([older, newer, chained], "e2e-web", "H1", tc, false, true)?.entry.sha).toBe("newsha");
});

test("attempt counts earlier clean runs of the same tree", () => {
  expect(attemptNo([], "T")).toBe(1);
  expect(attemptNo([e({ result: "fail" }), e({ dirty: true }), e({ tree: "U" })], "T")).toBe(2);
});

// Coverage equivalence: every command CI runs must be a gate stage (CI gaining a step turns this red).
test("gate stages cover every ci.yml command", () => {
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const gate = new Set(STAGES.map((s) => s.cmd.join(" ")));
  const wanted = new Set<string>();
  for (const m of ci.matchAll(/^\s+run: (.+)$/gm)) {
    let c = m[1]!.replace(/^bash "\$GITHUB_WORKSPACE\/scripts\/ci-time\.sh" \S+ /, "").trim();
    if (/^bun scripts\/ci-lint\.ts|^echo |ci-time\.sh" --summary|^node -p/.test(c) || /playwright install/.test(c)) continue; // preflight / env setup
    c = c.replace(/^just (\S+)$/, "bun run $1");
    wanted.add(c);
  }
  wanted.delete("bun run typecheck"); // `just typecheck` = typecheck + selftest, two gate stages
  for (const c of ["bun run typecheck", "bun run typecheck:selftest"]) wanted.add(c);
  for (const c of wanted) expect(gate.has(c)).toBe(true);
  expect(wanted.size).toBeGreaterThanOrEqual(9);
});

test("a tree that changes during the run is recorded dirty", () => {
  const a = { sha: "s", tree: "T", dirty: false, files: "h" };
  expect(settle(a, a)).toEqual({ dirty: false, changed: false });
  expect(settle(a, { ...a, dirty: true })).toEqual({ dirty: true, changed: true });
  expect(settle(a, { ...a, tree: "U" }).dirty).toBe(true);
  expect(settle(a, { ...a, sha: "t" }).changed).toBe(true);
  expect(settle(a, { ...a, files: "h2" })).toEqual({ dirty: true, changed: true }); // content edit, same HEAD and status
  expect(settle({ ...a, dirty: true }, { ...a, dirty: true })).toEqual({ dirty: true, changed: false });
});

test("parseLedger skips torn and blank lines", () => {
  expect(parseLedger('{"tree":"T"}\n\n{"tree":\n{"tree":"U"}\n').map((x) => x.tree)).toEqual(["T", "U"]);
});

test("a green run on a dirty or changed tree is invalid, a failure stays a failure", () => {
  expect(verdictOf("pass", false)).toBe("pass");
  expect(verdictOf("pass", true)).toBe("invalid");
  expect(verdictOf("fail", true)).toBe("fail");
  expect(verdictOf("fail", false)).toBe("fail");
  expect(EXIT).toEqual({ pass: 0, fail: 1, usage: 2, invalid: 3, lock: 4 });
});

// Cache / invalidation soundness: mutating package X invalidates X and its transitive dependents,
// NOT unrelated packages; global/toolchain/env changes invalidate everything they govern.
test("mutating a file in package X invalidates X and its dependents, not unrelated packages", () => {
  const graph = loadWorkspaceGraph(ROOT);
  expect(graph.size).toBeGreaterThanOrEqual(12);
  expect(transitiveDeps("@meowerse/web", graph)).toEqual(new Set(["@meowerse/web", "@meowerse/ui"]));
  expect(transitiveDeps("@meowerse/meowsenger-worker", graph)).toEqual(
    new Set(["@meowerse/meowsenger-worker", "@meowerse/meowsenger-web", "@meowerse/ui", "@meowerse/auth", "@meowerse/auth-shared", "@meowerse/ts-shared"]),
  );

  // 1. Mutating packages/ts-shared affects ts-shared + api-worker + meowsenger-worker, NOT web/auth-web/ui.
  const tsAff = affectedPackages(["packages/ts-shared/src/index.ts"], graph);
  expect(tsAff.all).toBe(false);
  expect(tsAff.affected).toEqual(["@meowerse/api-worker", "@meowerse/lifecycle-int", "@meowerse/meowsenger-worker", "@meowerse/ts-shared"]);

  // 2. Mutating packages/ui affects ui + all 3 Astro apps + auth-worker + meowsenger-worker, NOT api-worker/auth-bot/edge.
  const uiAff = affectedPackages(["packages/ui/src/lib/theme.ts"], graph);
  expect(uiAff.all).toBe(false);
  expect(uiAff.affected).toEqual([
    "@meowerse/auth-web",
    "@meowerse/auth-worker",
    "@meowerse/lifecycle-int",
    "@meowerse/meowsenger-web",
    "@meowerse/meowsenger-worker",
    "@meowerse/ui",
    "@meowerse/web",
  ]);

  // 3. Cross-package test file read (workers/auth/src/dashboard.ts is read by apps/auth-web legal.test.ts).
  const dashAff = affectedPackages(["workers/auth/src/dashboard.ts"], graph);
  expect(dashAff.affected).toContain("@meowerse/auth-worker");
  expect(dashAff.affected).toContain("@meowerse/auth-web");
  expect(dashAff.affected).not.toContain("@meowerse/web");
  expect(dashAff.affected).not.toContain("@meowerse/api-worker");

  // 4. Global file invalidates all packages.
  expect(affectedPackages(["bun.lock"], graph).all).toBe(true);
  expect(affectedPackages(["tsconfig.base.json"], graph).all).toBe(true);

  // 5. Content hash invalidation across reusable stages:
  const allFiles = [
    "tsconfig.base.json",
    "bunfig.toml",
    "package.json",
    "bun.lock",
    "turbo.json",
    "scripts/typecheck-selftest.test.ts",
    "workers/api/tsconfig.json",
    "workers/api/tsconfig.test.json",
    "workers/api/package.json",
    "workers/api/src/handlers.ts",
    "packages/ui/src/lib/theme.ts",
    "apps/web/src/pages/index.astro",
    "apps/auth-web/src/pages/login.astro",
  ];
  const contents: Record<string, string> = Object.fromEntries(allFiles.map((f) => [f, `v1:${f}`]));
  const hashFor = (stage: string, overrides: Record<string, string> = {}, env: Record<string, string> = {}, t: Toolchain = tc) => {
    const files = stageInputFiles(stage, allFiles, graph)!;
    const dotenv = stageDotenvFiles(stage);
    return computeStageHash(
      stage,
      files,
      dotenv,
      (p) => overrides[p] ?? contents[p] ?? "<absent>",
      t,
      env,
      stage.startsWith("e2e-"),
    );
  };

  expect(stageInputFiles("unknown-stage", allFiles, graph)).toBeUndefined();
  const baseWeb = hashFor("e2e-web");
  const baseAuth = hashFor("e2e-auth-web");
  const baseBudget = hashFor("budget");
  const baseSelftest = hashFor("typecheck-selftest");

  // Mutating workers/api/src/handlers.ts leaves e2e-web, e2e-auth-web, budget, typecheck-selftest unchanged!
  expect(hashFor("e2e-web", { "workers/api/src/handlers.ts": "v2" })).toBe(baseWeb);
  expect(hashFor("e2e-auth-web", { "workers/api/src/handlers.ts": "v2" })).toBe(baseAuth);
  expect(hashFor("budget", { "workers/api/src/handlers.ts": "v2" })).toBe(baseBudget);
  expect(hashFor("typecheck-selftest", { "workers/api/src/handlers.ts": "v2" })).toBe(baseSelftest);

  // Mutating packages/ui invalidates e2e-web, e2e-auth-web, budget (all depend on @meowerse/ui), NOT typecheck-selftest.
  expect(hashFor("e2e-web", { "packages/ui/src/lib/theme.ts": "v2" })).not.toBe(baseWeb);
  expect(hashFor("e2e-auth-web", { "packages/ui/src/lib/theme.ts": "v2" })).not.toBe(baseAuth);
  expect(hashFor("budget", { "packages/ui/src/lib/theme.ts": "v2" })).not.toBe(baseBudget);
  expect(hashFor("typecheck-selftest", { "packages/ui/src/lib/theme.ts": "v2" })).toBe(baseSelftest);

  // Mutating apps/web invalidates e2e-web & budget, NOT e2e-auth-web or typecheck-selftest.
  expect(hashFor("e2e-web", { "apps/web/src/pages/index.astro": "v2" })).not.toBe(baseWeb);
  expect(hashFor("budget", { "apps/web/src/pages/index.astro": "v2" })).not.toBe(baseBudget);
  expect(hashFor("e2e-auth-web", { "apps/web/src/pages/index.astro": "v2" })).toBe(baseAuth);

  // Mutating workers/api/tsconfig.json invalidates typecheck-selftest, NOT e2e-web.
  expect(hashFor("typecheck-selftest", { "workers/api/tsconfig.json": "v2" })).not.toBe(baseSelftest);
  expect(hashFor("e2e-web", { "workers/api/tsconfig.json": "v2" })).toBe(baseWeb);

  // Mutating PUBLIC_* env, .env, or toolchain invalidates governed stages.
  expect(hashFor("e2e-web", {}, { PUBLIC_FOO: "1" })).not.toBe(baseWeb);
  expect(hashFor("e2e-web", { ".env": "SECRET=1" })).not.toBe(baseWeb);
  expect(hashFor("e2e-web", {}, {}, { ...tc, playwright: "new-cr" })).not.toBe(baseWeb);
  expect(hashFor("typecheck-selftest", {}, {}, { ...tc, playwright: "new-cr" })).toBe(baseSelftest);
  expect(hashFor("typecheck-selftest", {}, {}, { ...tc, bun: "1.5.0" })).not.toBe(baseSelftest);
});

test("turbo.json never caches e2e and turbo dry-run resolves upstream + cross-package inputs", () => {
  const turbo = JSON.parse(readFileSync(join(ROOT, "turbo.json"), "utf8"));
  expect(turbo.tasks.e2e.cache).toBe(false);
  expect(turbo.globalDependencies).toContain("bun.lock");
  expect(turbo.globalDependencies).toContain("tsconfig.base.json");
  expect(turbo.globalEnv).toContain("MEOWERSE_TOOLCHAIN");
  expect(turbo.tasks.lint.dependsOn).toContain("^build");
  expect(turbo.tasks.typecheck.dependsOn).toContain("^build");
  expect(turbo.tasks["@meowerse/auth-worker#lint"].dependsOn).toContain("@meowerse/auth-web#build");
  expect(turbo.tasks["@meowerse/meowsenger-worker#lint"].dependsOn).toContain("@meowerse/meowsenger-web#build");

  // Verify the live Turbo graph actually wires those deps & inputs (not silently ignored by schema/globs).
  const dry = spawnSync("bunx", ["turbo", "run", "lint", "typecheck", "test", "build", "--dry=json"], { cwd: ROOT, encoding: "utf8" });
  expect(dry.status).toBe(0);
  const g = JSON.parse(dry.stdout) as {
    globalCacheInputs: { files: Record<string, string>; environmentVariables: { specified: { env: string[] } } };
    tasks: { taskId: string; dependencies: string[]; inputs: Record<string, string> }[];
  };
  expect(Object.keys(g.globalCacheInputs.files)).toContain("bun.lock");
  expect(Object.keys(g.globalCacheInputs.files)).toContain("tsconfig.base.json");
  expect(g.globalCacheInputs.environmentVariables.specified.env).toContain("MEOWERSE_TOOLCHAIN");
  const byId = new Map(g.tasks.map((t) => [t.taskId, t]));
  expect(byId.get("@meowerse/web#lint")?.dependencies).toContain("@meowerse/ui#build");
  expect(byId.get("@meowerse/api-worker#typecheck")?.dependencies).toContain("@meowerse/ts-shared#build");
  expect(byId.get("@meowerse/auth-worker#lint")?.dependencies).toContain("@meowerse/auth-web#build");
  expect(byId.get("@meowerse/meowsenger-worker#lint")?.dependencies).toContain("@meowerse/meowsenger-web#build");
  expect(Object.keys(byId.get("@meowerse/auth-web#test")?.inputs ?? {})).toContain("../../workers/auth/src/dashboard.ts");
  expect(Object.keys(byId.get("@meowerse/auth-worker#test")?.inputs ?? {})).toContain("../../infra/cloudflare/preflight-auth.sh");
  expect(Object.keys(byId.get("@meowerse/meowsenger-worker#test")?.inputs ?? {})).toContain("../../scripts/schema-diff.ts");
  expect(Object.keys(byId.get("@meowerse/auth-worker#test")?.inputs ?? {})).toContain("../../scripts/schema-diff.ts");
  expect(Object.keys(byId.get("@meowerse/web#test")?.inputs ?? {})).toContain("../../infra/services.sh");
});

test("runDag respects dependencies, enforces slot limits, and aborts siblings on failure", async () => {
  const order: string[] = [];
  let maxConcurrentSlots = 0;
  let curSlots = 0;
  const stages = [
    { name: "a", deps: [], slots: 2 },
    { name: "b", deps: ["a"], slots: 2 },
    { name: "c", deps: ["a"], slots: 2 },
    { name: "d", deps: ["b", "c"], slots: 5 }, // exceeds maxSlots=4, must run alone without deadlock
  ];
  const ok = await runDag(stages, 4, async (s) => {
    curSlots += s.slots;
    if (curSlots > maxConcurrentSlots) maxConcurrentSlots = curSlots;
    await new Promise((r) => setTimeout(r, 15));
    order.push(s.name);
    curSlots -= s.slots;
    return { rc: 0 };
  });
  expect(ok.failed).toBe(false);
  expect(order[0]).toBe("a");
  expect(order[3]).toBe("d");
  expect(maxConcurrentSlots).toBe(5); // b+c ran at 4 slots; d ran alone at 5

  // Fail-fast: when one stage fails, in-flight sibling receives abort signal and downstream never runs.
  let siblingAborted = false;
  let downstreamRan = false;
  const fail = await runDag(
    [
      { name: "fast-fail", deps: [], slots: 1 },
      { name: "slow-sib", deps: [], slots: 1 },
      { name: "after", deps: ["fast-fail"], slots: 1 },
    ],
    4,
    async (s, _u, signal) => {
      if (s.name === "fast-fail") return { rc: 1 };
      if (s.name === "after") { downstreamRan = true; return { rc: 0 }; }
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => { siblingAborted = true; resolve(); }, { once: true });
        setTimeout(resolve, 2000);
      });
      return { rc: 130 };
    },
  );
  expect(fail.failed).toBe(true);
  expect(siblingAborted).toBe(true);
  expect(downstreamRan).toBe(false);
});

// End to end in a throwaway repo: dirty start => exit 3 + ledger "invalid"; clean => 0;
// planted defect after clean green => exit 1 (fail), never a false cache/reuse pass.
test("gate.ts exits 3 for dirty tree, 0 for clean, and 1 when a defect is planted after green", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  try {
    const sh = (...c: string[]) => spawnSync(c[0]!, c.slice(1), { cwd: dir, encoding: "utf8" });
    sh("git", "init", "-q");
    sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i");
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts/ci-lint.ts"), "");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tmp", scripts: { lint: "bun -e 'process.exit(0)'" } }));
    sh("bun", "install");
    writeFileSync(join(dir, "x"), "dirty"); // untracked, so the tree is dirty at start
    expect(sh("bun", join(import.meta.dir, "gate.ts"), "--only", "nope").status).toBe(EXIT.usage);
    const r = sh("bun", join(import.meta.dir, "gate.ts"), "--only", "install");
    expect(r.status).toBe(EXIT.invalid);
    expect(r.stderr).toContain("INVALID");
    const ledgerFile = join(dir, ".git", "meowerse-gate-ledger.jsonl");
    const l = parseLedger(readFileSync(ledgerFile, "utf8"));
    expect(l.at(-1)?.result).toBe("invalid");

    // Committed (clean): passes and exits 0.
    sh("git", "add", "scripts/ci-lint.ts", "package.json", "x");
    sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "clean");
    expect(sh("bun", join(import.meta.dir, "gate.ts"), "--only", "install,lint").status).toBe(EXIT.pass);

    // Planted defect: break `lint`, commit cleanly, run gate without --cold/--force => MUST go red (exit 1).
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tmp", scripts: { lint: "bun -e 'process.exit(1)'" } }));
    sh("git", "add", "package.json");
    sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "planted-defect");
    const red = sh("bun", join(import.meta.dir, "gate.ts"), "--only", "install,lint");
    expect(red.status).toBe(EXIT.fail);
    const l2 = parseLedger(readFileSync(ledgerFile, "utf8"));
    expect(l2.at(-1)?.result).toBe("fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gate version is 6 and build stages clean their dist before turbo restores cached outputs", () => {
  expect(GATE_VERSION).toBe(6);
  expect(STAGES.find((s) => s.name === "root-tests")?.cmd).toEqual(["bun", "run", "test:root"]);
  expect(STAGES.find((s) => s.name === "build-web")?.cleanDirs).toEqual(["apps/web/dist"]);
  expect(STAGES.find((s) => s.name === "build-meowsenger-web")?.cleanDirs).toEqual(["apps/meowsenger-web/dist"]);
  const dir = mkdtempSync(join(tmpdir(), "gate-clean-"));
  try {
    mkdirSync(join(dir, "apps/web/dist"), { recursive: true });
    writeFileSync(join(dir, "apps/web/dist/stale-page.html"), "x");
    cleanStageDirs(STAGES.find((s) => s.name === "build-web")!, dir);
    expect(existsSync(join(dir, "apps/web/dist"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aborting a stage reaps its whole process group (no surviving grandchild)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-reap-"));
  const pidFile = join(dir, "gc.pid");
  try {
    const ac = new AbortController();
    // the stage shell backgrounds a long-lived grandchild that ignores SIGTERM, records its pid, then waits
    const p = execStage(["sh", "-c", `(trap '' TERM; sleep 300) & echo $! > ${pidFile}; wait`], { ...process.env }, ac.signal, true, 300);
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    const gc = Number(readFileSync(pidFile, "utf8").trim());
    expect(gc).toBeGreaterThan(1);
    process.kill(gc, 0); // alive before abort
    ac.abort();
    await p;
    let alive = true;
    try { process.kill(gc, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interrupted run never yields a pass: a stage that exits 0 on SIGTERM reports non-zero, scheduling stops, no new stage starts", async () => {
  const ac = new AbortController();
  const started: string[] = [];
  try {
    const dag = runDag(
      [
        { name: "a", deps: [], slots: 1 },
        { name: "b", deps: ["a"], slots: 1 },
      ],
      4,
      async (s, _u, signal) => {
        started.push(s.name);
        // exits 0 when terminated
        return execStage(["sh", "-c", "trap 'exit 0' TERM; sleep 300 & wait"], { ...process.env }, signal, true, 300).then((r) => ({ rc: r.rc }));
      },
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    await interrupt(300);
    const res = await dag;
    expect(isInterrupted()).toBe(true);
    expect(res.failed).toBe(true);
    expect(res.results.get("a")?.rc).not.toBe(0);
    expect(started).toEqual(["a"]);
    expect((await execStage(["true"], { ...process.env }, new AbortController().signal, true)).rc).toBe(130); // refuses to start
  } finally {
    resetInterrupt();
  }
});

test("a leftover pidfile of a dead gate gets its surviving stage group reaped at start (and a live gate's is left alone)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-stale-"));
  try {
    // a surviving orphan group: its own session/group leader, pidfile claims a dead gate pid
    const orphan = Bun.spawn(["setsid", "sh", "-c", "sleep 300 & wait"], { stdio: ["ignore", "ignore", "ignore"] });
    const pgid = orphan.pid;
    await new Promise((r) => setTimeout(r, 150));
    const start = (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8").split(")").pop()!.trim().split(" ")[19];
    writeFileSync(join(dir, "meowerse-gate-999999.pids"), JSON.stringify({ gate: 999999, gateStart: "1", groups: [{ pgid, start: start(pgid) }] }));
    // live gate (this process) with a wrong start time is "dead" by pid reuse; a matching one must be skipped
    writeFileSync(join(dir, "meowerse-gate-1.pids"), JSON.stringify({ gate: 1, gateStart: start(1), groups: [{ pgid: 1, start: start(1) }] }));
    const reaped = await reapStale(dir, 300);
    expect(reaped).toEqual([pgid]);
    await orphan.exited;
    let alive = true;
    try { process.kill(-pgid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
    expect(readdirSync(dir)).toEqual(["meowerse-gate-1.pids"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gate registers a pidfile while a stage runs and removes it afterwards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-pid-"));
  try {
    setPidfileDir(dir);
    const p = execStage(["sleep", "0.3"], { ...process.env }, new AbortController().signal, false);
    await new Promise((r) => setTimeout(r, 100));
    const rec = JSON.parse(readFileSync(join(dir, `meowerse-gate-${process.pid}.pids`), "utf8"));
    expect(rec.gate).toBe(process.pid);
    expect(rec.groups.length).toBe(1);
    await p;
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Hardening: real-process tests (SIGKILL recovery, pid reuse, concurrency, cache-key completeness, reuse soundness)
// ---------------------------------------------------------------------------------------------------------------
const GATE = join(import.meta.dir, "gate.ts");
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (cond: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await sleepMs(25);
  }
};
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@t"];
const git = (cwd: string, ...a: string[]) => spawnSync("git", [...GIT_ID, ...a], { cwd, encoding: "utf8" });

/** Tiny repo whose every gate stage is `sh scripts/run-stage.sh <name>`; behaviour is steered by files/env OUTSIDE the repo (so the tree stays clean and the inputs are invisible to the reuse key). */
function mkFixture(): { dir: string; fx: string; log: string; env: Record<string, string | undefined>; run: (args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>; ledger: () => Entry[] } {
  const dir = mkdtempSync(join(tmpdir(), "gate-fx-"));
  const fx = mkdtempSync(join(tmpdir(), "gate-fxctl-"));
  const log = join(fx, "log");
  const w = (rel: string, body: string) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), body); };
  const st = (n: string) => `sh scripts/run-stage.sh ${n}`;
  w("package.json", JSON.stringify({ name: "fx", private: true, workspaces: ["apps/*"], scripts: { lint: st("lint"), typecheck: st("typecheck"), "typecheck:selftest": st("typecheck-selftest"), "test:root": st("root-tests"), test: st("test") } }));
  w("apps/web/package.json", JSON.stringify({ name: "@meowerse/web", version: "0.0.0", scripts: { build: st("build-web").replace("scripts", "../../scripts"), budget: st("budget").replace("scripts", "../../scripts"), e2e: st("e2e-web").replace("scripts", "../../scripts") } }));
  w("apps/auth-web/package.json", JSON.stringify({ name: "@meowerse/auth-web", version: "0.0.0", scripts: { e2e: st("e2e-auth-web").replace("scripts", "../../scripts") } }));
  w("apps/meowsenger-web/package.json", JSON.stringify({ name: "@meowerse/meowsenger-web", version: "0.0.0", scripts: { build: st("build-meowsenger-web").replace("scripts", "../../scripts") } }));
  w("scripts/ci-lint.ts", "");
  w(".gitignore", "node_modules\n");
  w("README.md", "v1\n");
  w(
    "scripts/run-stage.sh",
    [
      "#!/bin/sh",
      'n=$1',
      'echo "start $n" >> "$GATE_FX_LOG"',
      // a stage must never start while an earlier (killed) gate's orphan is still running
      'if [ -e "$GATE_FX_DIR/orphan-$n.pid" ] && kill -0 "$(cat "$GATE_FX_DIR/orphan-$n.pid")" 2>/dev/null; then echo "orphan-alive-at-start $n" >> "$GATE_FX_LOG"; fi',
      'if [ -n "$GATE_FX_SLEEP" ] && [ "$n" = lint ]; then sleep "$GATE_FX_SLEEP"; fi',
      // a hung stage with a grandchild; the grandchild pid is published so the test can prove it is reaped
      'if [ -e "$GATE_FX_DIR/hang-$n" ]; then sleep 600 & echo $! > "$GATE_FX_DIR/orphan-$n.pid"; wait; fi',
      'if [ -e "$GATE_FX_DIR/fail-$n" ]; then exit 1; fi',
      'echo "end $n" >> "$GATE_FX_LOG"',
      "",
    ].join("\n"),
  );
  git(dir, "init", "-q");
  spawnSync("bun", ["install"], { cwd: dir });
  git(dir, "add", ".gitignore", "package.json", "bun.lock", "apps", "scripts", "README.md");
  git(dir, "commit", "-q", "-m", "init");
  const env = { ...process.env, GATE_FX_DIR: fx, GATE_FX_LOG: log };
  const ledgerFile = join(dir, ".git", "meowerse-gate-ledger.jsonl");
  return {
    dir, fx, log, env,
    run: (args, extraEnv = {}) => spawnSync("bun", [GATE, ...args], { cwd: dir, encoding: "utf8", env: { ...env, ...extraEnv }, timeout: 120_000 }),
    ledger: () => (existsSync(ledgerFile) ? parseLedger(readFileSync(ledgerFile, "utf8")) : []),
  };
}
const rmFixture = (f: { dir: string; fx: string }) => { rmSync(f.dir, { recursive: true, force: true }); rmSync(f.fx, { recursive: true, force: true }); };
const logLines = (f: { log: string }) => (existsSync(f.log) ? readFileSync(f.log, "utf8").split("\n").filter(Boolean) : []);

test("SIGKILL mid-stage: next gate reaps the orphaned stage group, clears the stale pidfile and lock, and nothing false-green is recorded", async () => {
  const f = mkFixture();
  let orphan = 0;
  try {
    writeFileSync(join(f.fx, "hang-lint"), "");
    const gate = Bun.spawn(["bun", GATE, "--only", "lint"], { cwd: f.dir, env: f.env, stdio: ["ignore", "ignore", "ignore"] });
    const orphanFile = join(f.fx, "orphan-lint.pid");
    const gitDir = join(f.dir, ".git");
    await until(() => existsSync(orphanFile) && readdirSync(gitDir).some((n) => n === `meowerse-gate-${gate.pid}.pids`));
    orphan = Number(readFileSync(orphanFile, "utf8"));
    gate.kill("SIGKILL"); // exact pid of the gate we spawned
    await gate.exited;
    // the crash left everything behind: orphan stage process, pidfile, lock, and (correctly) no ledger line
    expect(pidAlive(orphan)).toBe(true);
    expect(readdirSync(gitDir).filter((n) => n.endsWith(".pids")).length).toBe(1);
    expect(readdirSync(gitDir).filter((n) => n.endsWith(".lock")).length).toBe(1);
    expect(f.ledger()).toEqual([]);

    rmSync(join(f.fx, "hang-lint"));
    const r = f.run(["--only", "lint"]);
    expect(r.status).toBe(EXIT.pass);
    expect(r.stderr).toContain("reaped stale stage process group");
    await until(() => !pidAlive(orphan), 5000);
    expect(readdirSync(gitDir).filter((n) => n.endsWith(".pids") || n.endsWith(".lock") || n.endsWith(".tmp"))).toEqual([]);
    const l = f.ledger();
    expect(l.length).toBe(1); // only the recovery run; the killed run recorded nothing
    expect(l[0]!.result).toBe("pass");
    expect(l[0]!.full).toBe(false); // --only is never a full-run verdict
  } finally {
    if (orphan && pidAlive(orphan)) process.kill(orphan, "SIGKILL");
    rmFixture(f);
  }
}, 60_000);

test("pid reuse: reapStale never signals a live unrelated process that holds a recorded pid, and never unregisters a live gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-reuse-"));
  const bystander = Bun.spawn(["setsid", "sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] }); // own group leader, i.e. a recycled pgid look-alike
  const orphan = Bun.spawn(["setsid", "sh", "-c", "sleep 300 & wait"], { stdio: ["ignore", "ignore", "ignore"] });
  const dead = spawnSync("true").pid!; // an exited pid
  const start = (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8").split(")").pop()!.trim().split(" ")[19];
  const pf = (gate: number, gateStart: string | undefined, pgid: number, st: string | undefined) =>
    writeFileSync(join(dir, `meowerse-gate-${gate}.pids`), JSON.stringify({ gate, gateStart, groups: [{ pgid, start: st }] }));
  try {
    await sleepMs(200);
    // 1. dead gate; the recorded pgid is now a different process (start time differs): must NOT be signalled
    pf(dead, "1", bystander.pid, "999999999");
    // 2. dead gate whose recorded start time is unknown but the pid is a live leader: cannot prove identity, must NOT be signalled
    pf(dead + 1, "1", bystander.pid, undefined);
    expect(await reapStale(dir, 200)).toEqual([]);
    expect(pidAlive(bystander.pid)).toBe(true);
    expect(readdirSync(dir)).toEqual([]); // stale files removed either way
    // 3. a LIVE gate with unknown recorded start time must not have its groups reaped (identity unverifiable => assume alive)
    pf(bystander.pid, undefined, orphan.pid, start(orphan.pid));
    expect(await reapStale(dir, 200)).toEqual([]);
    expect(pidAlive(orphan.pid)).toBe(true);
    expect(readdirSync(dir)).toEqual([`meowerse-gate-${bystander.pid}.pids`]);
    // 4. a torn (unparsable) pidfile of a live gate is kept; one of a dead gate is removed
    writeFileSync(join(dir, `meowerse-gate-${bystander.pid}.pids`), '{"gate":');
    writeFileSync(join(dir, `meowerse-gate-${dead}.pids`), '{"gate":');
    await reapStale(dir, 200);
    expect(readdirSync(dir)).toEqual([`meowerse-gate-${bystander.pid}.pids`]);
    expect(pidAlive(bystander.pid)).toBe(true);
    // 5. positive control: dead gate + matching start => the orphan IS reaped
    pf(dead, "1", orphan.pid, start(orphan.pid));
    expect(await reapStale(dir, 300)).toEqual([orphan.pid]);
    await orphan.exited;
  } finally {
    bystander.kill("SIGKILL");
    orphan.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reader never sees a torn pidfile while stages start and stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-atomic-"));
  try {
    const script = join(dir, "churn.ts");
    writeFileSync(script, `import { execStage, setPidfileDir } from ${JSON.stringify(join(import.meta.dir, "gate-lib"))};
setPidfileDir(${JSON.stringify(dir)});
for (let i = 0; i < 300; i++) await execStage(["true"], process.env as any, new AbortController().signal, true);`);
    const p = Bun.spawn(["bun", script], { stdio: ["ignore", "ignore", "ignore"] });
    const file = join(dir, `meowerse-gate-${p.pid}.pids`);
    let reads = 0;
    let torn = 0;
    let done = false;
    void p.exited.then(() => (done = true));
    while (!done) {
      for (let k = 0; k < 500; k++) {
        try { JSON.parse(readFileSync(file, "utf8")); reads++; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") torn++; }
      }
      await sleepMs(0);
    }
    expect(torn).toBe(0);
    expect(reads).toBeGreaterThan(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("lock: stale holder is broken, live holder blocks until released or timeout, release is idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-lock-"));
  const lock = join(dir, "l.lock");
  const holder = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] });
  const deadPid = spawnSync("true").pid!;
  try {
    writeFileSync(lock, JSON.stringify({ pid: deadPid, start: "1" })); // crashed holder
    const rel = await acquireLock(lock);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
    // our own live lock blocks a second acquirer (same pid + start): times out, and says who holds it
    let waited = 0;
    await expect(acquireLock(lock, { waitMs: 300, pollMs: 20, onWait: (p) => (waited = p) })).rejects.toThrow("timed out");
    expect(waited).toBe(process.pid);
    rel();
    rel();
    expect(existsSync(lock)).toBe(false);
    // corrupt lock file counts as stale
    writeFileSync(lock, "{");
    (await acquireLock(lock))();
    // a lock whose pid is alive but whose start time differs is a reused pid => stale
    writeFileSync(lock, JSON.stringify({ pid: holder.pid, start: "0" }));
    (await acquireLock(lock))();
    // a live holder (matching start) blocks until it releases
    const st = readFileSync(`/proc/${holder.pid}/stat`, "utf8").split(")").pop()!.trim().split(" ")[19];
    writeFileSync(lock, JSON.stringify({ pid: holder.pid, start: st }));
    setTimeout(() => holder.kill("SIGKILL"), 150);
    const t0 = Date.now();
    (await acquireLock(lock, { pollMs: 20 }))();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    holder.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger append: a torn last line never swallows the next entry; concurrent appenders never interleave", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-ledger-"));
  const path = join(dir, "l.jsonl");
  try {
    writeFileSync(path, JSON.stringify({ ok: 1 }) + '\n{"torn":');
    appendLedger(path, { ok: 2 });
    expect(parseLedger(readFileSync(path, "utf8"))).toEqual([{ ok: 1 }, { ok: 2 }] as unknown as Entry[]);
    rmSync(path);
    const script = join(dir, "w.ts");
    writeFileSync(script, `import { appendLedger } from ${JSON.stringify(join(import.meta.dir, "gate-lib"))};
for (let i = 0; i < 60; i++) appendLedger(${JSON.stringify(path)}, { w: process.argv[2], i, pad: "x".repeat(20000) });`);
    await Promise.all([0, 1, 2, 3, 4, 5].map((w) => Bun.spawn(["bun", script, String(w)], { stdio: ["ignore", "ignore", "ignore"] }).exited));
    expect(parseLedger(readFileSync(path, "utf8")).length).toBe(360);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("concurrent gates: the same candidate is serialized (and waits), different candidates overlap, the shared ledger stays whole", async () => {
  const f = mkFixture();
  try {
    const sp = (cwd: string) => Bun.spawn(["bun", GATE, "--only", "lint"], { cwd, env: { ...f.env, GATE_FX_SLEEP: "1.5" }, stdout: "pipe", stderr: "pipe" });
    // same tree twice from the same worktree
    const a = sp(f.dir);
    await until(() => logLines(f).length >= 1);
    const b = sp(f.dir);
    expect([await a.exited, await b.exited]).toEqual([0, 0]);
    expect(logLines(f)).toEqual(["start lint", "end lint", "start lint", "end lint"]); // never overlapped
    expect(await new Response(b.stderr).text()).toContain("waiting for it");
    expect(f.ledger().length).toBe(2);
    // different candidates (second worktree, different tree) run at the same time and take different locks
    rmSync(f.log);
    writeFileSync(join(f.dir, "README.md"), "v2\n");
    git(f.dir, "commit", "-q", "-am", "v2");
    const wt = join(f.dir, "..", `${f.dir.split("/").pop()}-wt`);
    git(f.dir, "worktree", "add", "-q", wt, "HEAD~1");
    try {
      const c = sp(f.dir);
      const d = sp(wt);
      expect([await c.exited, await d.exited]).toEqual([0, 0]);
      expect(logLines(f).slice(0, 2)).toEqual(["start lint", "start lint"]); // overlapped
      const l = f.ledger();
      expect(l.length).toBe(4);
      expect(new Set(l.map((e) => e.tree)).size).toBe(2);
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }
    expect(readdirSync(join(f.dir, ".git")).filter((n) => n.endsWith(".lock") || n.endsWith(".pids"))).toEqual([]);
  } finally {
    rmFixture(f);
  }
}, 90_000);

test("reuse key covers every verdict-relevant input: changing any one of them invalidates reuse", () => {
  const graph = loadWorkspaceGraph(ROOT);
  const base = [
    "tsconfig.base.json", "bunfig.toml", "package.json", "bun.lock", "turbo.json", ".npmrc", ".nvmrc", ".node-version", ".bun-version", ".tool-versions", "mise.toml",
    "apps/web/src/a.astro", "apps/web/.env.local", "packages/ui/src/u.ts", "infra/services.sh", "workers/meowsenger/src/oidc.ts", "apps/auth-web/x.ts",
  ];
  const stage = "e2e-web";
  const h = (over: { files?: Record<string, string>; env?: Record<string, string>; t?: Partial<Toolchain>; cmd?: string[]; platform?: string; all?: string[] } = {}) => {
    const all = over.all ?? base;
    return computeStageHash(
      stage,
      stageInputFiles(stage, all, graph)!,
      stageDotenvFiles(stage),
      (p) => over.files?.[p] ?? `v1:${p}`,
      { ...tc, ...over.t },
      over.env ?? {},
      true,
      over.cmd ?? ["bun", "run", "e2e"],
      over.platform ?? "linux-x64",
    );
  };
  const ref = h();
  expect(h()).toBe(ref);
  const changes: Record<string, string> = {
    "bun version": h({ t: { bun: "9" } }),
    "node version": h({ t: { node: "99" } }),
    "gate version": h({ t: { gate: 99 } }),
    "playwright/chromium": h({ t: { playwright: "other" } }),
    platform: h({ platform: "darwin-arm64" }),
    "stage command": h({ cmd: ["bun", "run", "e2e", "--grep", "x"] }),
    lockfile: h({ files: { "bun.lock": "v2" } }),
    "turbo config": h({ files: { "turbo.json": "v2" } }),
    bunfig: h({ files: { "bunfig.toml": "v2" } }),
    "root package.json": h({ files: { "package.json": "v2" } }),
    "node pin": h({ files: { ".nvmrc": "v2" } }),
    "bun pin": h({ files: { ".bun-version": "v2" } }),
    ".npmrc": h({ files: { ".npmrc": "v2" } }),
    "app dotenv variant": h({ files: { "apps/web/.env.local": "v2" } }),
    "transitive workspace dep": h({ files: { "packages/ui/src/u.ts": "v2" } }),
    "audited cross-package file read by tests": h({ files: { "infra/services.sh": "v2" } }),
    "newly appearing pin file": h({ all: [...base, ".node-version.extra"].filter((x) => x !== ".nvmrc") }),
  };
  for (const [k, v] of Object.entries(changes)) expect(v, k).not.toBe(ref);
  for (const k of ["CI", "NODE_ENV", "NODE_OPTIONS", "TZ", "LANG", "LC_ALL", "BROWSERSLIST", "PUBLIC_X", "VITE_X", "ASTRO_X", "PLAYWRIGHT_X"]) {
    expect(KEYED_ENV(k), k).toBe(true);
    expect(h({ env: { [k]: "1" } }), `env ${k}`).not.toBe(ref);
  }
  // gate-assigned / derived variables must NOT churn the key (E2E_PORT is random per run)
  for (const k of ["E2E_PORT", "E2E_WORKERS", "E2E_NO_REUSE", "VITEST_MAX_WORKERS", "MEOWERSE_TOOLCHAIN", "TURBO_FORCE", "HOME"]) {
    expect(KEYED_ENV(k), k).toBe(false);
    expect(h({ env: { [k]: "1" } }), `env ${k}`).toBe(ref);
  }
  // unrelated package files are not inputs
  expect(h({ files: { "apps/auth-web/x.ts": "v2" } })).toBe(ref);
  // the real repo's closure for every reusable stage includes lockfile, turbo config and the toolchain pins that exist
  const real = spawnSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  for (const s of STAGES.filter((x) => x.reusable)) {
    const files = stageInputFiles(s.name, real, graph)!;
    for (const must of ["bun.lock", "turbo.json", "package.json", "bunfig.toml", "tsconfig.base.json"]) expect(files, `${s.name} ${must}`).toContain(must);
  }
  expect(stageInputFiles("e2e-web", real, graph)).toContain("infra/services.sh");
  expect(stageDotenvFiles("e2e-web")).toContain("apps/web/.env.production.local");
  expect(stageDotenvFiles("lint")).toEqual([]);
});

test("verify-reuse: pure helpers", () => {
  expect(pickReuseSample(["a", "b", "c"], new Set(["b", "c"]))).toBe("b");
  expect(pickReuseSample(["a", "b", "c"], new Set(["b", "c"]), "c")).toBe("c");
  expect(pickReuseSample(["a", "b"], new Set(["b"]), "a")).toBeUndefined();
  expect(pickReuseSample(["a"], new Set())).toBeUndefined();
  expect(reuseSound(0)).toBe(true);
  expect(reuseSound(1)).toBe(false);
  expect(reuseSound(130)).toBe(false);
});

test("--verify-reuse re-executes a reusable stage: agrees when sound, fails loudly when the recorded green is stale, refuses when nothing is reusable", () => {
  const f = mkFixture();
  try {
    expect(f.run(["--verify-reuse"]).status).toBe(EXIT.usage); // empty ledger: nothing to verify is never a silent pass
    expect(f.run(["--verify-reuse", "--only", "lint"]).status).toBe(EXIT.usage);
    expect(f.run(["--verify-reuse=lint"]).status).toBe(EXIT.usage); // lint is not reusable

    const a = f.run([]);
    expect(a.status, a.stdout + a.stderr).toBe(EXIT.pass); // full run: every stage executes and records its hash
    expect(f.ledger()[0]!.stages!.find((s) => s.name === "typecheck-selftest")?.hash).toBeDefined();

    writeFileSync(join(f.dir, "README.md"), "v2\n"); // outside every reusable closure
    git(f.dir, "commit", "-q", "-am", "readme");
    const b = f.run([]);
    expect(b.status, b.stdout + b.stderr).toBe(EXIT.pass);
    expect(b.stdout).toContain("typecheck-selftest: REUSED");
    expect(b.stdout).toContain("budget: REUSED");

    const v = f.run(["--verify-reuse=typecheck-selftest"]);
    expect(v.status, v.stdout + v.stderr).toBe(EXIT.pass);
    expect(v.stdout).toContain("REUSE VERIFIED: typecheck-selftest");
    expect(v.stdout).not.toContain("typecheck-selftest: REUSED");
    const last = f.ledger().at(-1)!;
    expect(last.verifyReuse).toBe("verified");
    expect(last.stages!.find((s) => s.name === "typecheck-selftest")?.reusedFrom).toBeUndefined();

    // an input the key cannot see (env/file outside the repo) flips the verdict: plain run still reuses the stale green...
    writeFileSync(join(f.fx, "fail-typecheck-selftest"), "");
    writeFileSync(join(f.dir, "README.md"), "v3\n");
    git(f.dir, "commit", "-q", "-am", "readme2");
    const stale = f.run([]);
    expect(stale.status).toBe(EXIT.pass);
    expect(stale.stdout).toContain("typecheck-selftest: REUSED");
    // ...and the self-check catches it
    const bad = f.run(["--verify-reuse"]);
    expect(bad.status).toBe(EXIT.fail);
    expect(bad.stderr).toContain("REUSE UNSOUND: typecheck-selftest");
    const l = f.ledger().at(-1)!;
    expect(l.result).toBe("fail");
    expect(l.verifyReuse).toBe("unsound");
    expect(l.verifyStage).toBe("typecheck-selftest");

    // the unsound verdict is acted on: the same tree is no longer a DUPLICATE, and a plain run re-runs (and fails) the stage
    const again = f.run([]);
    expect(again.status).not.toBe(EXIT.pass);
    expect(again.stdout).not.toContain("DUPLICATE");
    expect(again.stdout).not.toContain("typecheck-selftest: REUSED");
    // ...and so does every later commit with the same inputs
    writeFileSync(join(f.dir, "README.md"), "v4\n");
    git(f.dir, "commit", "-q", "-am", "readme3");
    const later = f.run([]);
    expect(later.status).toBe(EXIT.fail);
    expect(later.stdout).not.toContain("typecheck-selftest: REUSED");
    // once the stage is green again it passes fresh, still never "REUSED" from the poisoned hash
    rmSync(join(f.fx, "fail-typecheck-selftest"));
    writeFileSync(join(f.dir, "README.md"), "v5\n");
    git(f.dir, "commit", "-q", "-am", "readme4");
    const fixed = f.run([]);
    expect(fixed.status).toBe(EXIT.pass);
    expect(fixed.stdout).not.toContain("typecheck-selftest: REUSED");
  } finally {
    rmFixture(f);
  }
}, 120_000);

test("unsoundKeys/findGreen/findStageGreen: a hash proven unsound is never reused and poisons the greens that touched it", () => {
  const good = e({ stages: [{ name: "budget", sec: 1, rc: 0, hash: "H" }], sha: "a" });
  const reusedIt = e({ stages: [{ name: "budget", sec: 0, rc: 0, hash: "H", reusedFrom: "a" }], sha: "b" });
  const bad = e({ result: "fail", tree: "T2", verifyReuse: "unsound", verifyStage: "budget", stages: [{ name: "budget", sec: 1, rc: 1, hash: "H" }] });
  expect(findStageGreen([good], "budget", "H", tc, false)).toBeDefined();
  expect(findStageGreen([good, bad], "budget", "H", tc, false)).toBeUndefined(); // marker after the green
  expect(findStageGreen([bad, good], "budget", "H", tc, false)).toBeUndefined(); // order independent
  expect(findStageGreen([good, bad], "budget", "H2", tc, false)).toBeUndefined(); // (no entry for H2 at all)
  expect(findStageGreen([good, bad, e({ stages: [{ name: "budget", sec: 1, rc: 0, hash: "G" }] })], "budget", "G", tc, false)).toBeDefined(); // other hashes unaffected
  expect(findGreen([reusedIt], "T", tc, false)).toBeDefined();
  expect(findGreen([reusedIt, bad], "T", tc, false)).toBeUndefined(); // green that reused the unsound hash is not a duplicate
  expect(findGreen([good, bad], "T", tc, false)).toBeUndefined(); // nor one that executed it
  expect([...unsoundKeys([bad, e({ verifyReuse: "verified", verifyStage: "budget", stages: [{ name: "budget", sec: 1, rc: 0, hash: "Z" }] })])]).toEqual(["budget\0H"]);
});

test("a gate waiting on a live holder that is then SIGKILLed mid-stage reaps the holder's orphan before running its own stages", async () => {
  const f = mkFixture();
  let orphan = 0;
  let b: ReturnType<typeof Bun.spawn> | undefined;
  try {
    writeFileSync(join(f.fx, "hang-lint"), "");
    const a = Bun.spawn(["bun", GATE, "--only", "lint"], { cwd: f.dir, env: f.env, stdio: ["ignore", "ignore", "ignore"] });
    const orphanFile = join(f.fx, "orphan-lint.pid");
    await until(() => existsSync(orphanFile) && existsSync(join(f.dir, ".git", `meowerse-gate-${a.pid}.pids`)));
    orphan = Number(readFileSync(orphanFile, "utf8"));
    b = Bun.spawn(["bun", GATE, "--only", "lint"], { cwd: f.dir, env: { ...f.env, MEOWERSE_GATE_LOCK_WAIT_SEC: "60" }, stdout: "pipe", stderr: "pipe" });
    await until(() => readdirSync(join(f.dir, ".git")).some((n) => n.endsWith(".tmp"))); // B is parked in the lock wait loop
    await sleepMs(500);
    rmSync(join(f.fx, "hang-lint")); // B's own stage must not hang
    a.kill("SIGKILL"); // exact pid; the orphan group outlives it
    await a.exited;
    expect(await b.exited).toBe(0);
    expect(await new Response(b.stderr).text()).toContain("reaped stale stage process group");
    expect(pidAlive(orphan)).toBe(false);
    expect(logLines(f)).not.toContain("orphan-alive-at-start lint"); // dead before B's stage started
    expect(logLines(f).filter((l) => l === "start lint").length).toBe(2);
  } finally {
    if (orphan && pidAlive(orphan)) process.kill(orphan, "SIGKILL");
    rmFixture(f);
  }
}, 60_000);

test("lock wait: timeout exits 4 (not a stage failure); a signal while waiting leaves no temp file", async () => {
  const f = mkFixture();
  let orphan = 0;
  try {
    writeFileSync(join(f.fx, "hang-lint"), "");
    const a = Bun.spawn(["bun", GATE, "--only", "lint"], { cwd: f.dir, env: f.env, stdio: ["ignore", "ignore", "ignore"] });
    const orphanFile = join(f.fx, "orphan-lint.pid");
    await until(() => existsSync(orphanFile));
    orphan = Number(readFileSync(orphanFile, "utf8"));
    const r = f.run(["--only", "lint"], { MEOWERSE_GATE_LOCK_WAIT_SEC: "1" });
    expect(r.status).toBe(EXIT.lock);
    expect(r.stderr).toContain("timed out waiting for gate lock");
    expect(f.ledger()).toEqual([]);
    const b = Bun.spawn(["bun", GATE, "--only", "lint"], { cwd: f.dir, env: { ...f.env, MEOWERSE_GATE_LOCK_WAIT_SEC: "60" }, stdio: ["ignore", "ignore", "ignore"] });
    await until(() => readdirSync(join(f.dir, ".git")).some((n) => n.endsWith(".tmp")));
    b.kill("SIGTERM");
    await b.exited;
    expect(readdirSync(join(f.dir, ".git")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    a.kill("SIGKILL");
    await a.exited;
  } finally {
    if (orphan && pidAlive(orphan)) process.kill(orphan, "SIGKILL");
    rmFixture(f);
  }
}, 60_000);
