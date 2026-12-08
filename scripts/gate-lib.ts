// Pure parts of scripts/gate.ts (separate so bun test coverage sees a fully covered file).
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Stage = {
  name: string;
  /** Exact CI command (checked against .github/workflows/ci.yml by scripts/gate.test.ts). */
  cmd: string[];
  /** Optional turbo-cached equivalent command (runs the exact same package script through turbo). */
  turboCmd?: string[];
  /** Stage names that must succeed before this stage starts. */
  deps?: string[];
  /** CPU admission slots reserved while this stage runs. */
  slots: number;
  /** Allocate a fresh E2E_PORT and E2E_NO_REUSE=1. */
  port?: boolean;
  /** Eligible for content-hashed reuse from a prior clean green ledger entry (never on --cold/--force/dirty). */
  reusable?: boolean;
  /** Also binds to the installed Playwright/Chromium browser fingerprint. */
  browser?: boolean;
  /** Repo-relative output dirs deleted right before the stage: turbo restores cached outputs without removing files another tree's build left behind. */
  cleanDirs?: string[];
};

// Order mirrors ci.yml. scripts/ci-time.sh and `just X` wrappers are dropped; `just X` == `bun run X` (see justfile).
// DAG edges prevent all concurrent writes to shared dirs (.astro/, dist/, ^build outputs) while overlapping
// independent heavy stages (e.g. `test` + `e2e-web`) inside the CPU-slot admission budget.
export const STAGES: Stage[] = [
  { name: "install", cmd: ["bun", "install", "--frozen-lockfile"], deps: [], slots: 12 },
  { name: "lint", cmd: ["bun", "run", "lint"], deps: ["install"], slots: 4 },
  { name: "typecheck", cmd: ["bun", "run", "typecheck"], deps: ["install", "lint"], slots: 2 },
  { name: "typecheck-selftest", cmd: ["bun", "run", "typecheck:selftest"], deps: ["install", "typecheck"], slots: 2, reusable: true },
  { name: "test", cmd: ["bun", "run", "test"], deps: ["install", "typecheck", "build-meowsenger-web"], slots: 5 },
  { name: "build-web", cmd: ["bun", "run", "--filter", "@meowerse/web", "build"], turboCmd: ["bunx", "turbo", "run", "build", "--filter=@meowerse/web"], cleanDirs: ["apps/web/dist"], deps: ["install", "lint"], slots: 2 },
  { name: "build-meowsenger-web", cmd: ["bun", "run", "--filter", "@meowerse/meowsenger-web", "build"], turboCmd: ["bunx", "turbo", "run", "build", "--filter=@meowerse/meowsenger-web"], cleanDirs: ["apps/meowsenger-web/dist"], deps: ["install", "lint"], slots: 1 },
  { name: "budget", cmd: ["bun", "run", "--filter", "@meowerse/web", "budget"], deps: ["build-web"], slots: 1, reusable: true },
  { name: "e2e-web", cmd: ["bun", "run", "--filter", "@meowerse/web", "e2e"], deps: ["build-web"], slots: 5, port: true, reusable: true, browser: true },
  { name: "e2e-auth-web", cmd: ["bun", "run", "--filter", "@meowerse/auth-web", "e2e"], deps: ["install", "lint", "test"], slots: 3, port: true, reusable: true, browser: true },
];

/** Bump when the gate's own semantics change (stages, verdict rules, hash rules): older ledger entries stop being reusable. */
export const GATE_VERSION = 4;
/** Exit codes: 0 pass (or reused green), 1 stage failed, 2 usage error, 3 INVALID (tree dirty at start or changed during the run). */
export const EXIT = { pass: 0, fail: 1, usage: 2, invalid: 3 } as const;

export type Verdict = "pass" | "fail" | "invalid";
/** The toolchain a result is only valid for; part of the reuse key. */
export type Toolchain = { gate: number; bun: string; node: string; playwright?: string };
export type StageRecord = { name: string; sec: number; rc: number; hash?: string; reusedFrom?: string };
export type Entry = {
  tree: string;
  bun: string;
  dirty: boolean;
  full: boolean;
  result: Verdict;
  gate?: number;
  node?: string;
  playwright?: string;
  sha?: string;
  ts?: string;
  stages?: StageRecord[];
  [k: string]: unknown;
};

