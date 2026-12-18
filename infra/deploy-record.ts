// Deployment evidence recorder + provider-id parser for infra/deploy-state.json.
// CLI: bun infra/deploy-record.ts <service> [legacy-run-label]
// Env: DEPLOY_STATE_FILE, DEPLOY_OUTPUT_FILE, DEPLOY_PROVIDER_ID, DEPLOY_PROVIDER_ID_KIND,
//      DEPLOY_ACTOR, DEPLOY_RUN, DEPLOY_AT, DEPLOY_ROOT, ALLOW_DIRTY.
// Legacy {sha, at} service entries are preserved verbatim; new entries record full
// sourceCommit/deployedHead/provider/providerId/artifactFingerprint/actor/run/at.
// A provider id is never fabricated: missing/unparseable output records providerIdStatus=unavailable.
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ServiceDefinition {
  paths: string[];
  deployScript: string;
  preflightScripts: string[];
  schemaPreflight: string | null;
  requiredEnv: string[];
  provider: string;
  dependsOn: string[];
  smoke: string;
}

export interface ServicesFile {
  version: number;
  commonPaths: string[];
  deployOrder: string[];
  services: Record<string, ServiceDefinition>;
}

export interface ParsedProvider {
  providerId: string | null;
  providerIdKind: string | null;
  providerIdStatus: "captured" | "unavailable";
  providerIdNote?: string;
}

export interface DeployRecord {
  sha: string;
  sourceCommit: string;
  deployedHead: string;
  provider: string;
  providerId: string | null;
  providerIdKind: string | null;
  providerIdStatus: "captured" | "unavailable";
  providerIdNote?: string;
  artifactFingerprint: string;
  actor: string;
  run: string;
  at: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal color codes from wrangler output
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function jsonObjects(output: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const trimmed = output.trim();
  const tryParse = (s: string) => {
    try {
      const v = JSON.parse(s) as unknown;
      if (Array.isArray(v)) {
        for (const x of v) if (x && typeof x === "object" && !Array.isArray(x)) out.push(x as Record<string, unknown>);
      } else if (v && typeof v === "object") {
        out.push(v as Record<string, unknown>);
      }
      return true;
    } catch {
      return false;
    }
  };
  if (tryParse(trimmed)) return out;
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (t.startsWith("{") && t.endsWith("}")) tryParse(t);
  }
  return out;
}

function stringField(obj: Record<string, unknown>, keys: string[]): { key: string; value: string } | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return { key, value: value.trim() };
  }
  return undefined;
}

