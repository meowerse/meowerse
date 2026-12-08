import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { attemptNo, findGreen, STAGES, type Entry } from "./gate-lib";

const e = (o: Partial<Entry>): Entry => ({ tree: "T", bun: "1", dirty: false, full: true, result: "pass", ...o });

test("dedupe only on a clean, full, green entry with the same tree and bun", () => {
  expect(findGreen([e({})], "T", "1", false)).toBeDefined();
  expect(findGreen([e({})], "T", "1", true)).toBeUndefined(); // dirty now
  expect(findGreen([e({ dirty: true })], "T", "1", false)).toBeUndefined();
  expect(findGreen([e({ full: false })], "T", "1", false)).toBeUndefined(); // --only run
  expect(findGreen([e({ result: "fail" })], "T", "1", false)).toBeUndefined();
  expect(findGreen([e({ bun: "2" })], "T", "1", false)).toBeUndefined();
  expect(findGreen([e({ tree: "U" })], "T", "1", false)).toBeUndefined();
});

test("attempt counts earlier clean runs of the same tree", () => {
  expect(attemptNo([], "T")).toBe(1);
  expect(attemptNo([e({ result: "fail" }), e({ dirty: true }), e({ tree: "U" })], "T")).toBe(2);
});

// Coverage equivalence: every command CI runs must be a gate stage (CI gaining a step turns this red).
test("gate stages cover every ci.yml command", () => {
  const ci = readFileSync(join(import.meta.dir, "..", ".github/workflows/ci.yml"), "utf8");
  const gate = new Set(STAGES.map((s) => s.cmd.join(" ")));
  const wanted = new Set<string>();
  for (const m of ci.matchAll(/^\s+run: (.+)$/gm)) {
    let c = m[1].replace(/^bash "\$GITHUB_WORKSPACE\/scripts\/ci-time\.sh" \S+ /, "").trim();
    if (/^bun scripts\/ci-lint\.ts|^echo |ci-time\.sh" --summary|^node -p/.test(c) || /playwright install/.test(c)) continue; // preflight / env setup
    c = c.replace(/^just (\S+)$/, "bun run $1");
    wanted.add(c);
  }
  wanted.delete("bun run typecheck"); // `just typecheck` = typecheck + selftest, two gate stages
  for (const c of ["bun run typecheck", "bun run typecheck:selftest"]) wanted.add(c);
  for (const c of wanted) expect(gate.has(c)).toBe(true);
  expect(wanted.size).toBeGreaterThanOrEqual(9);
});
