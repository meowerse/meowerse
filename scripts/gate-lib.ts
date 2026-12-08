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

export type Entry = { tree: string; bun: string; dirty: boolean; full: boolean; result: "pass" | "fail"; [k: string]: unknown };

/** Pure: the earlier green full run that makes this run a duplicate, or undefined. A dirty tree never dedupes. */
export function findGreen(ledger: Entry[], tree: string, bun: string, dirty: boolean): Entry | undefined {
  if (dirty) return undefined;
  return ledger.find((e) => e.tree === tree && e.bun === bun && !e.dirty && e.full && e.result === "pass");
}
/** Pure: 1 on the first run of a tree, n after n-1 earlier runs (dirty runs have no stable tree, so they never count). */
export function attemptNo(ledger: Entry[], tree: string): number {
  return ledger.filter((e) => e.tree === tree && !e.dirty).length + 1;
}

export type Snap = { sha: string; tree: string; dirty: boolean };
/** Pure: a run is only recordable as clean if the tree was clean and unchanged before and after the stages. */
export function settle(pre: Snap, post: Snap): { dirty: boolean; changed: boolean } {
  const changed = pre.sha !== post.sha || pre.tree !== post.tree || pre.dirty !== post.dirty;
  return { dirty: pre.dirty || post.dirty || changed, changed };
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