export function parseWorkerDeployOutput(raw: string): ParsedProvider {
  const output = stripAnsi(raw);
  const unavailable = (note: string): ParsedProvider => ({ providerId: null, providerIdKind: null, providerIdStatus: "unavailable", providerIdNote: note });

  for (const obj of [...jsonObjects(output)].reverse()) {
    const found = stringField(obj, ["current_version_id", "currentVersionId", "version_id", "versionId"]);
    if (found && UUID_RE.test(found.value)) {
      return { providerId: found.value, providerIdKind: "worker-version-id", providerIdStatus: "captured" };
    }
    const dep = stringField(obj, ["deployment_id", "deploymentId"]);
    if (dep) return { providerId: dep.value, providerIdKind: "worker-deployment-id", providerIdStatus: "captured" };
  }

  const patterns: [RegExp, string][] = [
    [/Current Version ID:\s*([0-9a-f-]{36})\b/gi, "worker-version-id"],
    [/Version ID:\s*([0-9a-f-]{36})\b/gi, "worker-version-id"],
    [/["']?(?:current_)?version_id["']?\s*[:=]\s*["']?([0-9a-f-]{36})["']?/gi, "worker-version-id"],
  ];
  for (const [re, kind] of patterns) {
    const matches = [...output.matchAll(re)].map((m) => m[1]).filter((v): v is string => !!v && UUID_RE.test(v));
    if (matches.length) {
      return { providerId: matches[matches.length - 1]!, providerIdKind: kind, providerIdStatus: "captured" };
    }
  }
  return unavailable("deploy output did not contain a recognizable Worker version ID");
}

function isPagesDeploymentUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && /(?:^|\.)pages\.dev$/i.test(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function cleanUrl(value: string): string {
  return value.replace(/[.,;:)\]]+$/, "");
}

export function parsePagesDeployOutput(raw: string): ParsedProvider {
  const output = stripAnsi(raw);
  const unavailable = (note: string): ParsedProvider => ({ providerId: null, providerIdKind: null, providerIdStatus: "unavailable", providerIdNote: note });

  // Wrangler's JSON writer emits documented pages-deploy objects with
  // deployment_id + url (alias is a separate field; never prefer it).
  for (const obj of [...jsonObjects(output)].reverse()) {
    const type = typeof obj.type === "string" ? obj.type : "";
    const isPagesDeploy = /^pages-deploy(?:-detailed)?$/.test(type) || "deployment_id" in obj || "deploymentId" in obj;
    if (!isPagesDeploy) continue;
    const id = stringField(obj, ["deployment_id", "deploymentId"]);
    if (id && /^[A-Za-z0-9_-]+$/.test(id.value)) {
      return { providerId: id.value, providerIdKind: "pages-deployment-id", providerIdStatus: "captured" };
    }
    const url = stringField(obj, ["url"]);
    if (url && isPagesDeploymentUrl(url.value)) {
      return { providerId: url.value, providerIdKind: "pages-deployment-url", providerIdStatus: "captured" };
    }
  }

  // Text output: wrangler logs "Take a peek over at <deployment url>" and may
  // append a separate "Deployment alias URL: <alias>" line. Never take the alias.
  const labeledPatterns = [
    /(?:Take a peek over at|Visit your deployment at)\s+(https:\/\/[^\s"'<>]+)/gi,
    /(?:^|\n)\s*(?:✨\s*)?Deployment URL:\s*(https:\/\/[^\s"'<>]+)/gi,
  ];
  for (const re of labeledPatterns) {
    const urls = [...output.matchAll(re)].map((m) => cleanUrl(m[1]!)).filter(isPagesDeploymentUrl);
    if (urls.length) {
      return { providerId: urls[urls.length - 1]!, providerIdKind: "pages-deployment-url", providerIdStatus: "captured" };
    }
  }
  const urls = output
    .split("\n")
    .filter((line) => !/alias/i.test(line))
    .flatMap((line) =>
      [...line.matchAll(/https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.pages\.dev(?::\d+)?(?:\/[^\s"'<>]*)?/gi)].map((m) =>
        cleanUrl(m[0]),
      ),
    )
    .filter(isPagesDeploymentUrl);
  if (urls.length) {
    return { providerId: urls[urls.length - 1]!, providerIdKind: "pages-deployment-url", providerIdStatus: "captured" };
  }
  const ids = [...output.matchAll(/Deployment ID:\s*([A-Za-z0-9_-]+)/gi)].map((m) => m[1]).filter((v): v is string => !!v);
  if (ids.length) {
    return { providerId: ids[ids.length - 1]!, providerIdKind: "pages-deployment-id", providerIdStatus: "captured" };
  }
  return unavailable("deploy output did not contain a recognizable Pages deployment URL or ID");
}

export function parseDeployOutput(provider: string, output: string): ParsedProvider {
  if (provider === "cloudflare-worker") return parseWorkerDeployOutput(output);
  if (provider === "cloudflare-pages") return parsePagesDeployOutput(output);
  return {
    providerId: null,
    providerIdKind: null,
    providerIdStatus: "unavailable",
    providerIdNote: `unknown provider '${provider}'`,
  };
}

export function defaultRoot(scriptDir: string): string {
  const envRoot = process.env.DEPLOY_ROOT;
  return envRoot ? resolve(envRoot) : resolve(scriptDir, "..");
}

export function loadServices(root: string): ServicesFile {
  const file = join(root, "infra", "services.json");
  const data = JSON.parse(readFileSync(file, "utf8")) as ServicesFile;
  if (!data || typeof data !== "object" || !data.services) throw new Error(`malformed service map: ${file}`);
  return data;
}

function git(root: string, args: string[], allowFail = false): string {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) {
    if (allowFail) return "";
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim().split("\n")[0]}`);
  }
  return r.stdout;
}

export function artifactFingerprint(root: string, paths: string[]): string {
  const hash = createHash("sha256");
  hash.update(git(root, ["ls-tree", "-r", "-z", "HEAD", "--", ...paths]));
  hash.update("\0diff\0");
  hash.update(git(root, ["diff", "--binary", "HEAD", "--", ...paths], true));
  hash.update("\0untracked\0");
  const untracked = git(root, ["ls-files", "-o", "--exclude-standard", "-z", "--", ...paths], true)
    .split("\0")
    .filter(Boolean)
    .sort();
  for (const rel of untracked) {
    hash.update(rel);
    hash.update("\0");
    try {
      hash.update(readFileSync(join(root, rel)));
    } catch {
      hash.update("<unreadable>");
    }
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;

function envPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockOwner(lockDir: string): string | null {
  try {
    return readFileSync(join(lockDir, "owner"), "utf8").split("\n")[0]?.trim() || null;
  } catch {
    return null;
  }
}

// Portable exclusive lock for the shared deploy-state file (mkdir is atomic on
// POSIX and Windows). Stale locks older than staleMs are moved aside and removed.
function acquireStateLock(stateFile: string, staleMs: number, timeoutMs: number): () => void {
  const lockDir = `${stateFile}.lock`;
  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  mkdirSync(dirname(stateFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lockDir);
      try {
        writeFileSync(join(lockDir, "owner"), `${token}\n${Date.now()}\n${process.pid}\n`);
      } catch (e) {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // original error is more useful
        }
        throw e;
      }
      return () => {
        try {
          if (lockOwner(lockDir) === token) rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // lock already removed/stolen; nothing left to clean
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let stale = false;
    try {
      stale = Date.now() - statSync(lockDir).mtimeMs > staleMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    if (stale) {
      try {
        const stillOld = Date.now() - statSync(lockDir).mtimeMs > staleMs;
        if (stillOld) {
          const staleDir = `${lockDir}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
          renameSync(lockDir, staleDir);
          rmSync(staleDir, { recursive: true, force: true });
        }
      } catch {
        // lost race with release/another cleanup; retry
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for deploy state lock ${lockDir} (stale after ${staleMs}ms)`);
    }
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
}

export interface RecordDeployOptions {
  root: string;
  service: string;
  stateFile?: string;
  output?: string;
  providerId?: string;
  providerIdKind?: string;
  actor?: string;
  run?: string;
  at?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export function recordDeploy(opts: RecordDeployOptions): { record: DeployRecord; stateFile: string } {
  const env = opts.env ?? process.env;
  const services = loadServices(opts.root);
  const svc = services.services[opts.service];
  if (!svc) throw new Error(`unknown service '${opts.service}' (known: ${Object.keys(services.services).join(", ")})`);
  const effectivePaths = [...services.commonPaths, ...svc.paths];
  const head = git(opts.root, ["rev-parse", "HEAD"]).trim();
  const sourceRaw = git(opts.root, ["log", "-1", "--format=%H", "--", ...effectivePaths], true).trim();
  const sourceCommit = sourceRaw || "none";

  let providerId = opts.providerId ?? env.DEPLOY_PROVIDER_ID ?? null;
  let providerIdKind = opts.providerIdKind ?? env.DEPLOY_PROVIDER_ID_KIND ?? null;
  if (providerId) {
    providerId = providerId.trim() || null;
    if (!providerIdKind) providerIdKind = "env-provided";
  }
  let parsed: ParsedProvider | undefined;
  if (!providerId) {
    const output = opts.output ?? (env.DEPLOY_OUTPUT_FILE && existsSync(env.DEPLOY_OUTPUT_FILE) ? readFileSync(env.DEPLOY_OUTPUT_FILE, "utf8") : "");
    parsed = parseDeployOutput(svc.provider, output);
    providerId = parsed.providerId;
    providerIdKind = parsed.providerIdKind;
  }
  const captured = !!providerId;
  const at = opts.at ?? env.DEPLOY_AT ?? (opts.now ?? new Date()).toISOString();
  const actor = opts.actor ?? env.DEPLOY_ACTOR ?? env.GITHUB_ACTOR ?? `local:${userInfo().username || env.USER || "unknown"}`;
  const run = opts.run ?? env.DEPLOY_RUN ?? env.GITHUB_RUN_ID ?? "local";
  const record: DeployRecord = {
    sha: sourceCommit,
    sourceCommit,
    deployedHead: head,
    provider: svc.provider,
    providerId,
    providerIdKind,
    providerIdStatus: captured ? "captured" : "unavailable",
    ...(captured ? {} : { providerIdNote: parsed?.providerIdNote ?? "provider deployment id not provided" }),
    artifactFingerprint: artifactFingerprint(opts.root, effectivePaths),
    actor,
    run,
    at,
  };

  const stateFile = opts.stateFile ?? env.DEPLOY_STATE_FILE ?? join(opts.root, "infra", "deploy-state.json");
  const staleMs = envPositiveInt(env, "DEPLOY_LOCK_STALE_MS", DEFAULT_LOCK_STALE_MS);
  const timeoutMs = envPositiveInt(env, "DEPLOY_LOCK_TIMEOUT_MS", DEFAULT_LOCK_TIMEOUT_MS);
  const release = acquireStateLock(stateFile, staleMs, timeoutMs);
  try {
    let state: Record<string, unknown> = {};
    if (existsSync(stateFile)) {
      const text = readFileSync(stateFile, "utf8").trim();
      if (text) {
        try {
          const parsedState = JSON.parse(text) as unknown;
          if (!parsedState || typeof parsedState !== "object" || Array.isArray(parsedState)) throw new Error("not an object");
          state = parsedState as Record<string, unknown>;
        } catch (e) {
          throw new Error(`refusing to overwrite malformed deploy state ${stateFile}: ${(e as Error).message}`);
        }
      }
    }
    state[opts.service] = record;
    const sorted = Object.fromEntries(Object.entries(state).sort(([a], [b]) => a.localeCompare(b)));
    const tmp = `${stateFile}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(sorted, null, 2)}\n`);
      renameSync(tmp, stateFile);
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure; original error wins
      }
      throw e;
    }
  } finally {
    release();
  }
  return { record, stateFile };
}

if (import.meta.main) {
  const [service, legacyLabel] = process.argv.slice(2);
  if (!service) {
    console.error("usage: deploy-record.ts <service> [legacy-run-label]");
    process.exit(2);
  }
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = defaultRoot(scriptDir);
  const env = process.env;
  const run = env.DEPLOY_RUN || legacyLabel || env.GITHUB_RUN_ID || "local";
  try {
    const { record } = recordDeploy({ root, service, run });
    if (record.providerIdStatus === "captured") {
      console.log(`recorded ${service}=${record.sourceCommit} head=${record.deployedHead} providerId=${record.providerId}`);
    } else {
      console.error(`WARN: provider deployment id unavailable for ${service}: ${record.providerIdNote}`);
      console.log(`recorded ${service}=${record.sourceCommit} head=${record.deployedHead} providerId=unavailable`);
    }
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exit(1);
  }
}
