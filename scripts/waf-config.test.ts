import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const waf = readFileSync(join(root, "infra/cloudflare/waf.tf"), "utf8").replace(/\r\n/g, "\n");
// Comment lines dropped so a commented-out clause cannot satisfy a check.
const code = waf.replace(/^\s*#.*$/gm, "");

// Every custom-domain host of every Worker, plus MeowQuiz (its Worker lives in another repo).
const hosts = readdirSync(join(root, "workers")).flatMap((w) => {
  const f = join(root, "workers", w, "wrangler.jsonc");
  if (!existsSync(f)) return [];
  return [...readFileSync(f, "utf8").matchAll(/"pattern":\s*"([^"]+)",\s*"custom_domain":\s*true/g)].map((m) => m[1]!);
});

describe("edge rate limit (waf.tf)", () => {
  test("both zone rulesets use the one shared expression", () => {
    expect([...code.matchAll(/^\s*expression\s*=\s*(.+)$/gm)].map((m) => m[1])).toEqual([
      "local.waf_expression",
      "local.waf_expression",
    ]);
    expect(code).toContain(
      'waf_expression = join(" or ", [local.waf_ratelimit_expression, local.waf_quiz_library_clause])',
    );
  });

  test("covers every Worker host and the quiz public library", () => {
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) expect(code).toContain(`\\"${host}\\"`);
    expect(code).toContain(
      '(http.host in {\\"quiz.alxnko.dev\\"}) and (starts_with(http.request.uri.path, \\"/api/library/public/\\"))',
    );
  });
});
