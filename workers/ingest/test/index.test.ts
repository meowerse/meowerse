import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { LIMITS, type Env } from "../src/index";

/** D1 stand-in on node:sqlite (the D1 engine), built from the shipped schema.sql. */
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const rows = () => {
      // node:sqlite binds ?N by name ("?N"), D1 by position.
      const named = Object.fromEntries(args.map((v, i) => [`?${i + 1}`, v]));
      return db.prepare(sql).all(named as never);
    };
    const stmt = {
      bind: (...a: unknown[]) => ((args = a), stmt),
      first: async () => rows()[0] ?? null,
      all: async () => ({ results: rows() }),
      run: async () => ({ results: rows() }),
    };
    return stmt;
  };
  const batch = async (stmts: { run(): Promise<unknown> }[]) => Promise.all(stmts.map((s) => s.run()));
  return { db, d1: { prepare, batch } as unknown as D1Database };
}

const UPLOAD = "upload-token-test";
const READ = "read-token-test";
const INSTALL = "11111111-1111-4111-8111-111111111111";
const uuid = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const NDJSON = gzipSync('{"level":"info","msg":"a"}\n{"level":"error","msg":"b"}\n');

let fake: ReturnType<typeof fakeD1>;
let env: Env;
beforeEach(() => {
  fake = fakeD1();
  env = { DB: fake.d1, READ_TOKEN: READ, UPLOAD_TOKEN_PRESENTER: UPLOAD };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Opts = { token?: string; app?: string; install?: string; batch?: string; body?: BodyInit; headers?: Record<string, string> };
const send = (o: Opts = {}) =>
  worker.fetch(
    new Request(`https://ingest.test/v1/ingest/${o.app ?? "presenter"}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${o.token ?? UPLOAD}`,
        "content-type": "application/gzip",
        "x-install-id": o.install ?? INSTALL,
        "x-batch-id": o.batch ?? uuid(1),
        "x-app-version": "1.2.3",
        ...o.headers,
      },
      body: o.body ?? NDJSON,
      duplex: "half",
    } as RequestInit),
    env,
  );
