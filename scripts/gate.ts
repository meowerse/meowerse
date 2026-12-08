// Local full gate: runs the same commands as .github/workflows/ci.yml (jobs `test` + `web`), fail-fast,
// and appends one JSON line per run to a ledger shared by every worktree of this clone.
//   bun scripts/gate.ts [--force] [--cold] [--only a,b] [--list]
// A clean tree whose tree hash already has a green full-run ledger entry (same bun) is refused as a duplicate.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { attemptNo, findGreen, STAGES, type Entry } from "./gate-lib";

const out = (cmd: string[]) => spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8" }).stdout.trim();

async function freePort(): Promise<string> {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return String(p);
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

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--list")) { for (const s of STAGES) console.log(`${s.name}\t${s.cmd.join(" ")}`); process.exit(0); }
  const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : undefined;
  const unknown = only?.filter((n) => !STAGES.some((s) => s.name === n));
  if (unknown?.length) { console.error(`unknown stage(s): ${unknown}`); process.exit(2); }
  const root = out(["git", "rev-parse", "--show-toplevel"]);
  process.chdir(root);
  const ledgerPath = join(out(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]), "meowerse-gate-ledger.jsonl");
  const ledger: Entry[] = existsSync(ledgerPath)
    ? readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const tree = out(["git", "rev-parse", "HEAD^{tree}"]);
  const bun = Bun.version;
  const dirty = out(["git", "status", "--porcelain"]) !== "";
  const prior = findGreen(ledger, tree, bun, dirty);
  if (prior && !args.includes("--force") && !only) {
    console.log(`DUPLICATE: tree ${tree} already green (sha ${prior.sha}, ${prior.ts}). --force to rerun.`);
    process.exit(0);
  }

  const env: Record<string, string | undefined> = { ...process.env };
  if (args.includes("--cold")) env.TURBO_FORCE = "true"; // bypass the turbo cache entirely
  const stages: { name: string; sec: number; rc: number }[] = [];
  let result: "pass" | "fail" = "pass";
  const t0 = Date.now();
  const pre = preflight();
  if (pre) { console.error(`PREFLIGHT FAIL ${pre}`); result = "fail"; }
  for (const s of pre ? [] : STAGES.filter((x) => !only || only.includes(x.name))) {
    const e = { ...env };
    if (s.port) e.E2E_PORT = await freePort(); // a fixed port + reuseExistingServer would test another worktree's dist/
    const st = Date.now();
    console.log(`== ${s.name}: ${s.cmd.join(" ")}`);
    const rc = spawnSync(s.cmd[0], s.cmd.slice(1), { stdio: "inherit", env: e }).status ?? 1;
    stages.push({ name: s.name, sec: Math.round((Date.now() - st) / 100) / 10, rc });
    if (rc !== 0) { result = "fail"; break; }
  }
  const attempt = attemptNo(ledger, tree);
  const entry = {
    ts: new Date().toISOString(), sha: out(["git", "rev-parse", "HEAD"]), tree, bun, dirty,
    full: !only && !pre, cold: args.includes("--cold"), load: Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]),
    attempt, result, total_sec: Math.round((Date.now() - t0) / 100) / 10, stages,
  };
  appendFileSync(ledgerPath, JSON.stringify(entry) + "\n");
  const kind = result === "pass" ? (attempt === 1 ? "first-attempt PASS" : `PASS on attempt ${attempt} (earlier runs of this tree: ${attempt - 1})`) : `FAIL (attempt ${attempt})`;
  console.log(`GATE ${kind}${dirty ? " [dirty tree: not dedupable]" : ""} total ${entry.total_sec}s; ledger ${ledgerPath}`);
  process.exit(result === "pass" ? 0 : 1);
}