/** An unresolved Playwright fingerprint proves nothing about the browser, so it never matches (not even another "unresolved"). */
const pwMatch = (recorded: string | undefined, tc: Toolchain) =>
  tc.playwright !== "unresolved" && recorded !== "unresolved" && (recorded ?? "") === (tc.playwright ?? "");

/** Pure: the earlier green full run that makes this run a duplicate, or undefined. A dirty tree never dedupes; gate version, bun, node and playwright must all match. */
export function findGreen(ledger: Entry[], tree: string, tc: Toolchain, dirty: boolean): Entry | undefined {
  if (dirty) return undefined;
  return ledger.find(
    (e) =>
      e.tree === tree &&
      e.gate === tc.gate &&
      e.bun === tc.bun &&
      e.node === tc.node &&
      pwMatch(e.playwright, tc) &&
      !e.dirty &&
      e.full &&
      e.result === "pass",
  );
}

/** Pure: the newest clean passing FULL-run ledger entry that itself executed `stageName` on exact `inputHash` + matching toolchain. `--only` runs may pass against a stale gitignored dist, so they never supply reuse. */
export function findStageGreen(
  ledger: Entry[],
  stageName: string,
  inputHash: string,
  tc: Toolchain,
  dirty: boolean,
  browser = false,
): { entry: Entry; stage: StageRecord } | undefined {
  if (dirty) return undefined;
  for (let i = ledger.length - 1; i >= 0; i--) {
    const e = ledger[i]!;
    if (e.dirty || !e.full || e.result !== "pass") continue;
    if (e.gate !== tc.gate || e.bun !== tc.bun || e.node !== tc.node) continue;
    if (browser && !pwMatch(e.playwright, tc)) continue;
    const st = e.stages?.find((s) => s.name === stageName && s.rc === 0 && s.hash === inputHash && !s.reusedFrom);
    if (st) return { entry: e, stage: st };
  }
  return undefined;
}

/** Pure: 1 on the first run of a tree, n after n-1 earlier runs (dirty runs have no stable tree, so they never count). */
export function attemptNo(ledger: Entry[], tree: string): number {
  return ledger.filter((e) => e.tree === tree && !e.dirty).length + 1;
}

/** `files` is a hash over the content of every tracked and untracked-not-ignored file, so an edit that leaves HEAD and status unchanged (already-modified file edited again) is still seen. */
export type Snap = { sha: string; tree: string; dirty: boolean; files: string };
/** Pure: a run is only recordable as clean if the tree was clean and unchanged before and after the stages. */
export function settle(pre: Snap, post: Snap): { dirty: boolean; changed: boolean } {
  const changed = pre.sha !== post.sha || pre.tree !== post.tree || pre.dirty !== post.dirty || pre.files !== post.files;
  return { dirty: pre.dirty || post.dirty || changed, changed };
}
/** Pure: a green run of a tree that was dirty at start or changed mid-run is INVALID, never pass. A failure stays a failure. */
export function verdictOf(result: "pass" | "fail", dirty: boolean): Verdict {
  return result === "pass" && dirty ? "invalid" : result;
}
/** Pure: parse ledger text, skipping blank or unparsable lines (a torn append must not wedge the gate). */
export function parseLedger(text: string): Entry[] {
  const out: Entry[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* skip */ }
  }
  return out;
}

// --- Workspace dependency graph, affected-package analysis, and exact per-stage input closures ---

export type WorkspacePkg = { name: string; dir: string; deps: string[] };

/** Root files whose change can affect every workspace/stage. */
export const GLOBAL_INPUTS = ["tsconfig.base.json", "bunfig.toml", "package.json", "bun.lock", "turbo.json"] as const;
const GLOBAL_SET = new Set<string>([...GLOBAL_INPUTS, "scripts/gate.ts", "scripts/gate-lib.ts"]);

