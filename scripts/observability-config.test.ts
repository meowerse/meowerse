import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WORKERS, loadWorkerConfigs, observabilityErrors } from "./observability-preflight";

const ROOT = join(import.meta.dir, "..");
const SAFE = {
  enabled: true,
  redact_query_string: true,
  head_sampling_rate: 1,
  logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false, persist: true, destinations: [] },
  traces: { enabled: false },
};

test("every deployed Meowerse Worker has privacy-safe observability config", () => {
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
  expect(observabilityErrors({ logsOn: { observability: { ...structuredClone(SAFE), logs: { ...SAFE.logs, invocation_logs: true } } } })).toHaveLength(1);
  expect(observabilityErrors({ destination: { observability: { ...structuredClone(SAFE), logs: { ...SAFE.logs, destinations: ["otlp://x"] } } } })).toHaveLength(1);
  expect(observabilityErrors({ trace: { observability: { ...structuredClone(SAFE), traces: { enabled: true } } } })).toHaveLength(1);
  expect(observabilityErrors({ redact: { observability: { ...structuredClone(SAFE), redact_query_string: false } } })).toHaveLength(1);
  expect(observabilityErrors({ envSafe: { ...structuredClone(ok), env: { production: { observability: structuredClone(SAFE) } } } })).toEqual([]);
  expect(observabilityErrors({ envUnsafe: { ...structuredClone(ok), env: { production: { observability: { enabled: true } } } } })).toHaveLength(1);
  for (const sink of ["logpush", "tail_consumers", "streaming_tail_consumers", "otlp", "logfwdr"]) {
    expect(observabilityErrors({ [sink]: { ...structuredClone(ok), [sink]: {} } }), sink).toHaveLength(1);
    expect(observabilityErrors({ [`env-${sink}`]: { ...structuredClone(ok), env: { staging: { [sink]: {} } } } }), sink).toHaveLength(1);
  }
});

test("preflight parses real JSONC files rather than regexing comments away", () => {
  const text = readFileSync(join(ROOT, "workers/auth/wrangler.jsonc"), "utf8");
  expect(text).toContain("//");
  const parsed = Bun.JSONC.parse(text);
  expect(observabilityErrors({ auth: parsed })).toEqual([]);
});
