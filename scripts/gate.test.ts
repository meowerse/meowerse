import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  affectedPackages,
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
  expect(EXIT).toEqual({ pass: 0, fail: 1, usage: 2, invalid: 3 });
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
  expect(tsAff.affected).toEqual(["@meowerse/api-worker", "@meowerse/meowsenger-worker", "@meowerse/ts-shared"]);

  // 2. Mutating packages/ui affects ui + all 3 Astro apps + auth-worker + meowsenger-worker, NOT api-worker/auth-bot/edge.
  const uiAff = affectedPackages(["packages/ui/src/lib/theme.ts"], graph);
  expect(uiAff.all).toBe(false);
  expect(uiAff.affected).toEqual([
    "@meowerse/auth-web",
    "@meowerse/auth-worker",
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

test("gate version is 4 and build stages clean their dist before turbo restores cached outputs", () => {
  expect(GATE_VERSION).toBe(4);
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
