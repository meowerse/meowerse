// Proves the worker typecheck gate bites: a deliberate type error must exit non-zero and a clean
// file must exit zero, under each worker's REAL tsconfig (strict, noUncheckedIndexedAccess, types).
// Fixtures live in a throwaway `.selftest-*` dir next to each tsconfig and are always removed.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const WORKERS = ["api", "auth", "auth-bot", "edge", "ingest", "meowsenger"];
const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

type TscResult = { code: number; out: string };

/** Async tsc over `files` using `<worker>/<config>` as the base; returns exit code + output. */
async function tsc(worker: string, config: string, files: Record<string, string>): Promise<TscResult> {
  const wdir = join(ROOT, "workers", worker);
  const dir = mkdtempSync(join(wdir, ".selftest-"));
  made.push(dir);
  for (const [name, src] of Object.entries(files)) writeFileSync(join(dir, name), src);
  // `extends` keeps compilerOptions; the fixture's own include/exclude replace the worker's.
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({ extends: `../${config}`, include: Object.keys(files), exclude: [] }),
  );
  const p = Bun.spawn([TSC, "-p", dir], { cwd: wdir, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, out: stdout + stderr };
}

/** Run async jobs with bounded concurrency so all 18 real tsc checks finish in ~2-3s without CPU thrashing. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const TSC = join(ROOT, "node_modules/.bin/tsc");
setDefaultTimeout(240_000); // real tsc runs, on a possibly loaded machine

const BAD = 'export const n: number = "not a number";\n';
const GOOD = "export const n: number = 1;\n";
// Only an error because of the base config's noUncheckedIndexedAccess.
const UNCHECKED = "const a: number[] = [];\nexport const f = a[0].toFixed();\n";
const NODE_IMPORT = 'import { readFileSync } from "node:fs";\nexport const r = readFileSync;\n';

describe("typecheck gate bites", () => {
  type Job = { key: string; worker: string; config: string; files: Record<string, string> };
  const jobs: Job[] = [];
  for (const w of WORKERS) {
    const js = w === "edge";
    const [bad, good] = js
      ? ["/** @type {number} */\nexport const n = 'not a number';\n", "/** @type {number} */\nexport const n = 1;\n"]
      : [BAD, GOOD];
    const ext = js ? "js" : "ts";
    const prodBad: Record<string, string> = { [`bad.${ext}`]: bad, [`good.${ext}`]: good };
    if (!js) Object.assign(prodBad, { "idx.ts": UNCHECKED, "n.ts": NODE_IMPORT });
    jobs.push({ key: `${w}:prod:clean`, worker: w, config: "tsconfig.json", files: { [`good.${ext}`]: good } });
    jobs.push({ key: `${w}:prod:bad`, worker: w, config: "tsconfig.json", files: prodBad });
    if (!js) {
      jobs.push({ key: `${w}:test:clean`, worker: w, config: "tsconfig.test.json", files: { "good.ts": GOOD, "n.ts": NODE_IMPORT } });
      jobs.push({ key: `${w}:test:bad`, worker: w, config: "tsconfig.test.json", files: { "bad.ts": BAD, "idx.ts": UNCHECKED } });
    }
  }

  const results = new Map<string, TscResult>();
  beforeAll(async () => {
    const limit = Math.max(2, Math.min(6, availableParallelism()));
    const settled = await mapPool(jobs, limit, async (j) => [j.key, await tsc(j.worker, j.config, j.files)] as const);
    for (const [k, v] of settled) results.set(k, v);
  });

  for (const w of WORKERS) {
    const js = w === "edge";
    const ext = js ? "js" : "ts";
    test(`${w}: prod config fails on type errors, passes a clean file`, () => {
      const clean = results.get(`${w}:prod:clean`)!;
      expect(clean.out).toBe("");
      expect(clean.code).toBe(0);
      const r = results.get(`${w}:prod:bad`)!;
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(`bad.${ext}`);
      expect(r.out).not.toContain(`good.${ext}`);
      if (!js) {
        expect(r.out).toContain("idx.ts"); // noUncheckedIndexedAccess enforced
        expect(r.out).toContain("n.ts"); // prod config has no node types
      }
    });

    if (js) continue;
    test(`${w}: test config accepts node: imports, still rejects type errors`, () => {
      const ok = results.get(`${w}:test:clean`)!;
      expect(ok.out).toBe("");
      expect(ok.code).toBe(0);
      const r = results.get(`${w}:test:bad`)!;
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("bad.ts");
      expect(r.out).toContain("idx.ts");
    });
  }
});

describe("wiring", () => {
  const pkg = (w: string) => JSON.parse(readFileSync(join(ROOT, "workers", w, "package.json"), "utf8")) as { scripts: Record<string, string> };
  for (const w of WORKERS) {
    test(`${w} has a typecheck script that runs tsc`, () => {
      expect(pkg(w).scripts.typecheck).toMatch(/\btsc -p tsconfig\.json\b/);
    });
  }
  test("turbo and root expose a typecheck task", () => {
    expect(JSON.parse(readFileSync(join(ROOT, "turbo.json"), "utf8")).tasks.typecheck).toBeDefined();
    expect(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.typecheck).toBe("turbo run typecheck");
  });
});
