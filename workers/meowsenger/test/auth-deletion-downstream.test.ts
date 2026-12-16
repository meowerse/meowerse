import { beforeAll, describe, expect, test } from "vitest";
import { makeWorld, SUB, BOB, T0 } from "./lifecycleWorld";
import { makeIssuer, eventReq } from "./lifecycleHarness";

// Acceptance evidence for account deletion downstream: a signed account-purged event erases
// Meowsenger's D1 rows and asks each surviving chat's DO to erase the sender. The historical
// "nothing calls back to auth" test described the pre-lifecycle gap; this replaces it with the
// current behaviour. Cross-service real-handler proof is in workers/lifecycle-int/test/events.test.ts.
let issuer: Awaited<ReturnType<typeof makeIssuer>>;
beforeAll(async () => { issuer = await makeIssuer(); });

describe("account deletion downstream erasure", () => {
  test("baseline local data: seeded profile, session and cookie remain readable with no purge event", async () => {
    const x = makeWorld(issuer);
    x.seedUser(SUB);
    const cookie = await x.login(SUB, "ck_before");
    expect(x.rows("SELECT id FROM users WHERE id = ?", SUB)).toEqual([{ id: SUB }]);
    expect(x.rows("SELECT 1 FROM sessions WHERE user_id = ?", SUB)).toHaveLength(1);
    expect(await (await x.api("/api/session", cookie)).json()).toMatchObject({ authenticated: true });
  });

  test("a signed account-purged event erases profile, sessions and memberships, wipes an empty room, and keeps a shared room with the sender erased", async () => {
    const x = makeWorld(issuer);
    x.seedUser(SUB);
    x.seedUser(BOB);
    x.seedSession("sess_before", SUB, T0);
    x.seedChat("c_solo", "group", [[SUB, "owner", 1]], SUB);
    x.seedChat("c_shared", "group", [[SUB, "owner", 1], [BOB, "member", 2]], SUB);
    const req = await x.send(eventReq(await x.token("purge", SUB)));
    expect(req.status).toBe(202);
    expect(x.rows("SELECT sub FROM erased_subjects")).toEqual([{ sub: SUB }]);
    expect(x.rows("SELECT 1 FROM users WHERE id = ?", SUB)).toEqual([]);
    expect(x.rows("SELECT 1 FROM sessions WHERE user_id = ?", SUB)).toEqual([]);
    expect(x.rows("SELECT 1 FROM chat_members WHERE user_id = ?", SUB)).toEqual([]);
    expect(x.rows("SELECT id FROM chats ORDER BY id")).toEqual([{ id: "c_shared" }]);
    expect(x.w.doCalls).toContain(`conv.eraseUser:c_solo:{"wipe":true}`);
    expect(x.w.doCalls).toContain(`conv.eraseUser:c_shared:{"wipe":false}`);
    expect(x.rows("SELECT 1 FROM users WHERE id = ?", BOB)).toHaveLength(1);
    expect(await (await x.api("/api/session", "__Host-mw_session=sess_before")).json()).toEqual({ authenticated: false });
  });
});
