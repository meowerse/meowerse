import { constantTimeEqual } from "@meowerse/auth-shared";

export interface Env {
  DB: D1Database;
  READ_TOKEN?: string;
  UPLOAD_TOKEN_PRESENTER?: string;
}

/** App name -> the secret holding its upload token. Adding an app = one line plus the secret. */
const APPS = { presenter: "UPLOAD_TOKEN_PRESENTER" } as const;

export const LIMITS = {
  bytes: 256 << 10, // compressed body
  // shortcut: CPU for a full batch is unmeasured against the free plan's 10 ms, lower it if error 1102 shows up
  rawBytes: 1 << 20,
  perInstallPerHour: 30,
  // So one looping install cannot use up the global day.
  perInstallDailyBytes: 1 << 20,
  dailyBatches: 1000,
  // 90 days x 4 MiB (~380 MB) leaves room for indexes under D1's 500 MB per-database free limit.
  dailyBytes: 4 << 20,
  retentionDays: 90,
  page: 100,
};

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APP_VERSION = /^[0-9A-Za-z.+_-]{1,32}$/;
const APP_NAME = /^[a-z0-9-]{1,32}$/;
const INT = /^(0|[1-9]\d{0,14})$/;

const empty = (status: number, headers?: HeadersInit) => new Response(null, { status, headers });
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

function bearer(req: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const header = req.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") && constantTimeEqual(header.slice(7), secret);
}

