import { afterEach, describe, expect, test } from "vitest";
import { makeWorld, JOURNAL_K1, JOURNAL_K2, T0, type World } from "../src/world";
import { hashPassword } from "../../auth/src/crypto";
import { changePassword } from "../../auth/src/accounts";
import { mintSessionIds } from "../../auth/src/session";
import { decryptAll, journalOnlyRestore, parseMeta } from "../../auth/scripts/journal-restore";
import { run as mergeRun } from "../../auth/scripts/restore-merge";
import { CHEAP } from "../src/world";

/**
 * H6 / H7: Auth restores with the security journal, through the REAL Auth + Meowsenger handlers on local disposable DBs.
 * H6 = the source is readable (restore-merge + journal cross-check). H7 = the source is lost (journal-only).
 */
const ALICE = "acct_alice0000001";
const BOB = "acct_bob000000002";
const CAROL = "acct_carol0000003";
const GATE = "rg_202612101200";
let w: World;
afterEach(async () => { await w?.close(); });

const gateRow = () => JSON.parse(String(w.rows("SELECT v FROM lifecycle_state WHERE k = ?", "restore_gate:" + GATE)[0]!.v)) as { phase: string; failures: number; sessions_deleted: number; repurged_subs: number };
// Auth restore: Meowsenger D1 is NOT restored, so the arming row has no drained_at: every Meowsenger session is invalidated.
const arm = (restoredTo: number) => w.sql.prepare("INSERT INTO lifecycle_state (k, v) VALUES (?, ?)").run("restore_gate:" + GATE,
  JSON.stringify({ phase: "S", cursor: "", restored_to: restoredTo, checked: 0, sessions_deleted: 0, push_deleted: 0, repurged_subs: 0, denied_subs: 0, failures: 0 }));
const session = async (cookie: string) => (await w.mwCall("/api/session", { cookie })).status;
const exportRows = () => w.journal!.q("SELECT id, seq, at, kind, kid, iv, ct FROM journal ORDER BY seq");
const exportMeta = () => parseMeta(JSON.stringify(w.journal!.q("SELECT k, v FROM journal_meta")));
const runGate = async () => { for (let i = 0; i < 8 && !(w.rows("SELECT v FROM lifecycle_state WHERE k = ?", "restore_gate:" + GATE).length && gateRow().phase === "done"); i++) await w.crons.mw(); };

async function world() {
  w = await makeWorld({ journal: true, mwFlags: { LIFECYCLE_RECEIVER: "1" }, recipient: "pending" });
  for (const [id, n] of [[ALICE, "alice"], [BOB, "bob"], [CAROL, "carol"]] as const) await w.account(id, n, n + "-password-1");
  const aliceAuth = await w.authSession(ALICE);
  const carolAuth = await w.authSession(CAROL);
  const cookies = {
    alice: (await w.signIn(aliceAuth.raw)).cookie!,
    bob: (await w.signIn((await w.authSession(BOB)).raw)).cookie!,
    carol: (await w.signIn(carolAuth.raw)).cookie!,
  };
  return { aliceAuth, carolAuth, cookies };
}

