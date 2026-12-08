import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptNo, EXIT, findGreen, GATE_VERSION, parseLedger, settle, STAGES, verdictOf, type Entry } from "./gate-lib";

const e = (o: Partial<Entry>): Entry => ({ tree: "T", bun: "1", node: "20", gate: GATE_VERSION, dirty: false, full: true, result: "pass", ...o });
const tc = { gate: GATE_VERSION, bun: "1", node: "20" };

test("dedupe only on a clean, full, green entry with the same tree and bun", () => {
  expect(findGreen([e({})], "T", tc, false)).toBeDefined();
  expect(findGreen([e({})], "T", tc, true)).toBeUndefined(); // dirty now
  expect(findGreen([e({ dirty: true })], "T", tc, false)).toBeUndefined();
  expect(findGreen([e({ full: false })], "T", tc, false)).toBeUndefined(); // --only run
  expect(findGreen([e({ result: "fail" })], "T", tc, false)).toBeUndefined();
  expect(findGreen([e({ bun: "2" })], "T", tc, false)).toBeUndefined();
  expect(findGreen([e({ node: "22" })], "T", tc, false)).toBeUndefined(); // toolchain change
  expect(findGreen([e({ gate: GATE_VERSION - 1 })], "T", tc, false)).toBeUndefined(); // gate semantics change
  expect(findGreen([e({ gate: undefined })], "T", tc, false)).toBeUndefined(); // pre-v2 ledger entry
  expect(findGreen([e({ result: "invalid" })], "T", tc, false)).toBeUndefined(); // invalid is never reusable
  expect(findGreen([e({ tree: "U" })], "T", tc, false)).toBeUndefined();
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

// End to end in a throwaway repo: dirty start => exit 3 + ledger "invalid"; clean => 0.
test("gate.ts exits 3 and records invalid for a dirty tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  try {
    const sh = (...c: string[]) => spawnSync(c[0], c.slice(1), { cwd: dir, encoding: "utf8" });
    sh("git", "init", "-q"); sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i");
    // a dependency-free package so the real `install` stage passes and the preflight's ci-lint is a no-op
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts/ci-lint.ts"), "");
    writeFileSync(join(dir, "package.json"), "{}");
    sh("bun", "install");
    writeFileSync(join(dir, "x"), "dirty"); // untracked, so the tree is dirty at start
    expect(sh("bun", join(import.meta.dir, "gate.ts"), "--only", "nope").status).toBe(EXIT.usage);
    const r = sh("bun", join(import.meta.dir, "gate.ts"), "--only", "install");
    expect(r.status).toBe(EXIT.invalid);
    expect(r.stderr).toContain("INVALID");
    const l = parseLedger(readFileSync(join(dir, ".git", "meowerse-gate-ledger.jsonl"), "utf8"));
    expect(l.at(-1)?.result).toBe("invalid");
    // committed (clean): the same stage is green and exits 0
    sh("git", "add", "-A"); sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "c");
    expect(sh("bun", join(import.meta.dir, "gate.ts"), "--only", "install").status).toBe(EXIT.pass);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
