import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Deploy wiring is easy to break silently; these guard the service-map and deploy fixes.
const root = join(__dirname, "../../../..");
const read = (f: string) => readFileSync(join(root, f), "utf8");
const services = JSON.parse(read("infra/services.json")) as {
  version: number;
  commonPaths: string[];
  deployOrder: string[];
  services: Record<
    string,
    {
      paths: string[];
      deployScript: string;
      preflightScripts: string[];
      schemaPreflight: string | null;
      requiredEnv: string[];
      provider: string;
      dependsOn: string[];
      smoke: string;
    }
  >;
};

describe("deploy config", () => {
  it("has one authoritative service map covering all services and common root inputs", () => {
    expect(services.version).toBe(1);
    expect(Object.keys(services.services).sort()).toEqual(["api", "auth", "auth-bot", "meowsenger", "web", "worker"]);
    expect(services.deployOrder).toEqual(["api", "worker", "web", "auth", "auth-bot", "meowsenger"]);
    expect(services.deployOrder.indexOf("auth")).toBeLessThan(services.deployOrder.indexOf("auth-bot"));
    for (const p of ["bun.lock", "package.json", "tsconfig.base.json", "bunfig.toml", "turbo.json"]) {
      expect(services.commonPaths).toContain(p);
    }
    for (const [name, svc] of Object.entries(services.services)) {
      expect(svc.paths.length, name).toBeGreaterThan(0);
      expect(existsSync(join(root, svc.deployScript)), `${name} deploy script`).toBe(true);
      for (const pre of svc.preflightScripts) expect(existsSync(join(root, pre)), `${name} preflight ${pre}`).toBe(true);
      for (const path of svc.paths) expect(existsSync(join(root, path)), `${name} path ${path}`).toBe(true);
    }
  });

  it("includes shared workspace dependency paths in each service", () => {
    for (const svc of ["web", "auth", "meowsenger"]) {
      expect(services.services[svc]!.paths, svc).toContain("packages/ui");
      expect(services.services[svc]!.paths, svc).toContain("packages/brand");
    }
    expect(services.services.api!.paths).toContain("packages/ts-shared");
    expect(services.services.meowsenger!.paths).toContain("packages/ts-shared");
    expect(services.services.meowsenger!.paths).toContain("packages/auth-sdk");
    expect(services.services.meowsenger!.paths).toContain("packages/auth-shared");
    expect(services.services.auth!.paths).toContain("packages/auth-shared");
    expect(services.services["auth-bot"]!.paths).toContain("packages/auth-shared");
  });

  it("every deploy script uses the shared guard, preflight (where defined) and record path", () => {
    for (const [name, svc] of Object.entries(services.services)) {
      const sh = read(svc.deployScript);
      expect(sh, name).toContain(`bash infra/deploy-guard.sh ${name}`);
      expect(sh, name).toContain(`bash infra/record-deploy.sh ${name}`);
      expect(sh, name).toContain("DEPLOY_OUTPUT_FILE");
      for (const pre of svc.preflightScripts) expect(sh, name).toContain(`bash ${pre}`);
      expect(sh.indexOf("infra/deploy-guard.sh"), name).toBeLessThan(sh.indexOf("infra/record-deploy.sh"));
    }
    const auth = read("infra/cloudflare/deploy-auth.sh");
    expect(auth).toContain("bun workers/auth/scripts/schema-preflight.ts --deploy-check");
    expect(auth.indexOf("preflight-auth.sh")).toBeLessThan(auth.indexOf("schema-preflight.ts"));
    expect(auth.indexOf("schema-preflight.ts")).toBeLessThan(auth.indexOf('"${wrangler_cmd[@]}" deploy'));
    const bot = read("infra/cloudflare/deploy-auth-bot.sh");
    expect(bot).toContain("preflight-auth-bot.sh");
  });

  it("CI deploys web to production, not a preview (W-11)", () => {
    const web = read("infra/cloudflare/deploy-web.sh");
    expect(web).toMatch(/pages deploy apps\/web\/dist --project-name meowerse-web --branch main --commit-hash/);
  });

  it("Terraform consumes the authoritative service map, including common paths and auth-bot", () => {
    const tf = read("infra/cloudflare/deploy.tf");
    expect(tf).toMatch(/jsondecode\(file\("\$\{path\.module\}\/\.\.\/services\.json"\)\)/);
    expect(tf).toContain("local.service_defs.services");
    expect(tf).toContain("local.service_defs.commonPaths");
    expect(tf).toContain("svc.deployScript");
    expect(tf).toContain("svc.paths");
    expect(tf).not.toContain("workers/api");
    expect(tf).not.toContain("workers/auth-bot");
  });

  it("deploy workflow requires an explicit base, plans from services.json, and runs shared scripts", () => {
    const wf = read(".github/workflows/deploy.yml");
    expect(wf).toMatch(/workflow_dispatch:\s*\n\s*inputs:\s*\n\s*base_sha:\s*\n\s*description:[^\n]+\n\s*required: true/);
    expect(wf).toContain("bun scripts/deploy-plan.ts --base");
    expect(wf).not.toMatch(/rev-parse HEAD~1/);
    expect(wf).not.toMatch(/bunx wrangler/);
    expect(wf).not.toMatch(/\|\|\s*true\b/);
    expect(wf).not.toContain("env.CF != ''");
    expect(wf).toContain("EXPECTED_SHA: ${{ github.sha }}");
    expect(wf).toContain("secrets.DATABASE_URL");
    expect(wf).toContain("secrets.DATABASE_AUTH_TOKEN");
    expect(wf).toContain("actions/upload-artifact@");
    expect(wf).toContain("DEPLOY_STATE_FILE");
    expect(wf).not.toMatch(/git push|contents: write/);
    for (const svc of Object.values(services.services)) {
      expect(wf).not.toContain(svc.deployScript);
    }
    expect(wf).toContain('bash "$script"');
  });

  it("deploy-status reads services from the map and both legacy and current state", () => {
    const status = read("infra/deploy-status.sh");
    expect(status).toContain("services_list");
    expect(status).not.toContain("for svc in api web worker auth meowsenger");
    expect(status).toContain("sourceCommit");
    expect(status).toContain("providerId");
    expect(status).toContain("--full");
    expect(status).toContain("legacy");
  });

  it("meow.alxnko.eu.org redirects to meow.alxnko.dev, not alxnko.dev (B24, W-15)", () => {
    const tf = read("infra/cloudflare/redirects.tf");
    expect(tf).toContain('expression  = "http.host == \\"meow.alxnko.eu.org\\""');
    expect(tf).toContain('expression = "concat(\\"https://meow.alxnko.dev\\", http.request.uri.path)"');
    expect(tf).toContain('expression  = "http.host in {\\"alxnko.eu.org\\" \\"www.alxnko.eu.org\\"}"');
  });
});
