// Canonical change plan from the authoritative infra/services.json map.
// Usage: bun scripts/deploy-plan.ts --base <sha> [--head <sha>] [--root <dir>]
//          [--plan-out <file>] [--steps-out <file>] [--github-output <file>]
// - base is REQUIRED (no silent HEAD~1/HEAD fallback; workflow_dispatch has no reliable event.before)
// - base and head must be valid commits; base must be an ancestor of head
// - when --head is given it must equal the checked-out HEAD (no stale/outdated candidate)
// - changed files are diffed base..head (all accumulated commits) and matched against
//   commonPaths + each service's dependency paths
// Output: deploy plan JSON, optional TSV deploy steps (service<TAB>deployScript in deployOrder),
// optional GitHub outputs (service ids normalized `-` -> `_`).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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

export interface DeployPlan {
  version: number;
  base: string;
  head: string;
  changedFiles: string[];
  commonChanged: boolean;
  changedServices: string[];
  services: Record<string, { changed: boolean; script: string; paths: string[] }>;
  steps: { service: string; script: string }[];
}

export function outputKey(service: string): string {
  return service.replace(/[^A-Za-z0-9_]/g, "_");
}

function git(root: string, args: string[], encoding: "utf8" | "buffer" = "utf8") {
  return spawnSync("git", args, { cwd: root, encoding, maxBuffer: 64 * 1024 * 1024 });
}

function gitText(root: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = git(root, args);
  return {
    ok: r.status === 0,
    out: typeof r.stdout === "string" ? r.stdout : "",
    err: typeof r.stderr === "string" ? r.stderr : "",
  };
}

function resolveCommit(root: string, ref: string, label: string): string {
  const r = gitText(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!r.ok || !r.out.trim()) throw new Error(`${label} '${ref}' is not a valid commit`);
  return r.out.trim();
}

function pathMatches(file: string, prefix: string): boolean {
  return file === prefix || file.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

export function loadServicesFile(root: string): ServicesFile {
  const file = join(root, "infra", "services.json");
  const data = JSON.parse(readFileSync(file, "utf8")) as ServicesFile;
  if (!data || typeof data !== "object" || !data.services || !Array.isArray(data.commonPaths) || !Array.isArray(data.deployOrder)) {
    throw new Error(`malformed service map: ${file}`);
  }
  for (const name of Object.keys(data.services)) {
    if (!data.deployOrder.includes(name)) throw new Error(`service '${name}' is missing from deployOrder in ${file}`);
  }
  for (const name of data.deployOrder) {
    if (!data.services[name]) throw new Error(`deployOrder names unknown service '${name}' in ${file}`);
  }
  return data;
}

export function planChanges(root: string, baseRef: string | undefined, headRef?: string): DeployPlan {
  if (!baseRef || !baseRef.trim()) {
    throw new Error("--base <sha> is required: no previous deployed commit is assumed (no HEAD~1 fallback)");
  }
  if (/^0+$/.test(baseRef.trim())) throw new Error(`base '${baseRef}' is an all-zero placeholder, not a real commit`);
  const servicesFile = loadServicesFile(root);
  const base = resolveCommit(root, baseRef.trim(), "base");
  const currentHead = gitText(root, ["rev-parse", "HEAD"]);
  if (!currentHead.ok || !currentHead.out.trim()) throw new Error("could not resolve checked-out HEAD");
  const head = headRef && headRef.trim() ? resolveCommit(root, headRef.trim(), "head") : currentHead.out.trim();
  if (head !== currentHead.out.trim()) {
    throw new Error(`stale candidate: requested head ${head} does not match checked-out HEAD ${currentHead.out.trim()}`);
  }
  const anc = spawnSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: root, encoding: "utf8" });
  if (anc.status !== 0) throw new Error(`base ${base} is not an ancestor of head ${head}`);

  // --no-renames keeps the old path in the diff too: rename detection would
  // otherwise emit only the new path and could skip the service losing the file.
  const diff = git(root, ["diff", "--no-renames", "--name-only", "-z", base, head]);
  if (diff.status !== 0) throw new Error(`git diff failed: ${String(diff.stderr || "").trim()}`);
  const changedFiles = (typeof diff.stdout === "string" ? diff.stdout : diff.stdout.toString("utf8")).split("\0").filter(Boolean).sort();
  const commonChanged = changedFiles.some((f) => servicesFile.commonPaths.some((p) => pathMatches(f, p)));

  const planServices: DeployPlan["services"] = {};
  const changedSet = new Set<string>();
  for (const [name, def] of Object.entries(servicesFile.services)) {
    const changed = commonChanged || changedFiles.some((f) => def.paths.some((p) => pathMatches(f, p)));
    if (changed) changedSet.add(name);
    planServices[name] = { changed, script: def.deployScript, paths: def.paths };
  }
  const changedServices = servicesFile.deployOrder.filter((name) => changedSet.has(name));
  const steps = changedServices.map((service) => {
    const script = servicesFile.services[service]!.deployScript;
    if (!script || script.includes("..") || !/^[A-Za-z0-9_./-]+$/.test(script)) {
      throw new Error(`invalid deployScript for ${service}: ${JSON.stringify(script)}`);
    }
    return { service, script };
  });
  return { version: servicesFile.version, base, head, changedFiles, commonChanged, changedServices, services: planServices, steps };
}

interface Args {
  base?: string;
  head?: string;
  root?: string;
  planOut?: string;
  stepsOut?: string;
  githubOutput?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  const map: Record<string, keyof Args> = {
    "--base": "base",
    "--head": "head",
    "--root": "root",
    "--plan-out": "planOut",
    "--steps-out": "stepsOut",
    "--github-output": "githubOutput",
  };
  for (let i = 0; i < argv.length; i++) {
    const key = map[argv[i]!];
    if (!key) throw new Error(`unknown argument: ${argv[i]}`);
    const val = argv[i + 1];
    if (val === undefined) throw new Error(`missing value for ${argv[i]}`);
    args[key] = val;
    i++;
  }
  return args;
}

function main(argv: string[]): number {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`);
    return 2;
  }
  try {
    const root = args.root ? resolve(args.root) : gitText(process.cwd(), ["rev-parse", "--show-toplevel"]).out.trim();
    if (!root) throw new Error("not inside a git repository (use --root)");
    const plan = planChanges(root, args.base, args.head);
    const planJson = `${JSON.stringify(plan, null, 2)}\n`;
    if (args.planOut) writeFileSync(args.planOut, planJson);
    else process.stdout.write(planJson);
    if (args.stepsOut) {
      writeFileSync(args.stepsOut, plan.steps.map((s) => `${s.service}\t${s.script}`).join("\n") + (plan.steps.length ? "\n" : ""));
    }
    if (args.githubOutput) {
      const lines: string[] = [`base=${plan.base}`, `head=${plan.head}`, `changed_services=${plan.changedServices.join(",")}`, `steps=${plan.steps.length}`];
      for (const service of Object.keys(plan.services)) lines.push(`${outputKey(service)}=${plan.services[service]!.changed ? "1" : "0"}`);
      writeFileSync(args.githubOutput, `${lines.join("\n")}\n`, { flag: "a" });
    }
    if (args.planOut) {
      console.log(`deploy-plan: base=${plan.base} head=${plan.head} changed=${plan.changedServices.join(",") || "none"}${args.stepsOut ? ` steps=${plan.steps.length}` : ""}`);
    }
    return 0;
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
