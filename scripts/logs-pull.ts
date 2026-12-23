// Download new log batches from workers/ingest to a folder outside the repo.
//   bun scripts/logs-pull.ts [--app presenter] [--out <dir>]
// INGEST_URL and INGEST_READ_TOKEN come from the environment or ~/.meowerse-logs.env (KEY=value).
// Paced: the edge rate limit (infra/cloudflare/waf.tf) is shared with login and chat.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

const APP = /^[a-z0-9-]{1,32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

type Batch = { id: number; app: string; installId: string; batchId: string };
type Fetch = (url: string, init: { headers: Record<string, string>; redirect: "error" }) => Promise<Response>;

export function loadSettings(env: Record<string, string | undefined>, file = join(homedir(), ".meowerse-logs.env")) {
  const fromFile: Record<string, string> = {};
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = /^\s*([A-Z_]+)\s*=\s*"?([^"]*?)"?\s*$/.exec(line);
      if (match) fromFile[match[1]!] = match[2]!;
    }
  }
  const url = env.INGEST_URL || fromFile.INGEST_URL;
  const token = env.INGEST_READ_TOKEN || fromFile.INGEST_READ_TOKEN;
  if (!url || !token) throw new Error(`set INGEST_URL and INGEST_READ_TOKEN (environment or ${file})`);
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" && hostname !== "localhost" && hostname !== "127.0.0.1") {
    throw new Error("INGEST_URL must be https");
  }
  return { url: url.replace(/\/+$/, ""), token };
}

export const PACE_MS = 500;
const TRIES = 3;
const RATE_LIMIT_TRIES = 10;

/** A request that failed in a way that may be specific to what was asked for. */
class Failed extends Error {}

export async function pull(o: {
  url: string;
  token: string;
  out: string;
  app?: string;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<{ saved: number; skipped: number[] }> {
  const out = resolve(o.out);
  const inRepo = relative(REPO, out);
  if (inRepo !== ".." && !inRepo.startsWith(`..${sep}`) && !isAbsolute(inRepo)) {
    throw new Error("the output folder must be outside the repository");
  }
  if (o.app !== undefined && !APP.test(o.app)) throw new Error("bad app name");
  const sleep = o.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  let first = true;
  /** Paced GET: waits out 429, retries other failures. null = the batch is gone (404). */
  const get = async <T>(path: string, read: (res: Response) => Promise<T>): Promise<T | null> => {
    let failures = 0;
    let limited = 0;
    for (;;) {
      if (!first) await sleep(PACE_MS);
      first = false;
      let why: string;
      try {
        const res = await (o.fetch ?? fetch)(`${o.url}${path}`, {
          headers: { authorization: `Bearer ${o.token}` },
          redirect: "error",
        });
        if (res.ok) return await read(res);
        // Purged or deleted since it was listed.
        if (res.status === 404 && path.startsWith("/v1/batches/")) return null;
        if (res.status === 401 || res.status === 403) throw new Error(`GET ${path} -> ${res.status}`);
        if (res.status === 429) {
          if (++limited >= RATE_LIMIT_TRIES) throw new Error(`GET ${path} -> still rate limited, run again later`);
          await sleep((Number(res.headers.get("retry-after")) || 10) * 1000);
          continue;
        }
        why = String(res.status);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("GET ")) throw error;
        why = error instanceof Error ? error.message : "request failed";
      }
      if (++failures >= TRIES) throw new Failed(`GET ${path} -> ${why}`);
    }
  };

  mkdirSync(out, { recursive: true });
  const cursorFile = join(out, `.cursor-${o.app ?? "all"}`);
  let since = existsSync(cursorFile) ? Number(readFileSync(cursorFile, "utf8")) || 0 : 0;
  let saved = 0;
  const skipped: number[] = [];
  for (;;) {
    const query = `since=${since}${o.app ? `&app=${o.app}` : ""}`;
    const page = (await get(
      `/v1/batches?${query}`,
      (res) => res.json() as Promise<{ batches: Batch[]; cursor: number; more: boolean }>,
    ))!;
    for (const b of page.batches) {
      // The names become paths, so never trust the server with them.
      if (!Number.isSafeInteger(b.id) || !APP.test(b.app) || !UUID.test(b.installId) || !UUID.test(b.batchId)) {
        throw new Error("unexpected batch metadata");
      }
      const dir = join(out, b.app, b.installId);
      const file = join(dir, `${b.id}-${b.batchId}.ndjson.gz`);
      if (!existsSync(file)) {
        try {
          const data = await get(`/v1/batches/${b.id}`, async (res) => new Uint8Array(await res.arrayBuffer()));
          if (data) {
            mkdirSync(dir, { recursive: true });
            // Rename so an interrupted write is never taken for a saved batch.
            writeFileSync(`${file}.part`, data);
            renameSync(`${file}.part`, file);
            saved++;
          }
        } catch (error) {
          if (!(error instanceof Failed)) throw error;
          console.error(`skipped batch ${b.id}: ${error.message}`);
          skipped.push(b.id);
        }
      }
      since = b.id;
      writeFileSync(cursorFile, String(since));
    }
    since = page.cursor;
    writeFileSync(cursorFile, String(since));
    if (!page.more) return { saved, skipped };
  }
}

export async function main(argv: string[], env: Record<string, string | undefined>, deps: Partial<Parameters<typeof pull>[0]> = {}) {
  const arg = (name: string) => {
    const at = argv.indexOf(name);
    return at < 0 ? undefined : argv[at + 1];
  };
  const out = arg("--out") ?? join(homedir(), "meowerse-logs");
  const { saved, skipped } = await pull({ ...loadSettings(env), out, app: arg("--app"), ...deps });
  console.log(`saved ${saved} new batch(es) to ${resolve(out)}`);
  if (!skipped.length) return 0;
  console.error(`${skipped.length} batch(es) skipped; delete the .cursor-* file there to try them again`);
  return 1;
}

if (import.meta.main) process.exitCode = await main(process.argv, process.env);