const call = (path: string, token: string | null = READ, method = "GET") =>
  worker.fetch(
    new Request(`https://ingest.test${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} }),
    env,
  );
const count = () => (fake.db.prepare("SELECT COUNT(*) AS n FROM batches").get() as { n: number }).n;

describe("auth separation", () => {
  it("upload token cannot read, list or delete; read token cannot upload", async () => {
    await send();
    for (const [path, method] of [["/v1/batches", "GET"], ["/v1/batches/1", "GET"], ["/v1/batches/1", "DELETE"]] as const) {
      for (const token of [UPLOAD, "wrong", null]) expect((await call(path, token, method)).status).toBe(401);
    }
    expect((await send({ token: READ, batch: uuid(2) })).status).toBe(401);
    expect(count()).toBe(1);
  });

  it("rejects unknown apps, unset secrets and a read token equal to an upload token", async () => {
    for (const app of ["nope", "toString", "__proto__"]) expect((await send({ app })).status).toBe(401);
    env.UPLOAD_TOKEN_PRESENTER = undefined;
    expect((await send({ token: "" })).status).toBe(401);
    env.READ_TOKEN = undefined;
    expect((await call("/v1/batches", "")).status).toBe(401);
    env.READ_TOKEN = env.UPLOAD_TOKEN_PRESENTER = UPLOAD;
    expect((await call("/v1/batches", UPLOAD)).status).toBe(401);
  });

  it("sends no CORS headers and no error detail", async () => {
    const res = await send({ token: "wrong" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(await res.text()).toBe("");
    expect((await call("/v1/ingest/presenter", UPLOAD, "OPTIONS")).status).toBe(404);
  });
});

describe("size and shape", () => {
  it.each([
    ["install id", { install: "../etc" }],
    ["uppercase uuid", { batch: "AAAAAAAA-2222-4222-8222-000000000001" }],
    ["app version", { headers: { "x-app-version": "1 2" } }],
    ["content type", { headers: { "content-type": "application/json" } }],
    ["not gzip", { body: '{"a":1}\n' }],
    ["truncated gzip", { body: NDJSON.subarray(0, 12) }],
    ["empty", { body: gzipSync("") }],
    ["array line", { body: gzipSync("[1]\n") }],
    ["bad json", { body: gzipSync('{"a":1}\nnope\n') }],
    ["blank line", { body: gzipSync('{"a":1}\n\n{"a":2}\n') }],
    ["bad utf-8", { body: gzipSync(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])) }],
  ])("400 on %s", async (_name, opts) => {
    expect((await send(opts as Opts)).status).toBe(400);
    expect(count()).toBe(0);
  });

  it("413 on declared, streamed and decompressed oversize", async () => {
    const big = new Uint8Array(LIMITS.bytes + 1);
    expect((await send({ headers: { "content-length": String(big.length) } })).status).toBe(413);
    const stream = new ReadableStream({ start: (c) => (c.enqueue(big), c.close()) });
    expect((await send({ body: stream })).status).toBe(413);
    expect((await send({ body: gzipSync(`{"a":"${"x".repeat(LIMITS.rawBytes)}"}`) })).status).toBe(413);
    expect(count()).toBe(0);
  });
});

describe("idempotency and limits", () => {
  it("a repeated batch id succeeds without a second row", async () => {
    expect((await send()).status).toBe(201);
    const again = await send();
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: "duplicate" });
    expect(count()).toBe(1);
  });

  it("limits each install per hour, but a retry still succeeds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < LIMITS.perInstallPerHour; i++) expect((await send({ batch: uuid(i) })).status).toBe(201);
    const over = await send({ batch: uuid(999) });
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe("3600");
    expect((await send({ batch: uuid(0) })).status).toBe(200);
    expect((await send({ install: uuid(5), batch: uuid(999) })).status).toBe(201);
    vi.setSystemTime(Date.now() + 3_600_001);
    expect((await send({ batch: uuid(999) })).status).toBe(201);
  });

  it("caps one install's bytes per day without affecting others", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2027, 0, 1, 12) });
    fake.db
      .prepare("INSERT INTO batches (app, install_id, batch_id, app_version, received_at, bytes, body) VALUES ('presenter', ?, ?, '1', ?, ?, x'00')")
      .run(INSTALL, uuid(50), Date.UTC(2027, 0, 1), LIMITS.perInstallDailyBytes - NDJSON.length);
    expect((await send()).status).toBe(201); // exactly reaches the cap
    expect((await send({ batch: uuid(2) })).status).toBe(429);
    expect((await send({ install: uuid(5), batch: uuid(2) })).status).toBe(201);
    vi.setSystemTime(Date.UTC(2027, 0, 2));
    expect((await send({ batch: uuid(2) })).status).toBe(201);
  });

  it.each([
    ["batch", LIMITS.dailyBatches - 1, 0],
    ["byte", 0, LIMITS.dailyBytes - NDJSON.length],
  ])("caps the global daily %s total", async (_name, n, bytes) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2027, 0, 1) });
    vi.setSystemTime(Date.UTC(2027, 0, 1, 12, 34)); // any time of day, not only midnight
    fake.db.prepare("INSERT INTO usage VALUES (?, ?, ?)").run(Math.floor(Date.now() / 86_400_000), n, bytes);
    expect((await send()).status).toBe(201); // exactly reaches the cap
    expect((await send({ install: uuid(7), batch: uuid(2) })).status).toBe(429);
    vi.setSystemTime(Date.UTC(2027, 0, 2));
    expect((await send({ batch: uuid(2) })).status).toBe(201);
  });
});

describe("read, delete and retention", () => {
  it("lists in pages, returns the exact bytes and deletes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i <= LIMITS.page; i++) {
      await send({ install: uuid(i), batch: uuid(i) });
    }
    type Page = { batches: { id: number; installId: string }[]; cursor: number; more: boolean };
    const first = (await (await call("/v1/batches?app=presenter")).json()) as Page;
    expect([first.batches.length, first.more, first.cursor]).toEqual([LIMITS.page, true, LIMITS.page]);
    const rest = (await (await call(`/v1/batches?since=${first.cursor}`)).json()) as Page;
    expect([rest.batches.length, rest.more, rest.batches[0]!.installId]).toEqual([1, false, uuid(LIMITS.page)]);
    expect(((await (await call("/v1/batches?app=other")).json()) as Page).batches).toEqual([]);
    for (const q of ["since=-1", "since=x", "app=%27"]) expect((await call(`/v1/batches?${q}`)).status).toBe(400);

    const got = await call("/v1/batches/1");
    expect(Buffer.from(await got.arrayBuffer())).toEqual(NDJSON);
    expect((await call("/v1/batches/1", READ, "DELETE")).status).toBe(204);
    expect((await call("/v1/batches/1", READ, "DELETE")).status).toBe(404);
    for (const path of ["/v1/batches/1", "/v1/batches/x"]) expect((await call(path)).status).toBe(404);
    expect((await call("/v1/batches", READ, "DELETE")).status).toBe(404);
    expect((await call("/v1/batches/2", READ, "PUT")).status).toBe(404);
    expect((await call("/")).status).toBe(404);
  });

  it("the cron deletes only batches older than the retention window", async () => {
    const day = 86_400_000;
    const start = Date.UTC(2027, 0, 1);
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    await send({ batch: uuid(1) });
    vi.setSystemTime(start + 2 * day);
    await send({ batch: uuid(2) });
    vi.setSystemTime(start + (LIMITS.retentionDays + 1) * day);
    await worker.scheduled({} as ScheduledController, env);
    expect(fake.db.prepare("SELECT batch_id FROM batches").all()).toEqual([{ batch_id: uuid(2) }]);
    expect(fake.db.prepare("SELECT COUNT(*) AS n FROM usage").get()).toEqual({ n: 1 });
  });

  it("a database failure is a bare 500 that logs only the error class", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    env.DB = { prepare: () => { throw new TypeError("secret detail"); } } as unknown as D1Database;
    const res = await send();
    expect([res.status, await res.text()]).toEqual([500, ""]);
    expect(log.mock.calls).toEqual([["ingest_error", "TypeError"]]);
  });
});