/**
 * Audited cross-package dependencies outside package.json `workspace:*` fields (must mirror turbo.json):
 * - wrangler asset bundles (auth-worker -> auth-web, meowsenger-worker -> meowsenger-web)
 * - auth-worker tests importing packages/auth-sdk/src directly
 */
export const EXTRA_PKG_DEPS: Record<string, string[]> = {
  "@meowerse/auth-worker": ["@meowerse/auth-web", "@meowerse/auth"],
  "@meowerse/meowsenger-worker": ["@meowerse/meowsenger-web"],
};

/** Audited cross-repo files read by specific packages' tests (mirrors turbo.json inputs). */
export const EXTRA_FILE_TO_PKGS: { prefix: string; pkg: string }[] = [
  { prefix: "workers/meowsenger/src/oidc.ts", pkg: "@meowerse/auth-web" },
  { prefix: "workers/auth/src/dashboard.ts", pkg: "@meowerse/auth-web" },
  { prefix: "workers/auth/src/housekeeping.ts", pkg: "@meowerse/auth-web" },
  { prefix: "infra/cloudflare/preflight-auth.sh", pkg: "@meowerse/auth-worker" },
  { prefix: ".github/workflows/deploy.yml", pkg: "@meowerse/auth-worker" },
  { prefix: ".github/workflows/deploy.yml", pkg: "@meowerse/web" },
  { prefix: "infra/services.sh", pkg: "@meowerse/web" },
  { prefix: "infra/deploy-status.sh", pkg: "@meowerse/web" },
  { prefix: "infra/cloudflare/deploy.tf", pkg: "@meowerse/web" },
  { prefix: "infra/cloudflare/redirects.tf", pkg: "@meowerse/web" },
  { prefix: "infra/cloudflare/deploy-web.sh", pkg: "@meowerse/web" },
  { prefix: "infra/cloudflare/deploy-auth.sh", pkg: "@meowerse/web" },
  { prefix: "infra/cloudflare/deploy-meowsenger.sh", pkg: "@meowerse/web" },
];

/** Load workspace packages and their `workspace:*` dependency edges from `root`. */
export function loadWorkspaceGraph(root: string): Map<string, WorkspacePkg> {
  const graph = new Map<string, WorkspacePkg>();
  const rootPkgPath = join(root, "package.json");
  if (!existsSync(rootPkgPath)) return graph;
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8")) as { workspaces?: string[] };
  for (const pattern of rootPkg.workspaces ?? []) {
    const base = pattern.replace(/\/\*$/, "");
    const absBase = join(root, base);
    if (!existsSync(absBase)) continue;
    for (const entry of readdirSync(absBase).sort()) {
      const dir = `${base}/${entry}`;
      const p = join(root, dir, "package.json");
      if (!existsSync(p)) continue;
      const j = JSON.parse(readFileSync(p, "utf8")) as {
        name?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      if (!j.name) continue;
      const depSet = new Set<string>();
      for (const bag of [j.dependencies, j.devDependencies, j.peerDependencies]) {
        for (const [k, v] of Object.entries(bag ?? {})) {
          if (String(v).startsWith("workspace:")) depSet.add(k);
        }
      }
      for (const extra of EXTRA_PKG_DEPS[j.name] ?? []) depSet.add(extra);
      graph.set(j.name, { name: j.name, dir, deps: [...depSet].sort() });
    }
  }
  return graph;
}

/** Pure: transitive dependency closure of `pkgName` (including `pkgName` itself). */
export function transitiveDeps(pkgName: string, graph: Map<string, WorkspacePkg>): Set<string> {
  const seen = new Set<string>();
  const stack = [pkgName];
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const d of graph.get(cur)?.deps ?? []) stack.push(d);
  }
  return seen;
}