describe("H6 Auth restore, source readable: merge + journal cross-check, then the Meowsenger gate", () => {
  test("revoked sessions dead, deleted account re-purged, bystanders re-sign-in; a source that misses a journaled deletion refuses", async () => {
    const { aliceAuth, cookies } = await world();
    const R = w.w.now / 1000;
    const fork = await w.snapshotAuth("fork.db"); // the Turso restore at R
    w.advance(3_600_000);
    expect((await w.authCall("/api/account/sessions/revoke-all", { sess: aliceAuth.raw, body: { csrf: aliceAuth.csrf }, ctx: true })).status).toBe(200);
    expect((await w.deleteAccount(BOB, "bob")).status).toBe(200); // fast flush rides waitUntil
    await w.journalCron(); // backstop + checkpoint
    expect(w.journal!.q("SELECT kind FROM journal ORDER BY seq").map((r) => r.kind)).toEqual(["acct_revoked", "acct_deleted"]);
    expect(Number(w.journal!.q("SELECT v FROM journal_meta WHERE k = 'complete_seq'")[0]!.v)).toBe(2);
    expect(await w.nA("journal_pending")).toBe(0);

    const records = await decryptAll(exportRows(), JOURNAL_K1);
    // wrong source first: an older copy lacks the journaled tombstone -> STOP, nothing written
    const stale = await w.snapshotAuth("stale.db");
    await stale.execute("DELETE FROM account_tombstones");
    await expect(mergeRun({ source: stale, fork, sourceLabel: "stale", forkLabel: "fork", since: R, journal: records })).rejects.toThrow(/journal_unmatched/);
    expect((await fork.execute("SELECT 1 FROM accounts WHERE id = '" + BOB + "'")).rows).toHaveLength(1);

    const dry = await mergeRun({ source: w.raw, fork, sourceLabel: "src", forkLabel: "fork", since: R, journal: records });
    expect(dry.exitCode).toBe(0);
    const applied = await mergeRun({ source: w.raw, fork, sourceLabel: "src", forkLabel: "fork", since: R, journal: records, apply: true, countsFile: { source: "src", fork: "fork", since: R, counts: dry.counts } });
    expect(applied.applied).toBe(true);
    // Alice signs in again at Auth AFTER the cut-over (a legitimate new session); Carol keeps her Auth session.
    w.cutOver(fork);
    w.advance(120_000);
    w.mwEnv.LIFECYCLE_RESTORE_GATE = GATE;
    expect(await session(cookies.carol)).toBe(503);
    arm(R * 1000);
    await runGate();
    expect(gateRow()).toMatchObject({ phase: "done", failures: 0 });
    // no D1 restore and no drained_at: ALL Meowsenger sessions ended
    for (const c of Object.values(cookies)) expect(await w.authed(c)).toBe(false);
    // Alice's pre-revocation Auth session is dead in the fork; a fresh one works. Bob is gone and erased. Carol's Auth session lives.
    expect((await w.signIn(aliceAuth.raw)).cookie).toBeNull();
    const fresh = await w.authSession(ALICE);
    expect(await w.authed((await w.signIn(fresh.raw)).cookie!)).toBe(true);
    expect(await w.authed((await w.signIn((await w.authSession(CAROL)).raw)).cookie!)).toBe(true);
    expect(w.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: BOB }]);
    // the fork's own journal continues the proven sequence
    await w.journalCron();
    expect(Number(w.journal!.q("SELECT MAX(seq) AS m FROM journal")[0]!.m)).toBeGreaterThan(2); // the fork's records took seqs ABOVE the journal's top
    expect(Number(w.journal!.q("SELECT v FROM journal_meta WHERE k = 'complete_seq'")[0]!.v)).toBeGreaterThan(2);
  });
});

describe("H7 Auth restore, source LOST: journal only", () => {
  test("global invalidation, replay from the journal, gate stalls until the client secret is re-provisioned, then everyone re-signs-in", async () => {
    const { carolAuth, cookies } = await world();
    const R = w.w.now / 1000;
    const fork = await w.snapshotAuth("fork.db");
    w.advance(3_600_000);
    expect((await w.deleteAccount(BOB, "bob")).status).toBe(200);
    // key rotation between records: Worker moves to k2 mid-window
    w.authEnv.JOURNAL_KEY = JOURNAL_K2;
    const ns = await mintSessionIds();
    expect((await changePassword(w.raw, { accountId: CAROL, currentPassword: "carol-password-1", newPassword: "carol-password-2", pbkdf2: CHEAP, sessionIdHash: carolAuth.hash, newSession: { idHash: ns.idHash, csrf: ns.csrf, now: w.nowS() } })).ok).toBe(true);
    await w.journalCron();
    expect(new Set(exportRows().map((r) => r.kid))).toEqual(new Set(["k1", "k2"]));
    const lostAt = w.nowS();

    // ---- the source Auth DB is lost from here on: only `fork`, the journal and its meta remain ----
    const keys = `${JOURNAL_K1},${JOURNAL_K2}`;
    const records = await decryptAll(exportRows(), keys);
    const meta = exportMeta();
    // an incomplete journal refuses (a record missing / checkpoint lagging) and writes nothing
    const refused = await journalOnlyRestore({ fork, records: records.filter((x) => x.seq !== 2), meta, since: R, lostAt, apply: true });
    expect(refused).toMatchObject({ applied: false, exitCode: 1 });
    expect((await fork.execute("SELECT 1 FROM sessions WHERE revoked_at IS NOT NULL")).rows).toHaveLength(0);
    expect((await journalOnlyRestore({ fork, records, meta, since: R, lostAt: lostAt + 3600, apply: true })).exitCode).toBe(1); // 1 h lag > 15 min

    w.advance(600_000);
    const r = await journalOnlyRestore({ fork, records, meta, since: R, lostAt, apply: true });
    expect(r).toMatchObject({ applied: true, incident: false });
    expect(r.counts).toMatchObject({ acct_deleted_replayed: 1, password_disabled: 1, accounts_locked_out: 1 });
    expect(r.reconcile.accounts_locked_out).toEqual([CAROL]);
    // REPLAY IS IDEMPOTENT: applying the same journal again changes no restored security state
    const digest = async () => JSON.stringify(await Promise.all(["accounts", "account_tombstones", "account_revocations", "password_credentials", "telegram_links", "consents", "oauth_clients", "oauth_client_secrets", "sessions", "rp_session_revocations", "access_tokens", "refresh_tokens"].map(async (t) => (await fork.execute(`SELECT * FROM ${t} ORDER BY 1, 2`)).rows)));
    const once = await digest();
    expect(await journalOnlyRestore({ fork, records, meta, since: R, lostAt, apply: true })).toMatchObject({ applied: true });
    expect(await digest()).toBe(once);
    w.cutOver(fork);
    // every Auth session is dead: the old Auth sessions cannot mint codes any more
    expect((await w.signIn(carolAuth.raw)).cookie).toBeNull();

    // Meowsenger gate: the client secret was deleted (uncertain), so the gate stalls closed (auth_rejected), never open.
    w.mwEnv.LIFECYCLE_RESTORE_GATE = GATE;
    arm(R * 1000);
    await w.crons.mw();
    expect(gateRow()).toMatchObject({ phase: "S" });
    expect(gateRow().failures).toBeGreaterThan(0);
    expect(await session(cookies.alice)).toBe(503);
    // OWNER re-provisions: a new secret in the fork's dashboard + wrangler secret put on Meowsenger
    const fresh = "mws_reprovisioned_secret";
    await fork.execute({ sql: "INSERT INTO oauth_client_secrets (client_id, secret_phc) VALUES (?, ?)", args: ["mw_meowsenger", await hashPassword(fresh, CHEAP)] });
    w.w.secret = fresh;
    w.mwEnv.OIDC_CLIENT_SECRET = fresh;
    await runGate();
    expect(gateRow()).toMatchObject({ phase: "done" });
    for (const c of Object.values(cookies)) expect(await w.authed(c)).toBe(false);
    // Alice (untouched account) signs in again; Bob stays gone and erased; registrations survived the secret purge
    expect(await w.authed((await w.signIn((await w.authSession(ALICE)).raw)).cookie!)).toBe(true);
    expect(w.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: BOB }]);
    expect((await fork.execute("SELECT redirect_uri FROM oauth_client_redirect_uris WHERE client_id = 'mw_meowsenger'")).rows).toHaveLength(1);
    void T0;
  });
});