/** Read at most `max` bytes; null when the stream is longer. */
async function readCapped(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** 0 when `body` is gzip of UTF-8 NDJSON objects within the raw cap, else the HTTP status. */
async function checkNdjson(body: Uint8Array<ArrayBuffer>): Promise<0 | 400 | 413> {
  try {
    const stream = new Response(body).body!.pipeThrough(new DecompressionStream("gzip"));
    const raw = await readCapped(stream, LIMITS.rawBytes);
    if (!raw) return 413;
    const lines = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (!lines.length) return 400;
    for (const line of lines) {
      const value: unknown = JSON.parse(line);
      if (typeof value !== "object" || value === null || Array.isArray(value)) return 400;
    }
    return 0;
  } catch {
    return 400;
  }
}

async function upload(req: Request, env: Env, ctx: ExecutionContext, app: string): Promise<Response> {
  const secret = Object.hasOwn(APPS, app) ? env[APPS[app as keyof typeof APPS]] : undefined;
  if (!bearer(req, secret)) return empty(401);
  const install = req.headers.get("x-install-id") ?? "";
  const batch = req.headers.get("x-batch-id") ?? "";
  const version = req.headers.get("x-app-version") ?? "";
  if (!UUID.test(install) || !UUID.test(batch) || !APP_VERSION.test(version)) return empty(400);
  if (req.headers.get("content-type") !== "application/gzip" || !req.body) return empty(400);
  if (Number(req.headers.get("content-length") ?? 0) > LIMITS.bytes) return empty(413);

  const exists = () =>
    env.DB.prepare("SELECT 1 AS x FROM batches WHERE app = ?1 AND install_id = ?2 AND batch_id = ?3")
      .bind(app, install, batch)
      .first();
  if (await exists()) return json({ status: "duplicate" });

  const body = await readCapped(req.body, LIMITS.bytes);
  if (!body) return empty(413);
  const bad = await checkNdjson(body);
  if (bad) return empty(bad);

  const now = Date.now();
  // One statement, so the limits hold under concurrent uploads.
  const stored = await env.DB.prepare(
    `INSERT INTO batches (app, install_id, batch_id, app_version, received_at, bytes, body)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
     WHERE (SELECT COUNT(*) FROM batches WHERE app = ?1 AND install_id = ?2 AND received_at > ?8) < ?9
       AND (SELECT COALESCE(SUM(bytes), 0) FROM batches
            WHERE app = ?1 AND install_id = ?2 AND received_at >= ?5 - ?5 % 86400000) + ?6 <= ?12
       AND ?6 <= ?11
       AND NOT EXISTS (SELECT 1 FROM usage WHERE day = CAST(?5 AS INTEGER) / 86400000 AND (n >= ?10 OR bytes + ?6 > ?11))
     ON CONFLICT (app, install_id, batch_id) DO NOTHING
     RETURNING id, NOT EXISTS (SELECT 1 FROM usage WHERE day = CAST(?5 AS INTEGER) / 86400000 AND n > 1) AS first`,
  )
    .bind(
      app, install, batch, version, now, body.byteLength, body,
      now - 3_600_000, LIMITS.perInstallPerHour, LIMITS.dailyBatches, LIMITS.dailyBytes,
      LIMITS.perInstallDailyBytes,
    )
    .first<{ first: number }>();
  if (stored) {
    // Retention purge, on the day's first stored batch (or two): the free plan has no cron slot left.
    if (stored.first) ctx.waitUntil(purge(env, now).catch((error) => logError("ingest_purge_error", error)));
    return json({ status: "stored" }, 201);
  }
  if (await exists()) return json({ status: "duplicate" });
  return empty(429, { "retry-after": "3600" });
}

async function read(req: Request, env: Env, url: URL, id: string | undefined): Promise<Response> {
  // A read token equal to an upload token (which ships in an exe) is a misconfiguration: deny.
  if (!bearer(req, env.READ_TOKEN) || Object.values(APPS).some((k) => env[k] === env.READ_TOKEN)) return empty(401);

  // Expired batches are hidden even while no upload has purged them.
  const cutoff = Date.now() - LIMITS.retentionDays * DAY;

  if (id === undefined) {
    if (req.method !== "GET") return empty(404);
    const app = url.searchParams.get("app") || null;
    const since = url.searchParams.get("since") || "0";
    if ((app !== null && !APP_NAME.test(app)) || !INT.test(since)) return empty(400);
    const { results } = await env.DB.prepare(
      `SELECT id, app, install_id AS installId, batch_id AS batchId, app_version AS appVersion,
              received_at AS receivedAt, bytes
       FROM batches WHERE id > ?1 AND (?2 IS NULL OR app = ?2) AND +received_at >= ?4 ORDER BY id LIMIT ?3`,
    )
      .bind(Number(since), app, LIMITS.page + 1, cutoff)
      .all<{ id: number }>();
    const batches = results.slice(0, LIMITS.page);
    return json({ batches, cursor: batches.at(-1)?.id ?? Number(since), more: results.length > LIMITS.page });
  }

  if (!INT.test(id)) return empty(404);
  if (req.method === "GET") {
    const row = await env.DB.prepare("SELECT body FROM batches WHERE id = ?1 AND received_at >= ?2")
      .bind(Number(id), cutoff)
      .first<{ body: ArrayBuffer | number[] }>();
    if (!row) return empty(404);
    return new Response(new Uint8Array(row.body), {
      headers: { "content-type": "application/gzip", "cache-control": "no-store" },
    });
  }
  if (req.method === "DELETE") {
    const gone = await env.DB.prepare("DELETE FROM batches WHERE id = ?1 RETURNING id").bind(Number(id)).first();
    return empty(gone ? 204 : 404);
  }
  return empty(404);
}

export async function purge(env: Env, now = Date.now()): Promise<void> {
  const cutoff = now - LIMITS.retentionDays * DAY;
  await env.DB.batch([
    // At most a week of the oldest rows per run: one unbounded DELETE over a backlog could exceed D1's limits for ever.
    env.DB.prepare(
      "DELETE FROM batches WHERE received_at < MIN(?1, (SELECT MIN(received_at) FROM batches) + ?2)",
    ).bind(cutoff, 7 * DAY),
    env.DB.prepare("DELETE FROM usage WHERE day < ?1").bind(Math.floor(cutoff / DAY)),
  ]);
}

// Class name only: driver messages may echo bound values.
const logError = (code: string, error: unknown) => console.error(code, error instanceof Error ? error.name : "unknown");

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(req.url);
      const ingest = /^\/v1\/ingest\/([^/]+)$/.exec(url.pathname);
      if (ingest && req.method === "POST") return await upload(req, env, ctx, ingest[1]!);
      const batches = /^\/v1\/batches(?:\/([^/]+))?$/.exec(url.pathname);
      if (batches) return await read(req, env, url, batches[1]);
      return empty(404);
    } catch (error) {
      logError("ingest_error", error);
      return empty(500);
    }
  },
};
