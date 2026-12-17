import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Strip // and /* */ comments outside strings, then trailing commas, so shipped jsonc parses.
function parseJsonc(src: string): any {
  let out = "";
  let inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const n = src[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") out += src[++i]!;
      else if (c === '"') inStr = false;
    } else if (c === '"') { inStr = true; out += c; }
    else if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") i++; out += "\n"; }
    else if (c === "/" && n === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i++; }
    else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const ROOT = join(import.meta.dir, "..");
const workers = readdirSync(join(ROOT, "workers")).filter((d) => {
  try { readFileSync(join(ROOT, "workers", d, "wrangler.jsonc")); return true; } catch { return false; }
});

test("every deployed Meowerse Worker has privacy-safe observability config", () => {
  expect(workers.sort()).toEqual(["api", "auth", "auth-bot", "edge", "meowsenger"]);
  for (const w of workers) {
    const cfg = parseJsonc(readFileSync(join(ROOT, "workers", w, "wrangler.jsonc"), "utf8"));
    expect(cfg.observability, w).toEqual({
      enabled: true,
      redact_query_string: true,
      head_sampling_rate: 1,
      logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false, persist: true, destinations: [] },
      traces: { enabled: false },
    });
  }
});