/** Pure: affected workspace packages (direct + transitive dependents) for a list of repo-relative changed files. */
export function affectedPackages(
  changedFiles: string[],
  graph: Map<string, WorkspacePkg>,
): { all: boolean; direct: string[]; affected: string[] } {
  const allNames = [...graph.keys()].sort();
  if (changedFiles.some((f) => GLOBAL_SET.has(f))) {
    return { all: true, direct: allNames, affected: allNames };
  }
  const direct = new Set<string>();
  const byDir = [...graph.values()].sort((a, b) => b.dir.length - a.dir.length);
  for (const f of changedFiles) {
    const pkg = byDir.find((p) => f === p.dir || f.startsWith(`${p.dir}/`));
    if (pkg) direct.add(pkg.name);
    for (const rule of EXTRA_FILE_TO_PKGS) {
      if (f === rule.prefix || f.startsWith(`${rule.prefix}/`)) direct.add(rule.pkg);
    }
  }
  // Build reverse dependency edges (dep -> dependents)
  const rev = new Map<string, string[]>();
  for (const p of graph.values()) {
    for (const d of p.deps) {
      const list = rev.get(d) ?? [];
      list.push(p.name);
      rev.set(d, list);
    }
  }
  const affected = new Set<string>(direct);
  const queue = [...direct];
  while (queue.length) {
    const cur = queue.pop()!;
    for (const dependent of rev.get(cur) ?? []) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return { all: false, direct: [...direct].sort(), affected: [...affected].sort() };
}

/** Pure: exact sorted input file list for a reusable stage, given all tracked+untracked-not-ignored repo files. */
export function stageInputFiles(
  stageName: string,
  allFiles: string[],
  graph: Map<string, WorkspacePkg>,
): string[] | undefined {
  const set = new Set<string>();
  const addGlobals = () => {
    for (const f of GLOBAL_INPUTS) if (allFiles.includes(f)) set.add(f);
  };
  const addPkgClosure = (pkgName: string) => {
    addGlobals();
    const dirs = [...transitiveDeps(pkgName, graph)].map((n) => graph.get(n)?.dir).filter((d): d is string => !!d);
    for (const f of allFiles) {
      if (dirs.some((d) => f === d || f.startsWith(`${d}/`))) set.add(f);
    }
  };

  if (stageName === "typecheck-selftest") {
    addGlobals();
    for (const f of allFiles) {
      if (f === "scripts/typecheck-selftest.test.ts") set.add(f);
      else if (/^workers\/[^/]+\/(tsconfig(\.test)?\.json|package\.json)$/.test(f)) set.add(f);
    }
    return [...set].sort();
  }
  if (stageName === "budget" || stageName === "e2e-web") {
    addPkgClosure("@meowerse/web");
    return [...set].sort();
  }
  if (stageName === "e2e-auth-web") {
    addPkgClosure("@meowerse/auth-web");
    return [...set].sort();
  }
  return undefined;
}

/** Pure: optional gitignored dotenv files that could influence a stage's build/runtime output. */
export function stageDotenvFiles(stageName: string): string[] {
  if (stageName === "budget" || stageName === "e2e-web") return [".env", "apps/web/.env"];
  if (stageName === "e2e-auth-web") return [".env", "apps/auth-web/.env"];
  return [];
}

/** Pure: deterministic SHA-256 content hash over a stage's inputs, dotenv files, relevant env vars, and toolchain. */
export function computeStageHash(
  stageName: string,
  files: string[],
  dotenvFiles: string[],
  readContent: (relPath: string) => Uint8Array | string,
  tc: Toolchain,
  env: Record<string, string | undefined>,
  browser = false,
): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(`stage:${stageName}\0gate:${tc.gate}\0bun:${tc.bun}\0node:${tc.node}\0`);
  if (browser) h.update(`playwright:${tc.playwright ?? ""}\0`);
  const envKeys = Object.keys(env)
    .filter((k) => k === "CI" || k === "NODE_ENV" || k.startsWith("PUBLIC_"))
    .sort();
  for (const k of envKeys) h.update(`env:${k}=${env[k] ?? ""}\0`);
  for (const f of [...files].sort()) {
    h.update(`f:${f}\0`);
    h.update(readContent(f));
    h.update("\0");
  }
  for (const f of [...dotenvFiles].sort()) {
    h.update(`dotenv:${f}\0`);
    h.update(readContent(f));
    h.update("\0");
  }
  return h.digest("hex");
}

