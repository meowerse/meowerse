import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, main, PACE_MS, pull } from "./logs-pull";

const noWait = async () => {};

const id = (n: number) => `22222222-2222-4222-8222-00000000000${n}`;
const batch = (n: number, installId = id(9)) => ({ id: n, app: "presenter", installId, batchId: id(n) });

test("pulls pages, skips purged batches, resumes from the cursor", async () => {
  const out = mkdtempSync(join(tmpdir(), "logs-pull-"));
  const asked: string[] = [];
  const fetch = async (url: string, init: { headers: Record<string, string> }) => {
    expect(init.headers.authorization).toBe("Bearer t");
    const path = url.slice("https://x".length);
    asked.push(path);
    if (path === "/v1/batches?since=0") return Response.json({ batches: [batch(1), batch(2)], cursor: 2, more: true });
    if (path === "/v1/batches?since=2") return Response.json({ batches: [batch(3)], cursor: 3, more: false });
    if (path === "/v1/batches?since=3") return Response.json({ batches: [], cursor: 3, more: false });
    if (path === "/v1/batches/2") return new Response(null, { status: 404 });
    return new Response("data");
  };
  try {
    const o = { url: "https://x", token: "t", out, fetch, sleep: noWait };
    expect(await pull(o)).toEqual({ saved: 2, skipped: [] });
    expect(readFileSync(join(out, "presenter", id(9), `3-${id(3)}.ndjson.gz`), "utf8")).toBe("data");
    expect(await pull(o)).toEqual({ saved: 0, skipped: [] });
    expect(asked.at(-1)).toBe("/v1/batches?since=3");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("refuses the repo, hostile names, HTTP errors and plain http", async () => {
  const out = mkdtempSync(join(tmpdir(), "logs-pull-"));
  try {
    const hostile = async () => Response.json({ batches: [batch(1, "../../x")], cursor: 1, more: false });
    await expect(pull({ url: "https://x", token: "t", out: join(import.meta.dir, "logs"), fetch: hostile, sleep: noWait })).rejects.toThrow("outside");
    await expect(pull({ url: "https://x", token: "t", out, fetch: hostile, sleep: noWait })).rejects.toThrow("metadata");
    await expect(pull({ url: "https://x", token: "t", out, fetch: async () => new Response(null, { status: 401 }), sleep: noWait })).rejects.toThrow("401");

    const file = join(out, "settings.env");
    writeFileSync(file, 'INGEST_URL="https://ingest.example/"\r\nINGEST_READ_TOKEN=abc\r\n');
    expect(loadSettings({}, file)).toEqual({ url: "https://ingest.example", token: "abc" });
    expect(() => loadSettings({ INGEST_URL: "http://ingest.example" }, file)).toThrow("https");
    expect(() => loadSettings({}, join(out, "none"))).toThrow("INGEST_URL");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

/** A server with batches 1..3; `answer` overrides the response for a batch download. */
function server(answer: (n: number) => Response | undefined) {
  const gets: number[] = [];
  const fetch = async (url: string) => {
    const one = /\/v1\/batches\/(\d+)$/.exec(url);
    if (!one) {
      const since = Number(new URL(url).searchParams.get("since"));
      return Response.json({ batches: [1, 2, 3].filter((n) => n > since).map((n) => batch(n)), cursor: 3, more: false });
    }
    const n = Number(one[1]);
    gets.push(n);
    return answer(n) ?? new Response("data");
  };
  return { fetch, gets };
}

test("a 429 mid-page is waited out, requests are paced and nothing is fetched twice", async () => {
  const out = mkdtempSync(join(tmpdir(), "logs-pull-"));
  const waits: number[] = [];
  let limited = false;
  const { fetch, gets } = server((n) => {
    if (n !== 2 || limited) return undefined;
    limited = true;
    return new Response(null, { status: 429, headers: { "retry-after": "7" } });
  });
  try {
    const sleep = async (ms: number) => void waits.push(ms);
    expect(await pull({ url: "https://x", token: "t", out, fetch, sleep })).toEqual({ saved: 3, skipped: [] });
    expect(gets).toEqual([1, 2, 2, 3]);
    expect(waits).toEqual([PACE_MS, PACE_MS, 7000, PACE_MS, PACE_MS]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("an endless 429 keeps the cursor; a batch that keeps failing is reported and skipped", async () => {
  const out = mkdtempSync(join(tmpdir(), "logs-pull-"));
  const o = { url: "https://x", token: "t", out, sleep: noWait };
  try {
    const blocked = server((n) => (n === 2 ? new Response(null, { status: 429 }) : undefined));
    await expect(pull({ ...o, fetch: blocked.fetch })).rejects.toThrow("rate limited");
    expect(readFileSync(join(out, ".cursor-all"), "utf8")).toBe("1");

    const broken = server((n) => (n === 2 ? new Response(null, { status: 503 }) : undefined));
    const env = { INGEST_URL: "https://x", INGEST_READ_TOKEN: "t" };
    expect(await main(["--out", out], env, { fetch: broken.fetch, sleep: noWait })).toBe(1);
    expect(broken.gets).toEqual([2, 2, 2, 3]);
    expect(readFileSync(join(out, ".cursor-all"), "utf8")).toBe("3");

    // Re-reading from the start downloads only what is missing.
    rmSync(join(out, ".cursor-all"));
    const healed = server(() => undefined);
    expect(await main(["--out", out], env, { fetch: healed.fetch, sleep: noWait })).toBe(0);
    expect(healed.gets).toEqual([2]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a network error is retried, and the default sleep paces for real", async () => {
  const out = mkdtempSync(join(tmpdir(), "logs-pull-"));
  let tries = 0;
  try {
    const fetch = async () => {
      if (++tries === 1) throw new TypeError("offline");
      return Response.json({ batches: [], cursor: 0, more: false });
    };
    const started = Date.now();
    expect(await pull({ url: "https://x", token: "t", out, fetch })).toEqual({ saved: 0, skipped: [] });
    expect(Date.now() - started).toBeGreaterThanOrEqual(PACE_MS - 20);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
