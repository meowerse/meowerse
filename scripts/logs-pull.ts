// Download new log batches from workers/ingest to a folder outside the repo.
//   bun scripts/logs-pull.ts [--app presenter] [--out <dir>]
// INGEST_URL and INGEST_READ_TOKEN come from the environment or ~/.meowerse-logs.env (KEY=value).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export async function pull(o: { url: string; token: string; out: string; app?: string; fetch?: Fetch }): Promise<number> {
  const out = resolve(o.out);
  const inRepo = relative(REPO, out);
  if (inRepo !== ".." && !inRepo.startsWith(`..${sep}`) && !isAbsolute(inRepo)) {
    throw new Error("the output folder must be outside the repository");
  }
  if (o.app !== undefined && !APP.test(o.app)) throw new Error("bad app name");
  const get = async (path: string) => {
    const res = await (o.fetch ?? fetch)(`${o.url}${path}`, {
      headers: { authorization: `Bearer ${o.token}` },
      redirect: "error",
    });
    // 404 on a single batch: purged or deleted since it was listed.
    if (res.status === 404 && path.startsWith("/v1/batches/")) return null;
    if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
    return res;
  };

  mkdirSync(out, { recursive: true });
  const cursorFile = join(out, `.cursor-${o.app ?? "all"}`);
  let since = existsSync(cursorFile) ? Number(readFileSync(cursorFile, "utf8")) || 0 : 0;
  let saved = 0;
  for (;;) {
    const query = `since=${since}${o.app ? `&app=${o.app}` : ""}`;
    const page = (await (await get(`/v1/batches?${query}`))!.json()) as { batches: Batch[]; cursor: number; more: boolean };
    for (const b of page.batches) {
      // The names become paths, so never trust the server with them.
      if (!Number.isSafeInteger(b.id) || !APP.test(b.app) || !UUID.test(b.installId) || !UUID.test(b.batchId)) {
        throw new Error("unexpected batch metadata");
      }
      const res = await get(`/v1/batches/${b.id}`);
      if (!res) continue;
      const dir = join(out, b.app, b.installId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${b.id}-${b.batchId}.ndjson.gz`), new Uint8Array(await res.arrayBuffer()));
      saved++;
    }
    since = page.cursor;
    writeFileSync(cursorFile, String(since));
    if (!page.more) return saved;
  }
}

if (import.meta.main) {
  const arg = (name: string) => {
    const at = process.argv.indexOf(name);
    return at < 0 ? undefined : process.argv[at + 1];
  };
  const out = arg("--out") ?? join(homedir(), "meowerse-logs");
  const saved = await pull({ ...loadSettings(process.env), out, app: arg("--app") });
  console.log(`saved ${saved} new batch(es) to ${resolve(out)}`);
}
