import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, pull } from "./logs-pull";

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
    const o = { url: "https://x", token: "t", out, fetch };
    expect(await pull(o)).toBe(2);
    expect(readFileSync(join(out, "presenter", id(9), `3-${id(3)}.ndjson.gz`), "utf8")).toBe("data");
    expect(await pull(o)).toBe(0);
    expect(asked.at(-1)).toBe("/v1/batches?since=3");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("refuses the repo, hostile names, HTTP errors and plain http", async () => {
  const out = mkdtempSync(join(tmpdir(), "logs-pull-"));
  try {
    const hostile = async () => Response.json({ batches: [batch(1, "../../x")], cursor: 1, more: false });
    await expect(pull({ url: "https://x", token: "t", out: join(import.meta.dir, "logs"), fetch: hostile })).rejects.toThrow("outside");
    await expect(pull({ url: "https://x", token: "t", out, fetch: hostile })).rejects.toThrow("metadata");
    await expect(pull({ url: "https://x", token: "t", out, fetch: async () => new Response(null, { status: 401 }) })).rejects.toThrow("401");

    const file = join(out, "settings.env");
    writeFileSync(file, 'INGEST_URL="https://ingest.example/"\r\nINGEST_READ_TOKEN=abc\r\n');
    expect(loadSettings({}, file)).toEqual({ url: "https://ingest.example", token: "abc" });
    expect(() => loadSettings({ INGEST_URL: "http://ingest.example" }, file)).toThrow("https");
    expect(() => loadSettings({}, join(out, "none"))).toThrow("INGEST_URL");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
