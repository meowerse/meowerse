// Privacy-safe observability preflight for every deployed Meowerse Worker.
// Uses Bun's native JSONC parser and rejects root-level export sinks; imported by the root
// security test and runnable before deployment.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const WORKERS = ["api", "auth", "auth-bot", "edge", "ingest", "meowsenger"] as const;
export const ROOT_SINKS = [
  "logpush",
  "tail_consumers",
  "streaming_tail_consumers",
  "otlp",
  "logfwdr",
] as const;

type Config = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

const SAFE_OBSERVABILITY = {
  enabled: true,
  redact_query_string: true,
  head_sampling_rate: 1,
  logs: {
    enabled: true,
    head_sampling_rate: 1,
    invocation_logs: false,
    persist: true,
    destinations: [],
  },
  traces: { enabled: false },
} as const;

function exactValue(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((v, i) => exactValue(actual[i], v));
  }
  if (isRecord(expected)) {
    if (!isRecord(actual) || !exactKeys(actual, Object.keys(expected))) return false;
    return Object.keys(expected).every((key) => exactValue(actual[key], (expected as Config)[key]));
  }
  return actual === expected;
}

function checkConfig(name: string, config: unknown): string[] {
  if (!isRecord(config)) return [`${name}: wrangler config must be a JSON object`];
  const errors: string[] = [];
  for (const sink of ROOT_SINKS) {
    if (sink in config) errors.push(`${name}: root-level log sink ${sink} is not allowed`);
  }
  if (!exactValue(config["observability"], SAFE_OBSERVABILITY)) {
    errors.push(`${name}: observability must match the privacy-safe config (logs on, invocation logs off, query redaction, no destinations/traces)`);
  }
  if ("env" in config) {
    if (!isRecord(config["env"])) errors.push(`${name}: env must be an object`);
    else {
      for (const [envName, envConfig] of Object.entries(config["env"])) {
        if (!isRecord(envConfig)) {
          errors.push(`${name}.env.${envName}: environment config must be an object`);
          continue;
        }
        for (const sink of ROOT_SINKS) {
          if (sink in envConfig) errors.push(`${name}.env.${envName}: root-level log sink ${sink} is not allowed`);
        }
        if ("observability" in envConfig && !exactValue(envConfig["observability"], SAFE_OBSERVABILITY)) {
          errors.push(`${name}.env.${envName}: observability override must match the privacy-safe config`);
        }
      }
    }
  }
  return errors;
}

/** Validate parsed or raw worker configs keyed by worker/path name. */
export function observabilityErrors(configs: Record<string, unknown>): string[] {
  return Object.entries(configs).flatMap(([name, config]) => checkConfig(name, config));
}

export function readJsonc(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
  try {
    return Bun.JSONC.parse(text);
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
}

export function discoverWorkers(root = process.cwd()): string[] {
  const dir = join(root, "workers");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "wrangler.jsonc")))
    .map((entry) => entry.name)
    .sort();
}

export function loadWorkerConfigs(root = process.cwd(), workers?: readonly string[]): Record<string, Config> {
  const dir = join(root, "workers");
  const names = workers ?? discoverWorkers(root);
  const configs: Record<string, Config> = {};
  for (const worker of names) {
    const path = join(dir, worker, "wrangler.jsonc");
    configs[`workers/${worker}/wrangler.jsonc`] = readJsonc(path) as Config;
  }
  return configs;
}

export function preflightCli(args: string[], root = process.cwd()): { code: number; stderr: string } {
  const configs: Record<string, unknown> = {};
  try {
    if (args.length) {
      for (const file of args) configs[file] = readJsonc(file);
    } else Object.assign(configs, loadWorkerConfigs(root));
  } catch (error) {
    return { code: 1, stderr: `observability-preflight: ${(error as Error).message}\n` };
  }
  const errors = observabilityErrors(configs);
  if (errors.length) return { code: 1, stderr: `${errors.join("\n")}\n` };
  return { code: 0, stderr: "" };
}

if (import.meta.main) {
  const result = preflightCli(process.argv.slice(2));
  if (result.stderr) console.error(result.stderr.trimEnd());
  process.exit(result.code);
}
