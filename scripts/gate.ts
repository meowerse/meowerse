// Local full gate: runs the same commands as .github/workflows/ci.yml (jobs `test` + `web`), fail-fast,
// schedules independent stages concurrently within a CPU-slot budget, reuses prior clean green ledger
// entries for unaffected reusable stages by exact content hash + toolchain, and appends one JSON line
// per run to a ledger shared by every worktree of this clone.
//   bun scripts/gate.ts [--force] [--cold] [--only a,b] [--verify-reuse[=stage]] [--list]
// --verify-reuse re-executes ONE reusable stage that would have been reused (the named one, else the first with a hit) and
//   fails (exit 1, "REUSE UNSOUND") when the fresh run disagrees with the recorded green verdict; exit 2 when there is nothing to verify.
// A clean tree whose tree hash already has a green full-run ledger entry (same gate version, bun, node
// and playwright/chromium) is refused as a duplicate, naming the entry it reuses.
// Exit codes: 0 pass (or duplicate of a green entry), 1 a stage or the preflight failed, 2 usage error,
//   3 INVALID: the tree was dirty at start or changed during the run, so even green stages prove nothing about a commit.
//   An invalid run is recorded with result "invalid" and is never reusable. (A failure on a dirty tree is still exit 1.)
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import {
  acquireLock,
  affectedPackages,
  appendLedger,
  attemptNo,
  cleanStageDirs,
  computeStageHash,
  execStage,
  EXIT,
  findGreen,
  findStageGreen,
  GATE_VERSION,
  loadWorkspaceGraph,
  parseLedger,
  pickReuseSample,
  reuseSound,
  interrupt,
  isInterrupted,
  reapStale,
  setPidfileDir,
  runDag,
  settle,
  stageDotenvFiles,
  stageInputFiles,
  STAGES,
  verdictOf,
  type Entry,
  type Snap,
  type Stage,
  type StageRecord,
  type Toolchain,
} from "./gate-lib";

const out = (cmd: string[]) => spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" }).stdout?.trim() ?? "";

async function freePort(): Promise<string> {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return String(p);
}

/** Resolve exact Playwright + Chromium binary fingerprint from apps/web, or undefined in minimal repos. */
function playwrightFingerprint(root: string): string | undefined {
  const webPkg = join(root, "apps/web/package.json");
  if (!existsSync(webPkg)) return undefined;
  try {
    const reqWeb = createRequire(webPkg);
    const reqTest = createRequire(reqWeb.resolve("@playwright/test/package.json"));
    const reqPw = createRequire(reqTest.resolve("playwright/package.json"));
    const corePkgPath = reqPw.resolve("playwright-core/package.json");
    const coreDir = dirname(corePkgPath);
    const corePkg = JSON.parse(readFileSync(corePkgPath, "utf8")) as { version?: string };
    const browsers = JSON.parse(readFileSync(join(coreDir, "browsers.json"), "utf8")) as {
      browsers?: { name: string; revision: string }[];
    };
    const cr = browsers.browsers?.find((b) => b.name === "chromium")?.revision ?? "?";
    const hs = browsers.browsers?.find((b) => b.name === "chromium-headless-shell")?.revision ?? "?";
    const { chromium } = reqPw("playwright-core") as { chromium: { executablePath(): string } };
    const exe = chromium.executablePath();
    const bin = existsSync(exe) ? `${statSync(exe).size}:${Math.trunc(statSync(exe).mtimeMs)}` : "missing";
    return `${corePkg.version ?? "?"}:cr-${cr}:hs-${hs}:${process.platform}-${process.arch}:${bin}`;
  } catch {
    return "unresolved";
  }
}

function listRepoFiles(): string[] {
  return out(["git", "ls-files", "-z", "-c", "-o", "--exclude-standard"]).split("\0").filter(Boolean).sort();
}

function readEntryBytes(relPath: string): Uint8Array | string {
  try {
    return lstatSync(relPath).isSymbolicLink() ? readlinkSync(relPath) : readFileSync(relPath);
  } catch {
    return "<absent>";
  }
}

// Content hash of every tracked + untracked-not-ignored file (symlinks by target); deleted tracked files hash as absent.
function filesHash(files = listRepoFiles(), cache?: Map<string, Uint8Array | string>): string {
  const h = new Bun.CryptoHasher("sha256");
  for (const f of files) {
    h.update(f + "\0");
    let data = cache?.get(f);
    if (data === undefined) {
      data = readEntryBytes(f);
      cache?.set(f, data);
    }
    h.update(data);
  }
  return h.digest("hex");
}