/**
 * Pure DAG scheduler with CPU slot admission control and fail-fast cancellation.
 * Stages whose dependencies are satisfied and whose slot count fits in `maxSlots` run concurrently.
 * A stage whose `slots > maxSlots` runs once no other stage is active (no deadlock on low-core machines).
 */
export async function runDag<T extends { name: string; deps?: string[]; slots: number }, R extends { rc: number }>(
  stages: T[],
  maxSlots: number,
  runOne: (stage: T, activeSlots: number, signal: AbortSignal) => Promise<R>,
  outer?: AbortSignal,
): Promise<{ results: Map<string, R>; failed: boolean }> {
  const selected = new Set(stages.map((s) => s.name));
  const pending = [...stages];
  const done = new Set<string>();
  const running = new Set<Promise<void>>();
  const results = new Map<string, R>();
  const ac = new AbortController();
  let usedSlots = 0;
  let failed = false;
  // an external interrupt stops scheduling, aborts running stages and makes the DAG result a failure
  const onOuter = () => { failed = true; ac.abort(); };
  if (outer?.aborted) onOuter();
  else outer?.addEventListener("abort", onOuter, { once: true });

  const canRun = (s: T) =>
    (s.deps ?? []).every((d) => !selected.has(d) || done.has(d)) &&
    (usedSlots + s.slots <= maxSlots || (usedSlots === 0 && s.slots > maxSlots));

  while (!failed && (pending.length > 0 || running.size > 0)) {
    let startedAny = false;
    for (let i = 0; i < pending.length && !failed; ) {
      const s = pending[i]!;
      if (!canRun(s)) { i++; continue; }
      pending.splice(i, 1);
      usedSlots += s.slots;
      startedAny = true;
      const p = (async () => {
        try {
          const r = await runOne(s, usedSlots, ac.signal);
          results.set(s.name, r);
          if (r.rc !== 0) {
            failed = true;
            ac.abort();
          } else {
            done.add(s.name);
          }
        } finally {
          usedSlots -= s.slots;
        }
      })();
      running.add(p);
      p.finally(() => running.delete(p));
    }
    if (running.size === 0) break;
    if (!startedAny || pending.length === 0 || failed) await Promise.race(running);
  }
  if (running.size > 0) await Promise.allSettled(running);
  return { results, failed };
}

/** Process groups of running stages, so a gate-level signal can reap every grandchild. */
const activeGroups = new Set<number>();
let interrupted = false;
let pidfile: string | undefined;
export const isInterrupted = () => interrupted;
/** Test hook only. */
export const resetInterrupt = () => { interrupted = false; };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const killGroup = (pid: number, sig: NodeJS.Signals) => {
  try { process.kill(-pid, sig); } catch { /* group already gone */ }
};
const groupAlive = (pid: number) => {
  try { process.kill(-pid, 0); return true; } catch { return false; }
};
/** /proc/<pid>/stat field 22 (start time in ticks), or undefined when the process is gone. Guards against pid reuse. */
function procStart(pid: number): string | undefined {
  try {
    const st = readFileSync(`/proc/${pid}/stat`, "utf8");
    return st.slice(st.lastIndexOf(")") + 2).split(" ")[19];
  } catch { return undefined; }
}
/** SIGTERM the whole group, SIGKILL after `graceMs` if anything is left, then wait (bounded) until the group is gone. */
async function reapGroup(pid: number, graceMs: number, killWaitMs = 10_000): Promise<void> {
  killGroup(pid, "SIGTERM");
  let end = Date.now() + graceMs;
  while (groupAlive(pid) && Date.now() < end) await sleep(25);
  if (groupAlive(pid)) {
    killGroup(pid, "SIGKILL");
    end = Date.now() + killWaitMs;
    while (groupAlive(pid) && Date.now() < end) await sleep(25);
    if (groupAlive(pid)) console.error(`gate: process group ${pid} survived SIGKILL (uninterruptible?); giving up`);
  }
}
/** Mark the gate interrupted and kill + wait for every running stage's process group (gate SIGINT/SIGTERM/SIGHUP handler). */
export async function interrupt(graceMs = 3000): Promise<void> {
  interrupted = true;
  await Promise.all([...activeGroups].map((pid) => reapGroup(pid, graceMs)));
}

