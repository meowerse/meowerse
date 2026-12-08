// Pure parts of scripts/gate.ts (separate so bun test coverage sees a fully covered file).
export type Stage = { name: string; cmd: string[]; port?: boolean };
// Order mirrors ci.yml. scripts/ci-time.sh and `just X` wrappers are dropped; `just X` == `bun run X` (see justfile).
export const STAGES: Stage[] = [
  { name: "install", cmd: ["bun", "install", "--frozen-lockfile"] },
  { name: "lint", cmd: ["bun", "run", "lint"] },
  { name: "typecheck", cmd: ["bun", "run", "typecheck"] },
  { name: "typecheck-selftest", cmd: ["bun", "run", "typecheck:selftest"] },
  { name: "test", cmd: ["bun", "run", "test"] },
  { name: "build-web", cmd: ["bun", "run", "--filter", "@meowerse/web", "build"] },
  { name: "build-meowsenger-web", cmd: ["bun", "run", "--filter", "@meowerse/meowsenger-web", "build"] },
  { name: "budget", cmd: ["bun", "run", "--filter", "@meowerse/web", "budget"] },
  { name: "e2e-web", cmd: ["bun", "run", "--filter", "@meowerse/web", "e2e"], port: true },
  { name: "e2e-auth-web", cmd: ["bun", "run", "--filter", "@meowerse/auth-web", "e2e"], port: true },
];

/** Bump when the gate's own semantics change (stages, verdict rules): older ledger entries stop being reusable. */
export const GATE_VERSION = 2;
/** Exit codes: 0 pass (or reused green), 1 stage failed, 2 usage error, 3 INVALID (tree dirty at start or changed during the run). */
export const EXIT = { pass: 0, fail: 1, usage: 2, invalid: 3 } as const;

export type Verdict = "pass" | "fail" | "invalid";
/** The toolchain a result is only valid for; part of the reuse key. */
export type Toolchain = { gate: number; bun: string; node: string };
export type Entry = { tree: string; bun: string; dirty: boolean; full: boolean; result: Verdict; gate?: number; node?: string; [k: string]: unknown };

/** Pure: the earlier green full run that makes this run a duplicate, or undefined. A dirty tree never dedupes; gate version, bun and node must all match. */
export function findGreen(ledger: Entry[], tree: string, tc: Toolchain, dirty: boolean): Entry | undefined {
  if (dirty) return undefined;
  return ledger.find((e) => e.tree === tree && e.gate === tc.gate && e.bun === tc.bun && e.node === tc.node && !e.dirty && e.full && e.result === "pass");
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