describe("duplicate delivery", () => {
  test("a crash between the D1 copy and the Turso delete leaves ONE D1 row after the retry, and the checkpoint still proves it", async () => {
    const { aliceAuth } = await world();
    let boom = true;
    w.cutOver({
      execute: (s) => {
        if (boom && String(typeof s === "string" ? s : s.sql).startsWith("DELETE FROM journal_pending")) { boom = false; throw new Error("lost connection"); }
        return w.raw.execute(s);
      },
      batch: (s, m) => w.raw.batch(s, m),
    });
    expect((await w.authCall("/api/account/sessions/revoke-all", { sess: aliceAuth.raw, body: { csrf: aliceAuth.csrf }, ctx: true })).status).toBe(200);
    await w.flush();
    expect(w.journal!.q("SELECT id FROM journal")).toHaveLength(1);
    expect(await w.nA("journal_pending")).toBe(1);
    await w.journalCron(); // retry: INSERT OR IGNORE, then the delete lands
    expect(w.journal!.q("SELECT id FROM journal")).toHaveLength(1);
    expect(await w.nA("journal_pending")).toBe(0);
    expect(Number(w.journal!.q("SELECT v FROM journal_meta WHERE k = 'complete_seq'")[0]!.v)).toBe(1);
  });
});

describe("outage: revocations never wait for the journal", () => {
  test("D1 down: sign-out-everywhere and deletion succeed, rows pend, no checkpoint; recovery drains and proves", async () => {
    const { aliceAuth } = await world();
    w.journal!.ctl.down = true;
    expect((await w.authCall("/api/account/sessions/revoke-all", { sess: aliceAuth.raw, body: { csrf: aliceAuth.csrf }, ctx: true })).status).toBe(200);
    expect((await w.deleteAccount(BOB, "bob")).status).toBe(200);
    await w.flush();
    expect(await w.nA("journal_pending")).toBe(2);
    expect(w.journal!.q("SELECT * FROM journal_meta")).toHaveLength(0);
    w.journal!.ctl.down = false;
    await w.journalCron();
    expect(await w.nA("journal_pending")).toBe(0);
    expect(Number(w.journal!.q("SELECT v FROM journal_meta WHERE k = 'complete_seq'")[0]!.v)).toBe(2);
  });
});
