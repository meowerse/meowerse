import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKERS,
  discoverWorkers,
  loadWorkerConfigs,
  observabilityErrors,
  preflightCli,
  readJsonc,
} from "./observability-preflight";

const ROOT = join(import.meta.dir, "..");
const PREFLIGHT = join(ROOT, "scripts/observability-preflight.ts");
const SAFE_TEXT = `{
  // privacy-safe Worker observability
  "observability": {
    "enabled": true,
    "redact_query_string": true,
    "head_sampling_rate": 1,
    "logs": { "enabled": true, "head_sampling_rate": 1, "invocation_logs": false, "persist": true, "destinations": [] },
    "traces": { "enabled": false }
  }
}`;
const SAFE = {
  enabled: true,
  redact_query_string: true,
  head_sampling_rate: 1,
  logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false, persist: true, destinations: [] },
  traces: { enabled: false },
};

test("every deployed Meowerse Worker has privacy-safe observability config", () => {
  const discovered = discoverWorkers(ROOT);
  expect(discovered).toEqual([...WORKERS].sort());
  const configs = loadWorkerConfigs(ROOT);
  expect(Object.keys(configs).sort()).toEqual(
    WORKERS.map((w) => `workers/${w}/wrangler.jsonc`).sort(),
  );
  expect(observabilityErrors(configs)).toEqual([]);
});

test("observability preflight rejects unsafe or exported configs", () => {
  const ok = { observability: structuredClone(SAFE) };
  expect(observabilityErrors({ ok })).toEqual([]);
  expect(observabilityErrors({ missing: {} })).toHaveLength(1);
  expect(observabilityErrors({ list: [] })).toEqual(["list: wrangler config must be a JSON object"]);
  expect(observabilityErrors({ logsOn: { observability: { ...structuredClone(SAFE), logs: { ...SAFE.logs, invocation_logs: true } } } })).toHaveLength(1);
  expect(observabilityErrors({ destination: { observability: { ...structuredClone(SAFE), logs: { ...SAFE.logs, destinations: ["otlp://x"] } } } })).toHaveLength(1);
  expect(observabilityErrors({ trace: { observability: { ...structuredClone(SAFE), traces: { enabled: true } } } })).toHaveLength(1);
  expect(observabilityErrors({ redact: { observability: { ...structuredClone(SAFE), redact_query_string: false } } })).toHaveLength(1);
  expect(observabilityErrors({ extra: { observability: { ...structuredClone(SAFE), extra: 1 } } })).toHaveLength(1);
  expect(observabilityErrors({ envSafe: { ...structuredClone(ok), env: { production: { observability: structuredClone(SAFE) } } } })).toEqual([]);
  expect(observabilityErrors({ envUnsafe: { ...structuredClone(ok), env: { production: { observability: { enabled: true } } } } })).toHaveLength(1);
  expect(observabilityErrors({ envNotObject: { ...structuredClone(ok), env: [] } })).toContain("envNotObject: env must be an object");
  expect(observabilityErrors({ envEntryNotObject: { ...structuredClone(ok), env: { staging: null } } })).toContain("envEntryNotObject.env.staging: environment config must be an object");
  for (const sink of ["logpush", "tail_consumers", "streaming_tail_consumers", "otlp", "logfwdr"]) {
    expect(observabilityErrors({ [sink]: { ...structuredClone(ok), [sink]: {} } }), sink).toHaveLength(1);
    expect(observabilityErrors({ [`env-${sink}`]: { ...structuredClone(ok), env: { staging: { [sink]: {} } } } }), sink).toHaveLength(1);
  }
});

test("preflight parses real JSONC files rather than regexing comments away", () => {
  const parsed = readJsonc(join(ROOT, "workers/auth/wrangler.jsonc"));
  expect(observabilityErrors({ auth: parsed })).toEqual([]);
});

test("discovery validates every worker directory and reports file context on parse errors", () => {
  const root = mkdtempSync(join(tmpdir(), "obs-workers-"));
  try {
    mkdirSync(join(root, "workers/good"), { recursive: true });
    mkdirSync(join(root, "workers/bad"), { recursive: true });
    mkdirSync(join(root, "workers/not-a-worker"), { recursive: true });
    writeFileSync(join(root, "workers/good/wrangler.jsonc"), SAFE_TEXT);
    writeFileSync(join(root, "workers/bad/wrangler.jsonc"), `{ "logpush": true }`);
    expect(discoverWorkers(root)).toEqual(["bad", "good"]);
    const configs = loadWorkerConfigs(root);
    expect(observabilityErrors(configs)).toHaveLength(2);
    expect(observabilityErrors(configs).join("\n")).toContain("workers/bad/wrangler.jsonc");
    expect(() => readJsonc(join(root, "workers/missing/wrangler.jsonc"))).toThrow(/missing\/wrangler\.jsonc/);
    writeFileSync(join(root, "workers/good/wrangler.jsonc"), `{ "observability": `);
    expect(() => readJsonc(join(root, "workers/good/wrangler.jsonc"))).toThrow(/good\/wrangler\.jsonc/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preflight CLI succeeds on repo config and fails with context on unsafe/malformed files", () => {
  expect(preflightCli([], ROOT)).toEqual({ code: 0, stderr: "" });
  const repo = spawnSync(process.execPath, [PREFLIGHT], { cwd: ROOT, encoding: "utf8" });
  expect(repo.status, repo.stderr).toBe(0);

  const dir = mkdtempSync(join(tmpdir(), "obs-cli-"));
  try {
    const unsafe = join(dir, "unsafe.jsonc");
    const broken = join(dir, "broken.jsonc");
    writeFileSync(unsafe, `{ "observability": { "enabled": true } }`);
    writeFileSync(broken, `{ "observability": `);

    const unsafeRun = preflightCli([unsafe]);
    expect(unsafeRun.code).toBe(1);
    expect(unsafeRun.stderr).toContain(unsafe);
    expect(unsafeRun.stderr).toContain("observability must match");

    const brokenRun = preflightCli([broken]);
    expect(brokenRun.code).toBe(1);
    expect(brokenRun.stderr).toContain("observability-preflight:");
    expect(brokenRun.stderr).toContain(broken);

    const missingRun = preflightCli([join(dir, "absent.jsonc")]);
    expect(missingRun.code).toBe(1);
    expect(missingRun.stderr).toContain("absent.jsonc");

    const project = mkdtempSync(join(tmpdir(), "obs-project-"));
    try {
      mkdirSync(join(project, "workers/one"), { recursive: true });
      writeFileSync(join(project, "workers/one/wrangler.jsonc"), SAFE_TEXT);
      expect(preflightCli([], project).code).toBe(0);
      mkdirSync(join(project, "workers/two"), { recursive: true });
      writeFileSync(join(project, "workers/two/wrangler.jsonc"), `{ "tail_consumers": [] }`);
      const badProject = preflightCli([], project);
      expect(badProject.code).toBe(1);
      expect(badProject.stderr).toContain("workers/two/wrangler.jsonc");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
