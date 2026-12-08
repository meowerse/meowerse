/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, beforeAll } from "vitest";
import schemaSql from "../schema.sql?raw";
import { handle } from "./index";
import { sha256hex } from "./session";
import { runJobs } from "./lifecycle";
import { d1Client } from "./db";
import type { Conversation } from "./conversation";
import type { UserInbox } from "./inbox";
import type { Deps } from "./deps";
import type { Env } from "./types";
import { makeIssuer, logoutReq, eventReq, ISS, CID } from "../test/lifecycleHarness";

const bindings = env as unknown as { CONVERSATION: DurableObjectNamespace<Conversation>; USER_INBOX: DurableObjectNamespace<UserInbox>; DB: D1Database };
const { DB } = bindings;
const A = "acct_alice0000001", B = "acct_bob000000002", C = "acct_carol0000003";
const conv = (chat: string) => bindings.CONVERSATION.get(bindings.CONVERSATION.idFromName(chat));
const inboxOf = (u: string) => bindings.USER_INBOX.get(bindings.USER_INBOX.idFromName("inbox:" + u));

let issuer: Awaited<ReturnType<typeof makeIssuer>>;
beforeAll(async () => {
  issuer = await makeIssuer();
  const stmts = schemaSql.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
  await DB.batch(stmts.map((s) => DB.prepare(s)));
});

const lifeEnv = (over: Record<string, string> = {}): Env => ({ ...(env as object), OIDC_ISSUER: ISS, OIDC_CLIENT_ID: CID, OIDC_CLIENT_SECRET: "s", LIFECYCLE_RECEIVER: "1", ...over }) as unknown as Env;
const deps = (): Deps => ({
  getDb: () => d1Client(DB),
  fetchFn: (async (u: string) => (u === `${ISS}/jwks` ? new Response(JSON.stringify(issuer.jwks)) : new Response("{}", { status: 404 }))) as unknown as typeof fetch,
  now: () => Date.now(),
  newId: () => crypto.randomUUID(),
  auth: () => ({}) as never,
});
const nowS = () => Math.floor(Date.now() / 1000);

const seedSession = (id: string, user: string, createdAt = Date.now() - 10_000) =>
  DB.prepare("INSERT OR REPLACE INTO sessions (id, user_id, access_token, access_exp, created_at, expires_at) VALUES (?, ?, '', 0, ?, ?)").bind(id, user, createdAt, Date.now() + 86_400_000).run();
const seedMember = (chat: string, user: string, role = "member", type = "group") =>
  DB.batch([
    DB.prepare("INSERT OR IGNORE INTO chats (id, type, name, created_by, created_at, last_activity) VALUES (?, ?, 'n', ?, 1, 1)").bind(chat, type, user),
    DB.prepare("INSERT OR IGNORE INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, ?, 1)").bind(chat, user, role),
    DB.prepare("INSERT OR IGNORE INTO users (id, username, updated_at) VALUES (?, ?, 1)").bind(user, "n_" + user),
  ]);

async function socket(chat: string, user: string, sid: string): Promise<{ ws: WebSocket; frames: string[]; closed: Promise<number> }> {
  await seedMember(chat, user);
  const res = await conv(chat).fetch(`https://do/ws?user=${user}&chat=${chat}`, { headers: { Upgrade: "websocket", "X-MW-Sid": sid } });
  const ws = res.webSocket!;
  const frames: string[] = [];
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
  ws.addEventListener("message", (e: MessageEvent) => frames.push(String(e.data)));
  ws.accept();
  return { ws, frames, closed };
}
async function inboxSocket(user: string, sid: string): Promise<{ frames: string[]; closed: Promise<number> }> {
  const res = await inboxOf(user).fetch(`https://do/ws?user=${user}`, { headers: { Upgrade: "websocket", "X-MW-Sid": sid } });
  const ws = res.webSocket!;
  const frames: string[] = [];
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
  ws.addEventListener("message", (e: MessageEvent) => frames.push(String(e.data)));
  ws.accept();
  return { frames, closed };
}
const settle = () => new Promise((r) => setTimeout(r, 50));
const stillOpen = async (p: Promise<number>) => (await Promise.race([p, settle().then(() => "open" as const)])) === "open";
const sqlOf = <T>(chat: string, fn: (sql: SqlStorage) => T) => runInDurableObject(conv(chat), async (_i: Conversation, ctx: DurableObjectState) => fn(ctx.storage.sql));
const putMessages = (chat: string, rows: Array<[string, string, string]>) => sqlOf(chat, (sql) => { for (const [id, sender, body] of rows) sql.exec("INSERT INTO messages (id, sender_id, body, created_at) VALUES (?, ?, ?, ?)", id, sender, body, 1000 + Number(id.replace(/\D/g, "") || 0)); });
const senders = (chat: string) => sqlOf(chat, (sql) => sql.exec("SELECT id, sender_id, body FROM messages ORDER BY created_at").toArray() as Array<{ id: string; sender_id: string; body: string }>);

