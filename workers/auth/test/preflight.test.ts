import { test, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("../../../infra/cloudflare/preflight-auth.sh", import.meta.url).pathname;
function run(listing: string, exit = 0, placeholder = false) {
  const dir = mkdtempSync(join(tmpdir(), "pf-"));
  const cfg = join(dir, "wrangler.jsonc");
  writeFileSync(cfg, `{ "d1_databases": [{ "binding": "JOURNAL_DB", "database_id": "${placeholder ? "00000000-0000-0000-0000-000000000000" : "11111111-2222-3333-4444-555555555555"}" }] }`);
  const fake = join(dir, "fake-wrangler");
  writeFileSync(fake, `#!/bin/sh\ncat <<'EOF'\n${listing}\nEOF\nexit ${exit}\n`);
  chmodSync(fake, 0o755);
  return spawnSync("bash", [script], { env: { ...process.env, WRANGLER_CMD: fake, WRANGLER_CONFIG: cfg }, encoding: "utf8" });
}

test("deploy preflight: passes only when STATE_SECRET and JOURNAL_KEY are listed and the journal id is real; fails closed otherwise; prints no values", () => {
  const ok = run('[{"name":"AUTH_SIGNING_KEYS","type":"secret_text"},{"name":"STATE_SECRET","type":"secret_text"},{"name":"JOURNAL_KEY","type":"secret_text"}]');
  const noKey = run('[{"name":"STATE_SECRET","type":"secret_text"}]');
  expect(noKey.status).toBe(1);
  expect(noKey.stderr).toContain("JOURNAL_KEY");
  const ph = run('[{"name":"STATE_SECRET","type":"secret_text"},{"name":"JOURNAL_KEY","type":"secret_text"}]', 0, true);
  expect(ph.status).toBe(1);
  expect(ph.stderr).toContain("placeholder");
  expect(ok.status).toBe(0);
  const missing = run('[{"name":"AUTH_SIGNING_KEYS","type":"secret_text"}]');
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("STATE_SECRET");
  const broken = run("", 1);
  expect(broken.status).toBe(1);
  expect(ok.stdout + ok.stderr).not.toMatch(/secret_text|AUTH_SIGNING/);
});

test("auth deploy goes through the shared script: guard, shared preflight runner (map), then deploy + record", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts.deploy).toBe("bash ../../infra/cloudflare/deploy-auth.sh");
  const sh = readFileSync(new URL("../../../infra/cloudflare/deploy-auth.sh", import.meta.url), "utf8");
  const guard = sh.indexOf("infra/deploy-guard.sh auth");
  const pre = sh.indexOf("infra/run-preflights.sh auth");
  const deploy = sh.indexOf("wrangler_cmd");
  const record = sh.indexOf("infra/record-deploy.sh auth");
  expect(guard).toBeGreaterThan(-1);
  expect(guard).toBeLessThan(pre);
  expect(pre).toBeLessThan(deploy);
  expect(deploy).toBeLessThan(record);
  // Deploy scripts consume the service map via the shared runner, not hardcoded commands.
  expect(sh).not.toContain("preflight-auth.sh");
  expect(sh).not.toContain("schema-preflight.ts");

  const services = JSON.parse(readFileSync(new URL("../../../infra/services.json", import.meta.url), "utf8")) as {
    services: Record<string, { requiredEnv: string[]; schemaPreflight: string | null; preflightScripts: string[] }>;
  };
  expect(services.services.auth?.requiredEnv).toEqual(
    expect.arrayContaining(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "DATABASE_URL", "DATABASE_AUTH_TOKEN"]),
  );
  expect(services.services.auth?.schemaPreflight).toBe("bun workers/auth/scripts/schema-preflight.ts --deploy-check");
  expect(services.services.auth?.preflightScripts).toContain("infra/cloudflare/preflight-auth.sh");
  expect(services.services.meowsenger?.schemaPreflight).toBeNull();
  expect(services.services.meowsenger?.preflightScripts).toContain("infra/cloudflare/preflight-meowsenger.sh");
});

test("deploy workflow validates env for all planned services, scopes secrets through deploy-steps and uses shared scripts", () => {
  const wf = readFileSync(new URL("../../../.github/workflows/deploy.yml", import.meta.url), "utf8");
  expect(wf).toContain("bun scripts/deploy-plan.ts --base");
  expect(wf).toContain("bash infra/deploy-steps.sh check-env");
  expect(wf).toContain("bash infra/deploy-steps.sh run");
  expect(wf.indexOf("bash infra/deploy-steps.sh check-env")).toBeLessThan(wf.indexOf("bun install --frozen-lockfile"));
  expect(wf.indexOf("bun install --frozen-lockfile")).toBeLessThan(wf.indexOf("bash infra/deploy-steps.sh run"));
  expect(wf).toContain("EXPECTED_SHA: ${{ github.sha }}");
  expect(wf).toContain("secrets.DATABASE_URL");
  expect(wf).toContain("secrets.DATABASE_AUTH_TOKEN");
  expect(wf).not.toContain("env.CF != ''");
  expect(wf).not.toMatch(/wrangler deploy/);
  expect(wf).not.toContain("infra/cloudflare/preflight-auth.sh");
});