type Pidfile = { gate: number; gateStart?: string; groups: { pgid: number; start?: string }[] };
const writePidfile = () => {
  if (!pidfile) return;
  try {
    if (activeGroups.size === 0) { rmSync(pidfile, { force: true }); return; }
    const body: Pidfile = {
      gate: process.pid,
      gateStart: procStart(process.pid),
      groups: [...activeGroups].map((pgid) => ({ pgid, start: procStart(pgid) })),
    };
    writeFileSync(pidfile, JSON.stringify(body));
  } catch { /* best effort */ }
};
/** Directory-scoped pidfile of this gate's stage groups (one file per gate pid; removed when no stage runs). */
export function setPidfileDir(dir: string): void {
  pidfile = join(dir, `meowerse-gate-${process.pid}.pids`);
}
/** At gate start: reap stage groups left behind by a gate that died without cleanup (SIGKILL, power loss). Returns reaped pgids. */
export async function reapStale(dir: string, graceMs = 3000): Promise<number[]> {
  const reaped: number[] = [];
  for (const f of readdirSync(dir).filter((n) => /^meowerse-gate-\d+\.pids$/.test(n))) {
    const path = join(dir, f);
    try {
      const rec = JSON.parse(readFileSync(path, "utf8")) as Pidfile;
      const gateAlive = rec.gate !== process.pid && procStart(rec.gate) !== undefined && procStart(rec.gate) === rec.gateStart;
      if (gateAlive) continue; // another live gate owns it
      for (const g of rec.groups) {
        const cur = procStart(g.pgid);
        // a pgid cannot be reallocated while members live; if the leader is still present its start time must match
        if (groupAlive(g.pgid) && (cur === undefined || cur === g.start)) {
          await reapGroup(g.pgid, graceMs);
          reaped.push(g.pgid);
        }
      }
    } catch { /* unreadable pidfile */ }
    rmSync(path, { force: true });
  }
  return reaped;
}

/** Run one stage in its own process group; on abort the whole group (grandchildren included) is reaped before returning. Refuses to start once interrupted; an interrupted stage never reports rc 0. */
export async function execStage(
  cmd: string[],
  env: Record<string, string | undefined>,
  signal: AbortSignal,
  bufferOutput: boolean,
  graceMs = 3000,
): Promise<{ rc: number; output: string }> {
  if (signal.aborted || interrupted) return { rc: 130, output: "" };
  const child = spawn(cmd[0]!, cmd.slice(1), {
    env: env as NodeJS.ProcessEnv,
    detached: true,
    stdio: bufferOutput ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
  });
  const pid = child.pid!;
  activeGroups.add(pid);
  writePidfile();
  let output = "";
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));
  const closed = new Promise<void>((res) => child.on("close", () => res()));
  const exited = new Promise<number>((res) => {
    child.on("error", () => res(127));
    child.on("exit", (code, sig) => res(code ?? (sig ? 128 + (sig === "SIGKILL" ? 9 : 15) : 1)));
  });
  let reaping: Promise<void> | undefined;
  const onAbort = () => { reaping = reapGroup(pid, graceMs); };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    let rc = await exited;
    if (signal.aborted) await (reaping ??= reapGroup(pid, graceMs));
    // 'close' keeps the last output chunks; bounded in case a surviving grandchild still holds the pipe
    if (bufferOutput) await Promise.race([closed, sleep(5000)]);
    if (interrupted && rc === 0) rc = 130;
    return { rc, output };
  } finally {
    signal.removeEventListener("abort", onAbort);
    activeGroups.delete(pid);
    writePidfile();
  }
}

/** Delete stale stage outputs (see Stage.cleanDirs). */
export function cleanStageDirs(s: Stage, root: string): void {
  for (const d of s.cleanDirs ?? []) rmSync(join(root, d), { recursive: true, force: true });
}