describe("Conversation DO: revalidateUser", () => {
  it("closes a PASSIVE socket whose login is gone (revoked/session) and keeps a newer session's socket; without the RPC it keeps receiving", async () => {
    await seedSession("sid_old", A); await seedSession("sid_new", A, Date.now() + 120_000); await seedSession("sid_bob", B);
    const old = await socket("c_reval", A, "sid_old"), fresh = await socket("c_reval", A, "sid_new"), bob = await socket("c_reval", B, "sid_bob");
    await DB.prepare("DELETE FROM sessions WHERE id = 'sid_old'").run(); // logout lands in D1
    // The hole the RPC closes: a passive socket gets broadcasts after its session row is gone.
    await runInDurableObject(conv("c_reval"), async (i: Conversation) => (i as unknown as { broadcast(o: unknown): void }).broadcast({ type: "probe" }));
    await settle();
    expect(old.frames.some((f) => f.includes("probe"))).toBe(true);
    expect(await conv("c_reval").revalidateUser(A)).toBe(1);
    expect(await old.closed).toBe(4001);
    expect(old.frames.some((f) => f.includes('"reason":"session"') && f.includes("revoked"))).toBe(true);
    expect(await stillOpen(fresh.closed)).toBe(true);
    expect(await stillOpen(bob.closed)).toBe(true);
  });
  it("a restarted DO (all in-memory state gone) revokes exactly the same: the sid lives on the socket, the truth in D1", async () => {
    await seedSession("sid_r1", A);
    const s = await socket("c_restart", A, "sid_r1");
    await runInDurableObject(conv("c_restart"), async (i: Conversation) => {
      const m = i as unknown as { memberVerdict: Map<unknown, unknown>; memberInflight: Map<unknown, unknown>; inboxMembers: { clear(): void } };
      m.memberVerdict.clear(); m.memberInflight.clear(); m.inboxMembers.clear(); // what a cold start looks like
    });
    await DB.prepare("DELETE FROM sessions WHERE id = 'sid_r1'").run();
    await conv("c_restart").revalidateUser(A);
    expect(await s.closed).toBe(4001);
  });
  it("a D1 failure throws (the job retries) instead of closing on 'unknown' or silently keeping the socket", async () => {
    await seedSession("sid_f1", A);
    await socket("c_fail", A, "sid_f1");
    await runInDurableObject(conv("c_fail"), async (i: Conversation) => { (i as unknown as { env: unknown }).env = { DB: { prepare: () => { throw new Error("d1 down"); } } }; });
    const outcome = await runInDurableObject(conv("c_fail"), async (i: Conversation) => i.revalidateUser(A).then(() => "closed-or-kept", () => "threw"));
    expect(outcome).toBe("threw");
    await DB.prepare("DELETE FROM chat_members WHERE chat_id = 'c_fail'").run(); // a failing room blocks the job's later chats by design (retried every cron): keep it out of the journeys below
  });
});