// Cheap checks that fail in under a second, before any heavy command.
function preflight(): string | undefined {
  const markers = out(["git", "grep", "-nIE", "^(<<<<<<<|>>>>>>>) "]);
  if (markers) return `conflict markers:\n${markers}`;
  const ci = spawnSync("bun", ["scripts/ci-lint.ts"], { encoding: "utf8" });
  if (ci.status !== 0) return `ci-lint:\n${ci.stdout}${ci.stderr}`;
  const sh = out(["git", "ls-files", "scripts/*.sh"]).split("\n").filter(Boolean);
  if (sh.length && spawnSync("shellcheck", ["--version"]).status === 0) {
    const r = spawnSync("shellcheck", sh, { encoding: "utf8" });
    if (r.status !== 0) return `shellcheck:\n${r.stdout}`;
  }
}

function changedVsBase(): { base: string; files: string[] } | undefined {
  for (const ref of ["origin/master", "master"]) {
    const mb = spawnSync("git", ["merge-base", ref, "HEAD"], { encoding: "utf8" });
    if (mb.status !== 0) continue;
    const base = mb.stdout.trim();
    const diff = out(["git", "diff", "--name-only", base, "HEAD"]).split("\n").filter(Boolean);
    const dirty = out(["git", "status", "--porcelain"]).split("\n").filter(Boolean).map((l) => l.slice(3).trim());
    return { base: base.slice(0, 8), files: [...new Set([...diff, ...dirty])].sort() };
  }
  return undefined;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--list")) {
    for (const s of STAGES) console.log(`${s.name}\t${s.cmd.join(" ")}`);
    process.exit(EXIT.pass);
  }
  const oi = args.indexOf("--only");
  if (oi >= 0 && (!args[oi + 1] || args[oi + 1]!.startsWith("--"))) {
    console.error("usage: --only <stage,stage>; see --list");
    process.exit(EXIT.usage);
  }
  const only = oi >= 0 ? args[oi + 1]!.split(",") : undefined;
  const unknown = only?.filter((n) => !STAGES.some((s) => s.name === n));
  if (unknown?.length) {
    console.error(`unknown stage(s): ${unknown}`);
    process.exit(EXIT.usage);
  }

  const vi = args.findIndex((a) => a === "--verify-reuse" || a.startsWith("--verify-reuse="));
  const verifyReuse = vi >= 0;
  const verifyWant = verifyReuse && args[vi]!.includes("=") ? args[vi]!.split("=")[1] : undefined;
  if (verifyReuse && (only || args.includes("--cold") || args.includes("--force") || (verifyWant && !STAGES.some((s) => s.name === verifyWant && s.reusable)))) {
    console.error("usage: --verify-reuse[=<reusable stage>] cannot combine with --only/--cold/--force; see --list");
    process.exit(EXIT.usage);
  }

  // Stages run in their own process groups (so Ctrl-C/hangup no longer reaches them): on a signal, stop scheduling,
  // reap every group and exit non-zero without recording a verdict.
  const interruptAc = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      interruptAc.abort();
      void interrupt().then(() => process.exit(sig === "SIGINT" ? 130 : sig === "SIGHUP" ? 129 : 143));
    });
  }

  const root = out(["git", "rev-parse", "--show-toplevel"]);
  process.chdir(root);
  const gitCommon = out(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const staleReaped = await reapStale(gitCommon);
  if (staleReaped.length) console.error(`gate: reaped stale stage process group(s) left by a dead gate: ${staleReaped.join(", ")}`);
  setPidfileDir(gitCommon);
  // One gate per candidate at a time (a clean run: its tree; a dirty run: this worktree), so identical runs neither race on
  // dist/.astro nor both miss the dedupe. Different candidates take different locks and run concurrently. A SIGKILLed holder's lock is stale and broken.
  const lockKey = out(["git", "status", "--porcelain"]) !== "" ? `dirty:${root}` : `tree:${out(["git", "rev-parse", "HEAD^{tree}"])}`;
  const lockWaitSec = Number(process.env.MEOWERSE_GATE_LOCK_WAIT_SEC) || 1800;
  let releaseLock: () => void;
  try {
    releaseLock = await acquireLock(join(gitCommon, `meowerse-gate-${createHash("sha256").update(lockKey).digest("hex").slice(0, 16)}.lock`), {
      waitMs: lockWaitSec * 1000,
      onWait: (pid) => console.error(`gate: another gate (pid ${pid}) is running this candidate; waiting for it`),
    });
  } catch (err) {
    console.error(`gate: ${(err as Error).message}`);
    process.exit(EXIT.lock);
  }
  process.on("exit", releaseLock);
  // the holder we waited on (or a stale lock we broke) may have been SIGKILLed mid-stage: its orphaned stage groups must be gone before we build
  const lateReaped = await reapStale(gitCommon);
  if (lateReaped.length) console.error(`gate: reaped stale stage process group(s) left by a dead gate: ${lateReaped.join(", ")}`);
  const ledgerPath = join(gitCommon, "meowerse-gate-ledger.jsonl");
  const ledger: Entry[] = existsSync(ledgerPath) ? parseLedger(readFileSync(ledgerPath, "utf8")) : [];
  const fileCache = new Map<string, Uint8Array | string>();
  const initialFiles = listRepoFiles();
  const snap = (files?: string[], cache?: Map<string, Uint8Array | string>): Snap => ({
    sha: out(["git", "rev-parse", "HEAD"]),
    tree: out(["git", "rev-parse", "HEAD^{tree}"]),
    dirty: out(["git", "status", "--porcelain"]) !== "",
    files: filesHash(files, cache),
  });
  const pre0 = snap(initialFiles, fileCache);
  const tree = pre0.tree;
  const bun = Bun.version;
  const tc: Toolchain = { gate: GATE_VERSION, bun, node: process.versions.node, playwright: playwrightFingerprint(root) };
  const cold = args.includes("--cold");
  const force = args.includes("--force");
  // gitignored files (.env, stale dist/) are invisible to full-tree dedupe; see verification-gates.md
  const dirtyPre = pre0.dirty;
  const prior = findGreen(ledger, tree, tc, dirtyPre);
  if (prior && !force && !cold && !only && !verifyReuse) {
    console.log(
      `DUPLICATE: tree ${tree} already green; reusing ledger entry sha ${prior.sha} at ${prior.ts} (gate v${tc.gate}, bun ${bun}, node ${tc.node}). --force to rerun.`,
    );
    process.exit(EXIT.pass);
  }

  const graph = loadWorkspaceGraph(root);
  if (graph.size > 0) {
    const diff = changedVsBase();
    if (diff) {
      const aff = affectedPackages(diff.files, graph);
      const label = aff.all
        ? `all (${graph.size}/${graph.size}; global input changed)`
        : aff.affected.length
          ? `${aff.affected.join(", ")} (${aff.affected.length}/${graph.size})`
          : `none (0/${graph.size})`;
      console.log(`AFFECTED vs ${diff.base}: ${label}`);
    }
  }

  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    MEOWERSE_TOOLCHAIN: `v${tc.gate}:bun-${tc.bun}:node-${tc.node}`,
  };
  if (cold) baseEnv.TURBO_FORCE = "true"; // bypass the turbo cache entirely

  const hasTurbo = existsSync(join(root, "turbo.json"));
  const cpus = Math.max(2, availableParallelism());
  const selectedStages = STAGES.filter((x) => !only || only.includes(x.name));
  const stages: StageRecord[] = [];
  let stageResult: "pass" | "fail" = "pass";
  const t0 = Date.now();
  let verifyOutcome: "verified" | "unsound" | undefined;
  let verifySampleName: string | undefined;

  const pre = preflight();
  if (pre) {
    console.error(`PREFLIGHT FAIL ${pre}`);
    stageResult = "fail";
  }

  if (stageResult === "pass") {
    // 1. Run `install` first if selected (serial, validates lockfile + node_modules in ~0.1-0.4s).
    const installStage = selectedStages.find((s) => s.name === "install");
    if (installStage) {
      const st = Date.now();
      console.log(`== install: ${installStage.cmd.join(" ")}`);
      // through execStage so it has its own process group and pidfile entry: a SIGKILLed gate's orphaned install is reaped by the next start
      const rc = (await execStage(installStage.cmd, baseEnv, interruptAc.signal, false)).rc;
      stages.push({ name: installStage.name, sec: Math.round((Date.now() - st) / 100) / 10, rc });
      if (rc !== 0) stageResult = "fail";
      // Refresh playwright fingerprint in case install updated node_modules.
      tc.playwright = playwrightFingerprint(root);
    }
  }

  if (stageResult === "pass") {
    // 2. Compute exact per-stage content hashes and check clean prior ledger reuse for reusable stages.
    const readCached = (relPath: string): Uint8Array | string => {
      let v = fileCache.get(relPath);
      if (v === undefined) {
        v = readEntryBytes(relPath);
        fileCache.set(relPath, v);
      }
      return v;
    };
    const stageHashes = new Map<string, string>();
    const reusedHits = new Map<string, { entry: Entry; hash: string }>();
    const canReuse = !dirtyPre && !cold && !force && !only;

    for (const s of selectedStages) {
      if (!s.reusable) continue;
      const inputs = stageInputFiles(s.name, initialFiles, graph);
      if (!inputs) continue;
      const hash = computeStageHash(s.name, inputs, stageDotenvFiles(s.name), readCached, tc, baseEnv, !!s.browser, s.cmd);
      stageHashes.set(s.name, hash);
      if (canReuse) {
        const hit = findStageGreen(ledger, s.name, hash, tc, dirtyPre, !!s.browser);
        if (hit) reusedHits.set(s.name, { entry: hit.entry, hash });
      }
    }

    // --verify-reuse: run the sampled stage fresh instead of reusing it, then compare against the recorded verdict
    const verifySample = verifyReuse ? pickReuseSample(selectedStages.map((s) => s.name), new Set(reusedHits.keys()), verifyWant) : undefined;
    if (verifyReuse && !verifySample) {
      console.error(`VERIFY-REUSE: no reusable stage has a ledger hit${verifyWant ? ` for ${verifyWant}` : ""}; nothing verified (run a full gate on an earlier commit first)`);
      releaseLock();
      process.exit(EXIT.usage);
    }
    const verifyHit = verifySample ? reusedHits.get(verifySample) : undefined;
    if (verifySample) { reusedHits.delete(verifySample); verifySampleName = verifySample; }

    const rest: Stage[] = selectedStages
      .filter((s) => s.name !== "install")
      .map((s) => (reusedHits.has(s.name) ? { ...s, slots: 0 } : s));

    const willRunE2eWeb = rest.some((s) => s.name === "e2e-web" && !reusedHits.has("e2e-web"));
    const willRunTest = rest.some((s) => s.name === "test" && !reusedHits.has("test"));
    const maxSlots = Math.max(4, cpus);
    const concurrentPlan = rest.filter((s) => !reusedHits.has(s.name)).length > 1;

    const { results, failed } = await runDag(rest, maxSlots, async (s, _used, signal): Promise<StageRecord> => {
      const hit = reusedHits.get(s.name);
      if (hit) {
        const fromSha = String(hit.entry.sha ?? "unknown");
        console.log(
          `== ${s.name}: REUSED (hash ${hit.hash.slice(0, 12)} from sha ${fromSha.slice(0, 8)} at ${hit.entry.ts ?? "?"})`,
        );
        return { name: s.name, sec: 0, rc: 0, hash: hit.hash, reusedFrom: fromSha };
      }

      const e: Record<string, string | undefined> = { ...baseEnv };
      let cmd = s.turboCmd && hasTurbo ? [...s.turboCmd] : [...s.cmd];
      if (s.port) {
        e.E2E_NO_REUSE = "1"; // so a port taken between freePort() and bind fails instead of reusing a foreign server
        e.E2E_PORT = await freePort(); // a fixed port + reuseExistingServer would test another worktree's dist/
      }
      if (s.name === "lint" && hasTurbo) {
        cmd = [...cmd, `--concurrency=${Math.max(2, Math.min(4, Math.floor(cpus / 3)))}`];
      } else if (s.name === "typecheck" && hasTurbo) {
        cmd = [...cmd, `--concurrency=${Math.max(2, Math.min(4, Math.floor(cpus / 3)))}`];
      } else if (s.name === "test" && hasTurbo) {
        const turboConc = willRunE2eWeb ? Math.max(2, Math.min(3, Math.floor(cpus / 4))) : Math.max(2, Math.min(4, Math.floor(cpus / 3)));
        const vitestWorkers = willRunE2eWeb ? Math.max(2, Math.floor(cpus / (turboConc * 2))) : Math.max(2, Math.floor(cpus / turboConc));
        cmd = [...cmd, `--concurrency=${turboConc}`];
        e.VITEST_MAX_WORKERS = String(vitestWorkers);
      } else if (s.name === "e2e-web") {
        e.E2E_WORKERS = String(willRunTest ? Math.max(4, Math.floor(cpus / 2)) : Math.max(4, Math.min(10, Math.floor(cpus * 0.75))));
      } else if (s.name === "e2e-auth-web") {
        e.E2E_WORKERS = String(Math.max(2, Math.min(6, Math.floor(cpus / 2))));
      }

      const st = Date.now();
      console.log(`== ${s.name}: ${cmd.join(" ")}`);
      cleanStageDirs(s, root);
      const { rc, output } = await execStage(cmd, e, signal, concurrentPlan);
      const sec = Math.round((Date.now() - st) / 100) / 10;
      // buffered (concurrent) passing stages print only a tail as evidence; failures and serial stages print everything
      const shown = rc !== 0 || !concurrentPlan ? output : output.split("\n").slice(-40).join("\n");
      if (shown) process.stdout.write(shown.endsWith("\n") ? shown : shown + "\n");
      const hash = stageHashes.get(s.name);
      if (rc !== 0 && signal.aborted) {
        return { name: s.name, sec, rc, ...(hash ? { hash } : {}) };
      }
      console.log(`-- ${s.name}: ${rc === 0 ? "OK" : `FAIL (rc=${rc})`} in ${sec}s${hash ? ` [hash ${hash.slice(0, 12)}]` : ""}`);
      return { name: s.name, sec, rc, ...(hash ? { hash } : {}) };
    }, interruptAc.signal);

    for (const s of rest) {
      const r = results.get(s.name);
      if (r) stages.push(r);
    }
    if (failed) stageResult = "fail";
    if (verifySample && verifyHit && !isInterrupted()) {
      const fresh = results.get(verifySample);
      if (fresh && !reuseSound(fresh.rc)) {
        console.error(`REUSE UNSOUND: ${verifySample} was recorded green for hash ${verifyHit.hash.slice(0, 12)} (sha ${String(verifyHit.entry.sha).slice(0, 8)}) but a fresh run failed (rc=${fresh.rc})`);
        verifyOutcome = "unsound";
      } else if (fresh) {
        console.log(`REUSE VERIFIED: ${verifySample} fresh run agrees with the recorded green verdict (hash ${verifyHit.hash.slice(0, 12)})`);
        verifyOutcome = "verified";
      }
    }
  }

  if (isInterrupted()) {
    // killed stages can exit 0: an interrupted run is never a verdict and writes nothing to the ledger
    console.error("GATE INTERRUPTED: no verdict recorded");
    await interrupt();
    process.exit(130);
  }
  const { dirty, changed } = settle(pre0, snap());
  if (pre0.dirty) console.error("INVALID: the tree was dirty at start; commit or stash first (a dirty run is never authoritative)");
  if (changed) console.error("INVALID: the tree changed during the run (HEAD, status or file contents differ before/after)");
  const result = verdictOf(stageResult, dirty);
  const attempt = attemptNo(ledger, tree);
  const entry = {
    ts: new Date().toISOString(),
    sha: pre0.sha,
    tree,
    gate: GATE_VERSION,
    bun,
    node: tc.node,
    playwright: tc.playwright,
    dirty,
    full: !only && !pre,
    cold,
    load: Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]),
    attempt,
    result,
    total_sec: Math.round((Date.now() - t0) / 100) / 10,
    stages,
    ...(verifyOutcome ? { verifyReuse: verifyOutcome, verifyStage: verifySampleName } : {}),
  };
  appendLedger(ledgerPath, entry);
  const reusedCount = stages.filter((s) => s.reusedFrom).length;
  const reuseNote = reusedCount ? ` (reused ${reusedCount}/${stages.length} unaffected stages by content hash)` : "";
  const kind =
    result === "pass"
      ? attempt === 1
        ? "first-attempt PASS"
        : `PASS on attempt ${attempt} (earlier runs of this tree: ${attempt - 1})`
      : result === "fail"
        ? `FAIL (attempt ${attempt})`
        : "INVALID (dirty or changed tree; not a result, never reusable)";
  console.log(
    `GATE ${kind}${reuseNote}${dirty ? " [dirty tree: not dedupable]" : ""} total ${entry.total_sec}s; ledger ${ledgerPath}`,
  );
  process.exit(EXIT[result]);
}