describe("Conversation DO: eraseUser", () => {
  it("tombstones sender ids (different per chat), keeps bodies byte for byte, drops reactions and dedupe, sends one refetch", async () => {
    for (const c of ["c_e1", "c_e2"]) {
      await putMessages(c, [["m1", A, "hello  <b>unicode ✓</b>\n"], ["m2", B, "reply from bob"], ["m3", A, ""]]);
      await sqlOf(c, (sql) => {
        sql.exec("INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ('m2', ?, 'x', 1), ('m2', ?, 'y', 1)", A, B);
        sql.exec("INSERT INTO send_dedupe (sender_id, temp_id, message_id, created_at) VALUES (?, 't1', 'm1', 1)", A);
      });
    }
    const watcher = await socket("c_e1", B, "sid_bob2");
    const r1 = await conv("c_e1").eraseUser(A, { wipe: false }); const r2 = await conv("c_e2").eraseUser([A], { wipe: false });
    expect(r1.messages).toBeGreaterThan(0); expect(r2.messages).toBeGreaterThan(0);
    const m1 = await senders("c_e1"), m2 = await senders("c_e2");
    expect(m1.map((m) => m.body)).toEqual(["hello  <b>unicode ✓</b>\n", "reply from bob", ""]);
    expect(m1[1]!.sender_id).toBe(B);
    expect(m1[0]!.sender_id).toMatch(/^del_[A-Za-z0-9_-]{12}$/);
    expect(m1[0]!.sender_id).toBe(m1[2]!.sender_id);                 // one pseudonym per (purge, chat)
    expect(m1[0]!.sender_id).not.toBe(m2[0]!.sender_id);             // different chats, different pseudonyms
    expect(await sqlOf("c_e1", (sql) => sql.exec("SELECT user_id FROM reactions").toArray())).toEqual([{ user_id: B }]);
    expect(await sqlOf("c_e1", (sql) => sql.exec("SELECT COUNT(*) AS n FROM send_dedupe").one().n)).toBe(0);
    await settle();
    expect(watcher.frames.filter((f) => f.includes("refetch"))).toHaveLength(1);
    // Idempotent: nothing left to change, no second refetch, ids unchanged.
    const again = await conv("c_e1").eraseUser(A, { wipe: false });
    expect(again).toEqual({ messages: 0, reactions: 0, dedupe: 0 });
    await settle();
    expect(watcher.frames.filter((f) => f.includes("refetch"))).toHaveLength(1);
    expect((await senders("c_e1"))[0]!.sender_id).toBe(m1[0]!.sender_id);
  });
  it("dryRun only counts; wipe deletes all storage; the user's open sockets get revoked/session", async () => {
    await putMessages("c_dry", [["m1", A, "x"], ["m2", A, "y"]]);
    expect(await conv("c_dry").eraseUser(A, { wipe: false, dryRun: true })).toMatchObject({ messages: 2 });
    expect((await senders("c_dry")).map((m) => m.sender_id)).toEqual([A, A]);
    await seedSession("sid_w", A);
    const s = await socket("c_wipe", A, "sid_w");
    await putMessages("c_wipe", [["m1", A, "bye"]]);
    await conv("c_wipe").eraseUser(A, { wipe: true });
    expect(await s.closed).toBe(4001);
    expect(s.frames.some((f) => f.includes("revoked") && f.includes("session"))).toBe(true);
    expect(await sqlOf("c_wipe", (sql) => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages'").toArray())).toEqual([]);
  });
});

describe("UserInbox DO", () => {
  it("closeSessions closes only sockets whose session is gone; purgeUser closes all and wipes", async () => {
    await seedSession("i_live", A); await seedSession("i_dead", A);
    const live = await inboxSocket(A, "i_live"), dead = await inboxSocket(A, "i_dead");
    await DB.prepare("DELETE FROM sessions WHERE id = 'i_dead'").run();
    expect(await inboxOf(A).closeSessions(A)).toBe(1);
    expect(await dead.closed).toBe(4001);
    expect(dead.frames.some((f) => f.includes("revoked"))).toBe(true);
    expect(await stillOpen(live.closed)).toBe(true);
    expect(await inboxOf(A).purgeUser(A)).toBeGreaterThanOrEqual(1);
    expect(await live.closed).toBe(4001);
  });
});

describe("journeys end to end (real D1 + real DOs, signed tokens through the router)", () => {
  async function room(prefix: string) {
    const chat = prefix + "_g";
    await seedSession(prefix + "_a1", A); await seedSession(prefix + "_a2", A); await seedSession(prefix + "_b1", B);
    await seedMember(chat, A, "owner"); await seedMember(chat, B, "member");
    await putMessages(chat, [["m1", A, "alice says hi"], ["m2", B, "bob answers"]]);
    return { chat, a1: await socket(chat, A, prefix + "_a1"), a2: await socket(chat, A, prefix + "_a2"), b1: await socket(chat, B, prefix + "_b1"), ib: await inboxSocket(A, prefix + "_a1") };
  }
  it("sign out everywhere: every socket of the user closes (conversation + inbox), other users are untouched, redelivery is harmless", async () => {
    const x = await room("j1");
    const e = lifeEnv(), d = deps();
    const tok = await issuer.logout(A, nowS(), { toe: nowS() });
    expect((await handle(logoutReq(tok), e, d)).status).toBe(200);
    expect(await x.a1.closed).toBe(4001); expect(await x.a2.closed).toBe(4001); expect(await x.ib.closed).toBe(4001);
    expect(await stillOpen(x.b1.closed)).toBe(true);
    expect((await DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND id LIKE 'j1_%'").bind(A).first<{ n: number }>())!.n).toBe(0);
    expect((await handle(logoutReq(tok), e, d)).status).toBe(200); // duplicate jti
    expect((await DB.prepare("SELECT COUNT(*) AS n FROM lifecycle_jobs WHERE sub = ? AND kind = 'revoke'").bind(A).first<{ n: number }>())!.n).toBe(1);
  });
  it("a login created after toe+60s survives the same event (and its socket stays open)", async () => {
    await seedSession("j2_old", A); await seedSession("j2_new", A, Date.now() + 120_000);
    const old = await socket("j2_g", A, "j2_old"), fresh = await socket("j2_g", A, "j2_new");
    expect((await handle(logoutReq(await issuer.logout(A, nowS())), lifeEnv(), deps())).status).toBe(200);
    expect(await old.closed).toBe(4001);
    expect(await stillOpen(fresh.closed)).toBe(true);
  });
  it("logout of ONE device (Meowsenger's own /auth/logout): that device's passive sockets close, the other device stays", async () => {
    const D = "acct_dave0000004";
    const rawOne = "raw_cookie_one", rawTwo = "raw_cookie_two";
    const one = await sha256hex(rawOne), two = await sha256hex(rawTwo);
    await seedSession(one, D); await seedSession(two, D);
    const c1 = await socket("j4_g", D, one), c2 = await socket("j4_g", D, two), i1 = await inboxSocket(D, one), i2 = await inboxSocket(D, two);
    const out = await handle(new Request("https://meowsenger.test/auth/logout", { method: "POST", headers: { Origin: "https://meowsenger.test", Cookie: `__Host-mw_session=${rawOne}` } }), lifeEnv(), deps());
    expect(out.status).toBe(200);
    expect(await c1.closed).toBe(4001); expect(await i1.closed).toBe(4001);
    expect(await stillOpen(c2.closed)).toBe(true); expect(await stillOpen(i2.closed)).toBe(true);
    // flag off: the same logout leaves the passive socket alone (the pre-lifecycle behaviour is unchanged)
    const three = await sha256hex("raw_cookie_three"); await seedSession(three, D);
    const c3 = await socket("j4_g", D, three);
    await handle(new Request("https://meowsenger.test/auth/logout", { method: "POST", headers: { Origin: "https://meowsenger.test", Cookie: "__Host-mw_session=raw_cookie_three" } }), lifeEnv({ LIFECYCLE_RECEIVER: "0" }), deps());
    expect(await stillOpen(c3.closed)).toBe(true);
  });
  it("reapply job: a DO restored from backup gets every erased sub re-tombstoned", async () => {
    const E = "acct_erin00000005";
    await DB.prepare("INSERT OR IGNORE INTO erased_subjects (sub, erased_at, source) VALUES (?, 1, 'event')").bind(E).run();
    await putMessages("c_restored", [["m1", E, "from the restored backup"], ["m2", B, "bob"]]);
    await DB.prepare("INSERT INTO lifecycle_jobs (id, kind, chat_id, phase, created_at, updated_at) VALUES ('job_'||lower(hex(randomblob(16))), 'reapply', 'c_restored', 'A', 1, 1)").run();
    await runJobs(lifeEnv(), deps(), 20);
    const rows = await senders("c_restored");
    expect(rows[0]!.sender_id).toMatch(/^del_/); expect(rows[0]!.body).toBe("from the restored backup"); expect(rows[1]!.sender_id).toBe(B);
    expect((await DB.prepare("SELECT done_at FROM lifecycle_jobs WHERE kind = 'reapply'").first<{ done_at: number | null }>())!.done_at).not.toBeNull();
  });
  it("delete account: sockets die, history shows a per-chat 'del_' sender, the solo room is wiped, login is refused, and a second job run is a no-op", async () => {
    const x = await room("j3");
    await seedMember("j3_solo", A, "owner"); await putMessages("j3_solo", [["m1", A, "private notes"]]);
    const e = lifeEnv(), d = deps();
    const res = await handle(eventReq(await issuer.purge(A, nowS())), e, d);
    expect(res.status).toBe(202);
    await runJobs(e, d, 20); await runJobs(e, d, 20);
    expect(await x.a1.closed).toBe(4001); expect(await x.a2.closed).toBe(4001); expect(await x.ib.closed).toBe(4001);
    expect(await stillOpen(x.b1.closed)).toBe(true);
    const hist = await senders(x.chat);
    expect(hist.map((m) => m.body)).toEqual(["alice says hi", "bob answers"]);
    expect(hist[0]!.sender_id).toMatch(/^del_/); expect(hist[1]!.sender_id).toBe(B);
    expect(JSON.stringify(hist)).not.toContain(A);
    expect(await sqlOf("j3_solo", (sql) => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages'").toArray())).toEqual([]);
    expect(await DB.prepare("SELECT id FROM chats WHERE id = 'j3_solo'").first()).toBeNull();
    expect(await DB.prepare("SELECT role FROM chat_members WHERE chat_id = ? AND user_id = ?").bind(x.chat, B).first()).toEqual({ role: "owner" });
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?").bind(A).first<{ n: number }>()).toEqual({ n: 0 });
    expect(await DB.prepare("SELECT sub FROM erased_subjects WHERE sub = ?").bind(A).first()).toEqual({ sub: A });
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM lifecycle_jobs WHERE done_at IS NULL").first<{ n: number }>()).toEqual({ n: 0 });
  });
});
