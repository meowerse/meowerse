import { describe, it, expect, vi, afterEach } from "vitest";
import {
  listChats,
  openDirect,
  loadHistory,
  loadHistoryAround,
  loadHistoryAfter,
  searchGlobal,
  resolveChat,
  wsUrl,
  slugify,
  createGroup,
  getMembers,
  addMember,
  removeMember,
  setMemberRole,
  leaveChat,
  updateChat,
  slugAvailable,
  searchUsers,
  createChannel,
  getBySlug,
  joinChat,
  createInvite,
  getInvite,
  refreshInvite,
  revokeInvite,
  getInviteByCode,
  acceptInvite,
  requestJoin,
  getRequests,
  approveRequest,
  rejectRequest,
  getPrivacy,
  setPrivacy,
  forwardMessages,
  searchChat,
  deleteAccount,
  applyReaction,
} from "./chat";
import type { Reaction } from "./chat";
import { hasSessionEnded, resetSessionEnded } from "./sessionEnded";
import { clearMaintenance, hasMaintenance } from "./maintenance";
import { probeSession } from "./socketHealth";

const BASE = "https://meowsenger.alxnko.eu.org";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(body: unknown) {
  const mock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("listChats", () => {
  it("returns the chats array (credentialed GET /api/chats)", async () => {
    const chats = [{ id: "c1", type: "direct", name: null, lastMessage: "hi", lastSenderId: "u2", lastActivity: 1, unreadCount: 0, peerId: "u2", peerUsername: "bob", peerDisplayName: "Bob", peerAvatarUrl: null }];
    const mock = stubFetch({ chats });
    expect(await listChats(BASE)).toEqual({ ok: true, status: 200, data: chats });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats`, expect.objectContaining({ credentials: "include" }));
  });
  it("defaults to [] when the body has no chats", async () => {
    stubFetch({});
    expect(await listChats(BASE)).toEqual({ ok: true, status: 200, data: [] });
  });
  it("returns [] on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await listChats(BASE)).toEqual({ ok: false, error: { kind: "network" } });
  });
});

describe("listChats quiet (boot prefetch)", () => {
  it("a quiet 401 returns the typed error WITHOUT raising sessionEnded (a signed-out visitor must redirect, not see the banner)", async () => {
    resetSessionEnded();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    expect(await listChats(BASE, { quiet: true })).toEqual({ ok: false, error: { kind: "unauthorized", status: 401 } });
    expect(hasSessionEnded()).toBe(false);
    expect(await listChats(BASE)).toEqual({ ok: false, error: { kind: "unauthorized", status: 401 } });
    expect(hasSessionEnded()).toBe(true);
    resetSessionEnded();
  });
});

describe("openDirect", () => {
  it("POSTs the username and returns the parsed result", async () => {
    const mock = stubFetch({ chatId: "c9", created: true });
    expect(await openDirect(BASE, "bob")).toEqual({ chatId: "c9", created: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "bob" }),
    });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await openDirect(BASE, "bob")).toEqual({ error: "network" });
  });
});

describe("loadHistory", () => {
  it("returns the messages array (no cursor)", async () => {
    const messages = [{ id: "m1", chatId: "c1", senderId: "u1", body: "hi", createdAt: 1000 }];
    const mock = stubFetch({ messages });
    expect(await loadHistory(BASE, "c1")).toEqual({ ok: true, status: 200, data: messages });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/c1/messages`, expect.objectContaining({ credentials: "include" }));
  });
  it("passes the ?before cursor through (encoded)", async () => {
    const mock = stubFetch({ messages: [] });
    await loadHistory(BASE, "c1", "m 9");
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/c1/messages?before=m%209`, expect.objectContaining({ credentials: "include" }));
  });
  it("flags `unknown: true` when the server says found:false (a purged cursor is not a page)", async () => {
    stubFetch({ messages: [], found: false });
    expect(await loadHistory(BASE, "c1", "gone")).toEqual({ ok: true, status: 200, data: [], unknown: true });
    stubFetch({ messages: [], found: true });
    expect(await loadHistory(BASE, "c1", "m1")).toEqual({ ok: true, status: 200, data: [] });
  });
  it("forwards an abort signal: an aborted read is a failure, never an empty page", async () => {
    const ac = new AbortController();
    ac.abort();
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new Error("aborted");
      return new Response(JSON.stringify({ messages: [{ id: "m1" }] }), { status: 200 });
    }));
    expect((await loadHistory(BASE, "c1", undefined, { signal: ac.signal })).ok).toBe(false);
  });
  it("carries the Slice-4 reply/edit/delete fields through unchanged", async () => {
    const messages = [
      { id: "m2", chatId: "c1", senderId: "u1", body: "yo", createdAt: 2000, replyToId: "m1", replyTo: { id: "m1", senderId: "u2", body: "hi" }, editedAt: 2500, isDeleted: false },
      { id: "m3", chatId: "c1", senderId: "u1", body: "", createdAt: 3000, replyToId: null, replyTo: null, editedAt: null, isDeleted: true },
    ];
    stubFetch({ messages });
    expect(await loadHistory(BASE, "c1")).toEqual({ ok: true, status: 200, data: messages });
  });
  it("carries the Slice-9 reactions array through unchanged", async () => {
    const messages = [
      { id: "m4", chatId: "c1", senderId: "u1", body: "yo", createdAt: 4000, reactions: [{ emoji: "👍", count: 2, mine: true }] },
    ];
    stubFetch({ messages });
    expect(await loadHistory(BASE, "c1")).toEqual({ ok: true, status: 200, data: messages });
  });
  it("defaults to [] when the body has no messages", async () => {
    stubFetch({});
    expect(await loadHistory(BASE, "c1")).toEqual({ ok: true, status: 200, data: [] });
  });
  it("returns a typed network error (not [])", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await loadHistory(BASE, "c1")).toEqual({ ok: false, error: { kind: "network" } });
  });
});

describe("loadHistoryAround", () => {
  it("GETs ?around=<id> (encoded) and returns the window shape", async () => {
    const mock = stubFetch({ messages: [{ id: "m5" }], hasOlder: true, hasNewer: false, found: true });
    expect(await loadHistoryAround(BASE, "c1", "m 5")).toEqual({ messages: [{ id: "m5" }], hasOlder: true, hasNewer: false, found: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/c1/messages?around=m%205`, { credentials: "include" });
  });
  it("defaults missing flags/messages safely (found:false)", async () => {
    stubFetch({});
    expect(await loadHistoryAround(BASE, "c1", "m5")).toEqual({ messages: [], hasOlder: false, hasNewer: false, found: false });
  });
});

describe("loadHistoryAfter", () => {
  it("GETs ?after=<id> (encoded) and returns the messages", async () => {
    const mock = stubFetch({ messages: [{ id: "m6" }] });
    expect(await loadHistoryAfter(BASE, "c1", "m 6")).toEqual({ ok: true, status: 200, data: [{ id: "m6" }] });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/c1/messages?after=m%206`, expect.objectContaining({ credentials: "include" }));
  });
  it("defaults to [] when the body has no messages", async () => {
    stubFetch({});
    expect(await loadHistoryAfter(BASE, "c1", "m6")).toEqual({ ok: true, status: 200, data: [] });
  });
  it("returns a typed network error (not [])", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await loadHistoryAfter(BASE, "c1", "m6")).toEqual({ ok: false, error: { kind: "network" } });
  });
});

describe("resolveChat", () => {
  it("returns the resolution on a 200 with an id (credentialed GET /resolve)", async () => {
    const body = { id: "c1", type: "group", name: "Room", slug: "room", visibility: "public", isMember: true, role: "member", memberCount: 3 };
    const mock = stubFetch(body);
    expect(await resolveChat(BASE, "room")).toEqual(body);
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/room/resolve`, { credentials: "include" });
  });
  it("returns {error} on a non-ok response (404)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 })));
    expect(await resolveChat(BASE, "ghost")).toEqual({ error: "not_found" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await resolveChat(BASE, "c1")).toEqual({ error: "network" });
  });
});

describe("wsUrl", () => {
  it("swaps https→wss and appends the chat query", () => {
    expect(wsUrl("https://x", "c")).toBe("wss://x/ws?chat=c");
  });
  it("swaps http→ws", () => {
    expect(wsUrl("http://localhost:4321", "c1")).toBe("ws://localhost:4321/ws?chat=c1");
  });
  it("encodes the chatId", () => {
    expect(wsUrl("https://x", "a b")).toBe("wss://x/ws?chat=a%20b");
  });
  it("falls back to location.origin when base is empty", () => {
    vi.stubGlobal("location", { origin: "https://same.example" } as Location);
    expect(wsUrl("", "c")).toBe("wss://same.example/ws?chat=c");
  });
  it("degrades to a relative-ish url when base is empty AND there is no location (SSR)", () => {
    vi.stubGlobal("location", undefined);
    // No origin to swap → the ws?chat= tail is produced without a host prefix.
    expect(wsUrl("", "c")).toBe("/ws?chat=c");
  });
});

// ---- Slice 5: groups + member management --------------------------------------

describe("slugify", () => {
  it("lowercases + collapses non-alphanumeric runs to a single dash", () => {
    expect(slugify("My Cool Group!!")).toBe("my-cool-group");
  });
  it("trims leading/trailing dashes and handles unicode/symbols", () => {
    expect(slugify("  --Hello__World--  ")).toBe("hello-world");
    expect(slugify("café ☕ time")).toBe("caf-time");
  });
  it("returns empty string when nothing survives", () => {
    expect(slugify("!!!")).toBe("");
  });
});

describe("createGroup", () => {
  it("POSTs a group payload and returns the chatId", async () => {
    const mock = stubFetch({ chatId: "g1", created: true });
    expect(await createGroup(BASE, { name: "team", members: ["bob"], visibility: "public", slug: "team" }))
      .toEqual({ chatId: "g1", created: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "group", name: "team", members: ["bob"], visibility: "public", slug: "team" }),
    });
  });
  it("surfaces a server error code (e.g. slug_taken)", async () => {
    stubFetch({ error: "slug_taken" });
    expect(await createGroup(BASE, { name: "t", members: [] })).toEqual({ error: "slug_taken" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await createGroup(BASE, { name: "t", members: [] })).toEqual({ error: "network" });
  });
});

describe("getMembers", () => {
  it("returns the members array", async () => {
    const members = [{ userId: "u1", username: "bob", displayName: "Bob", avatarUrl: null, role: "owner", joinedAt: 1 }];
    const mock = stubFetch({ members });
    expect(await getMembers(BASE, "g1")).toEqual({ ok: true, status: 200, data: members });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/members`, expect.objectContaining({ credentials: "include" }));
  });
  it("defaults to [] when the body has no members", async () => {
    stubFetch({});
    expect(await getMembers(BASE, "g1")).toEqual({ ok: true, status: 200, data: [] });
  });
  it("returns a typed network error (not [])", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await getMembers(BASE, "g1")).toEqual({ ok: false, error: { kind: "network" } });
  });
});

describe("addMember", () => {
  it("POSTs the trimmed username and returns the result", async () => {
    const mock = stubFetch({ ok: true, userId: "u2" });
    expect(await addMember(BASE, "g1", "  bob  ")).toEqual({ ok: true, userId: "u2" });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/members`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "bob" }),
    });
  });
  it("surfaces a 403 error code (forbidden)", async () => {
    stubFetch({ error: "forbidden" });
    expect(await addMember(BASE, "g1", "bob")).toEqual({ error: "forbidden" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await addMember(BASE, "g1", "bob")).toEqual({ error: "network" });
  });
});

describe("removeMember", () => {
  it("DELETEs the member and returns the result", async () => {
    const mock = stubFetch({ ok: true });
    expect(await removeMember(BASE, "g1", "u2")).toEqual({ ok: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/members/u2`, { method: "DELETE", credentials: "include" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await removeMember(BASE, "g1", "u2")).toEqual({ error: "network" });
  });
});

describe("setMemberRole", () => {
  it("POSTs the role and returns the result", async () => {
    const mock = stubFetch({ ok: true });
    expect(await setMemberRole(BASE, "g1", "u2", "admin")).toEqual({ ok: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/members/u2/role`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin" }),
    });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await setMemberRole(BASE, "g1", "u2", "member")).toEqual({ error: "network" });
  });
});

describe("leaveChat", () => {
  it("POSTs leave and returns the transfer/delete result", async () => {
    const mock = stubFetch({ ok: true, transferredTo: "u3", deleted: false });
    expect(await leaveChat(BASE, "g1")).toEqual({ ok: true, transferredTo: "u3", deleted: false });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/leave`, { method: "POST", credentials: "include" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await leaveChat(BASE, "g1")).toEqual({ error: "network" });
  });
});

describe("updateChat", () => {
  it("PATCHes the metadata patch and returns the result", async () => {
    const mock = stubFetch({ ok: true, slug: "team" });
    expect(await updateChat(BASE, "g1", { name: "Team", visibility: "public", slug: "team" }))
      .toEqual({ ok: true, slug: "team" });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Team", visibility: "public", slug: "team" }),
    });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await updateChat(BASE, "g1", { name: "x" })).toEqual({ error: "network" });
  });
});

describe("slugAvailable", () => {
  it("returns true only when the body says available:true", async () => {
    const mock = stubFetch({ available: true, slug: "team" });
    expect(await slugAvailable(BASE, "team")).toBe(true);
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/slug-available?slug=team`, { credentials: "include" });
  });
  it("returns false when available is false or absent", async () => {
    stubFetch({ available: false });
    expect(await slugAvailable(BASE, "taken")).toBe(false);
    stubFetch({});
    expect(await slugAvailable(BASE, "team")).toBe(false);
  });
  it("returns false on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await slugAvailable(BASE, "team")).toBe(false);
  });
});

describe("searchUsers", () => {
  it("delegates to openDirect (exact-username resolution, v1)", async () => {
    const mock = stubFetch({ chatId: "c9" });
    expect(await searchUsers(BASE, "bob")).toEqual({ chatId: "c9" });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "bob" }),
    });
  });
});

// ---- Slice 6: channels + public discovery + open-join -------------------------

describe("createChannel", () => {
  it("POSTs a channel payload (type:'channel') and returns the chatId", async () => {
    const mock = stubFetch({ chatId: "ch1", created: true });
    expect(await createChannel(BASE, { name: "announce", members: ["bob"], visibility: "public", slug: "announce" }))
      .toEqual({ chatId: "ch1", created: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "channel", name: "announce", members: ["bob"], visibility: "public", slug: "announce" }),
    });
  });
  it("omits members when not provided (optional initial roster)", async () => {
    const mock = stubFetch({ chatId: "ch2", created: true });
    expect(await createChannel(BASE, { name: "solo", visibility: "private" })).toEqual({ chatId: "ch2", created: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "channel", name: "solo", visibility: "private" }),
    });
  });
  it("surfaces a server error code (e.g. slug_taken)", async () => {
    stubFetch({ error: "slug_taken" });
    expect(await createChannel(BASE, { name: "t" })).toEqual({ error: "slug_taken" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await createChannel(BASE, { name: "t" })).toEqual({ error: "network" });
  });
});

describe("getBySlug", () => {
  it("returns the ChatPreview (encoded slug in the GET path)", async () => {
    const preview = { id: "ch1", type: "channel", name: "announce", memberCount: 12, visibility: "public", isMember: false };
    const mock = stubFetch(preview);
    expect(await getBySlug(BASE, "an nounce")).toEqual(preview);
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/by-slug/an%20nounce`, { credentials: "include" });
  });
  it("passes through a {error:'private'} lock response", async () => {
    stubFetch({ error: "private" });
    expect(await getBySlug(BASE, "secret")).toEqual({ error: "private" });
  });
  it("reports a network error as {error:'unreachable'} (never 'private')", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await getBySlug(BASE, "x")).toEqual({ error: "unreachable" });
  });
  it.each([500, 503, 429, 408])("reports a %i as unreachable", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
    expect(await getBySlug(BASE, "x")).toEqual({ error: "unreachable" });
  });
  it("reports a 401 as unauthorized", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    expect(await getBySlug(BASE, "x")).toEqual({ error: "unauthorized" });
  });
  it.each([403, 404])("keeps a definitive %i as the fallback 'private' (even with an empty body)", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
    expect(await getBySlug(BASE, "x")).toEqual({ error: "private" });
  });
  it("treats an unparseable body as unreachable on 200 and private on 404", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 200 })));
    expect(await getBySlug(BASE, "x")).toEqual({ error: "unreachable" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 404 })));
    expect(await getBySlug(BASE, "x")).toEqual({ error: "private" });
  });
});

describe("joinChat", () => {
  it("POSTs /join (credentialed, no body) and returns the result", async () => {
    const mock = stubFetch({ ok: true, joined: true });
    expect(await joinChat(BASE, "ch1")).toEqual({ ok: true, joined: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/ch1/join`, { method: "POST", credentials: "include" });
  });
  it("surfaces a 403 must_request (private chat)", async () => {
    stubFetch({ error: "must_request" });
    expect(await joinChat(BASE, "ch1")).toEqual({ error: "must_request" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await joinChat(BASE, "ch1")).toEqual({ error: "network" });
  });
});

// ---- Slice 7: invite links, join requests, privacy ----------------------------

describe("createInvite", () => {
  it("POSTs an empty body (get-or-create) and returns the code", async () => {
    const mock = stubFetch({ ok: true, code: "abc123def456" });
    expect(await createInvite(BASE, "g1")).toEqual({ ok: true, code: "abc123def456" });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/invite`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
  });
  it("surfaces a 403 forbidden (non-admin)", async () => {
    stubFetch({ error: "forbidden" });
    expect(await createInvite(BASE, "g1")).toEqual({ error: "forbidden" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await createInvite(BASE, "g1")).toEqual({ error: "network" });
  });
});

describe("getInvite", () => {
  it("delegates to createInvite (idempotent get-or-create)", async () => {
    const mock = stubFetch({ ok: true, code: "code000code0" });
    expect(await getInvite(BASE, "g1")).toEqual({ ok: true, code: "code000code0" });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/invite`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
  });
});

describe("refreshInvite", () => {
  it("POSTs {refresh:true} and returns the rotated code", async () => {
    const mock = stubFetch({ ok: true, code: "newnewnewnew" });
    expect(await refreshInvite(BASE, "g1")).toEqual({ ok: true, code: "newnewnewnew" });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/invite`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh: true }),
    });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await refreshInvite(BASE, "g1")).toEqual({ error: "network" });
  });
});

describe("revokeInvite", () => {
  it("DELETEs the invite and returns ok", async () => {
    const mock = stubFetch({ ok: true });
    expect(await revokeInvite(BASE, "g1")).toEqual({ ok: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/invite`, { method: "DELETE", credentials: "include" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await revokeInvite(BASE, "g1")).toEqual({ error: "network" });
  });
});

describe("getInviteByCode", () => {
  it("returns the InvitePreview (encoded code in the GET path)", async () => {
    const preview = { chatId: "g1", type: "group", name: "Team", memberCount: 4 };
    const mock = stubFetch(preview);
    expect(await getInviteByCode(BASE, "co de/1")).toEqual(preview);
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/invite/co%20de%2F1`, { credentials: "include" });
  });
  it("passes through a {error:'bad_invite'} for a dead/unknown code", async () => {
    stubFetch({ error: "bad_invite" });
    expect(await getInviteByCode(BASE, "dead")).toEqual({ error: "bad_invite" });
  });
  it("reports a network error as unreachable and a 401 as unauthorized", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await getInviteByCode(BASE, "x")).toEqual({ error: "unreachable" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    expect(await getInviteByCode(BASE, "x")).toEqual({ error: "unauthorized" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    expect(await getInviteByCode(BASE, "x")).toEqual({ error: "bad_invite" });
  });
});

describe("acceptInvite", () => {
  it("POSTs /accept (credentialed, no body) and returns the chatId", async () => {
    const mock = stubFetch({ ok: true, chatId: "g1", joined: true });
    expect(await acceptInvite(BASE, "abc")).toEqual({ ok: true, chatId: "g1", joined: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/invite/abc/accept`, { method: "POST", credentials: "include" });
  });
  it("surfaces a bad_invite (dead code)", async () => {
    stubFetch({ error: "bad_invite" });
    expect(await acceptInvite(BASE, "dead")).toEqual({ error: "bad_invite" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await acceptInvite(BASE, "abc")).toEqual({ error: "network" });
  });
});

describe("requestJoin", () => {
  it("POSTs /request (no body) and returns the pending status", async () => {
    const mock = stubFetch({ ok: true, status: "pending" });
    expect(await requestJoin(BASE, "g1")).toEqual({ ok: true, status: "pending" });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/request`, { method: "POST", credentials: "include" });
  });
  it("surfaces already_member / not_requestable error codes", async () => {
    stubFetch({ error: "already_member" });
    expect(await requestJoin(BASE, "g1")).toEqual({ error: "already_member" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await requestJoin(BASE, "g1")).toEqual({ error: "network" });
  });
});

describe("getRequests", () => {
  it("returns the pending requests array", async () => {
    const requests = [
      { id: "r1", userId: "u2", username: "bob", displayName: "Bob", avatarUrl: null, status: "pending", createdAt: 5 },
    ];
    const mock = stubFetch({ requests });
    expect(await getRequests(BASE, "g1")).toEqual(requests);
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/requests`, { credentials: "include" });
  });
  it("defaults to [] when the body has no requests (e.g. a 403 for a non-admin)", async () => {
    stubFetch({ error: "forbidden" });
    expect(await getRequests(BASE, "g1")).toEqual([]);
  });
  it("returns [] on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await getRequests(BASE, "g1")).toEqual([]);
  });
});

describe("approveRequest", () => {
  it("POSTs /approve and returns the added userId", async () => {
    const mock = stubFetch({ ok: true, userId: "u2" });
    expect(await approveRequest(BASE, "g1", "r1")).toEqual({ ok: true, userId: "u2" });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/requests/r1/approve`, { method: "POST", credentials: "include" });
  });
  it("surfaces a request_not_found (already decided)", async () => {
    stubFetch({ error: "request_not_found" });
    expect(await approveRequest(BASE, "g1", "r1")).toEqual({ error: "request_not_found" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await approveRequest(BASE, "g1", "r1")).toEqual({ error: "network" });
  });
});

describe("rejectRequest", () => {
  it("POSTs /reject and returns ok", async () => {
    const mock = stubFetch({ ok: true });
    expect(await rejectRequest(BASE, "g1", "r1")).toEqual({ ok: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/g1/requests/r1/reject`, { method: "POST", credentials: "include" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await rejectRequest(BASE, "g1", "r1")).toEqual({ error: "network" });
  });
});

describe("getPrivacy", () => {
  it("returns the allowAutoGroupAdd flag as sent", async () => {
    const mock = stubFetch({ allowAutoGroupAdd: false });
    expect(await getPrivacy(BASE)).toEqual({ allowAutoGroupAdd: false });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/account/privacy`, { credentials: "include" });
  });
  it("defaults to true when the flag is present-and-true", async () => {
    stubFetch({ allowAutoGroupAdd: true });
    expect(await getPrivacy(BASE)).toEqual({ allowAutoGroupAdd: true });
  });
  it("defaults to true when the flag is absent", async () => {
    stubFetch({});
    expect(await getPrivacy(BASE)).toEqual({ allowAutoGroupAdd: true });
  });
  it("defaults to true on a network error (safe default)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await getPrivacy(BASE)).toEqual({ allowAutoGroupAdd: true });
  });
});

describe("setPrivacy", () => {
  it("POSTs the boolean and returns the echoed result", async () => {
    const mock = stubFetch({ ok: true, allowAutoGroupAdd: false });
    expect(await setPrivacy(BASE, false)).toEqual({ ok: true, allowAutoGroupAdd: false });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/account/privacy`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowAutoGroupAdd: false }),
    });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await setPrivacy(BASE, true)).toEqual({ error: "network" });
  });
});

// ---- Slice 8: forward messages ------------------------------------------------

describe("forwardMessages", () => {
  it("POSTs {messages:[{body,id}]} (encoded target id) and returns the count", async () => {
    const mock = stubFetch({ forwarded: 2 });
    expect(await forwardMessages(BASE, "t 1", ["one", "two"])).toEqual({ forwarded: 2 });
    const [url, init] = mock.mock.calls[0] as unknown as [string, { method: string; body: string }];
    expect(url).toBe(`${BASE}/api/chats/t%201/forward`);
    expect(init.method).toBe("POST");
    const sent = JSON.parse(init.body) as { messages: Array<{ body: string; id: string }> };
    expect(sent.messages.map((m) => m.body)).toEqual(["one", "two"]);
    expect(sent.messages.every((m) => /^f-[A-Za-z0-9-]+$/.test(m.id))).toBe(true);
    expect(new Set(sent.messages.map((m) => m.id)).size).toBe(2);
  });
  it("retries ONCE after a network error with the SAME ids (idempotent on the server), then gives up", async () => {
    let n = 0;
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: { body: string }) => { bodies.push(init.body); if (++n === 1) throw new Error("reset"); return new Response(JSON.stringify({ forwarded: 1 })); }));
    expect(await forwardMessages(BASE, "t1", ["x"])).toEqual({ forwarded: 1 });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await forwardMessages(BASE, "t1", ["x"])).toEqual({ error: "network" });
  });
  it("sends nothing for no bodies", async () => {
    const mock = stubFetch({ forwarded: 0 });
    expect(await forwardMessages(BASE, "t1", [])).toEqual({ forwarded: 0 });
    expect(mock).not.toHaveBeenCalled();
  });
  it("chunks a long selection into requests of at most 20 (none silently dropped), summing the counts", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: { body: string }) => {
      const n = (JSON.parse(init.body) as { messages: unknown[] }).messages.length;
      sizes.push(n);
      return new Response(JSON.stringify({ forwarded: n }));
    }));
    expect(await forwardMessages(BASE, "t1", Array.from({ length: 45 }, (_, i) => `m${i}`))).toEqual({ forwarded: 45 });
    expect(sizes).toEqual([20, 20, 5]);
  });
  it("stops at the first refused chunk and reports what was forwarded so far with the error", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(++n === 1 ? { forwarded: 20 } : { error: "rate_limited", forwarded: 3 }), { status: n === 1 ? 200 : 429 })));
    expect(await forwardMessages(BASE, "t1", Array.from({ length: 45 }, (_, i) => `m${i}`))).toEqual({ forwarded: 23, error: "rate_limited" });
    expect(n).toBe(2);
  });
  it("surfaces a 403 error code (forbidden / read_only)", async () => {
    stubFetch({ error: "read_only" });
    expect(await forwardMessages(BASE, "t1", ["hi"])).toEqual({ error: "read_only" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await forwardMessages(BASE, "t1", ["hi"])).toEqual({ error: "network" });
  });
});

// ---- Slice 9: within-chat search + account deletion ---------------------------

describe("searchChat", () => {
  it("GETs the trimmed+encoded query (member-gated) and returns the messages", async () => {
    const messages = [
      { id: "m1", chatId: "c1", senderId: "u2", body: "found hello", createdAt: 1000, reactions: [{ emoji: "👍", count: 1, mine: false }] },
    ];
    const mock = stubFetch({ messages });
    expect(await searchChat(BASE, "c 1", "  hello ")).toEqual(messages);
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/chats/c%201/search?q=hello`, { credentials: "include" });
  });
  it("short-circuits a blank query to [] WITHOUT a request", async () => {
    const mock = stubFetch({ messages: [{ id: "x" }] });
    expect(await searchChat(BASE, "c1", "   ")).toEqual([]);
    expect(mock).not.toHaveBeenCalled();
  });
  it("defaults to [] when the body has no messages", async () => {
    stubFetch({});
    expect(await searchChat(BASE, "c1", "hi")).toEqual([]);
  });
  it("returns [] on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await searchChat(BASE, "c1", "hi")).toEqual([]);
  });
});

describe("searchGlobal", () => {
  it("GETs /api/search with the trimmed+encoded query and returns results", async () => {
    const results = [{ id: "m1", chatId: "c1", senderId: "u2", body: "found", createdAt: 1000 }];
    const mock = stubFetch({ results });
    expect(await searchGlobal(BASE, "  hi ")).toEqual(results);
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/search?q=hi`, { credentials: "include" });
  });
  it("short-circuits a blank query to [] without a request", async () => {
    const mock = stubFetch({ results: [{ id: "x" }] });
    expect(await searchGlobal(BASE, "   ")).toEqual([]);
    expect(mock).not.toHaveBeenCalled();
  });
  it("returns [] when the body has no results / on a network error", async () => {
    stubFetch({});
    expect(await searchGlobal(BASE, "hi")).toEqual([]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await searchGlobal(BASE, "hi")).toEqual([]);
  });
});

describe("deleteAccount", () => {
  it("POSTs {confirm:true} and returns ok", async () => {
    const mock = stubFetch({ ok: true });
    expect(await deleteAccount(BASE)).toEqual({ ok: true });
    expect(mock).toHaveBeenCalledWith(`${BASE}/api/account/delete`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
  });
  it("surfaces a server error code (confirm_required / bad_json)", async () => {
    stubFetch({ error: "confirm_required" });
    expect(await deleteAccount(BASE)).toEqual({ error: "confirm_required" });
  });
  it("returns {error:'network'} on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await deleteAccount(BASE)).toEqual({ error: "network" });
  });
});

describe("applyReaction", () => {
  it("adds a brand-new pill from an empty/undefined list (mine on my own add)", () => {
    expect(applyReaction(undefined, "👍", true, true)).toEqual([{ emoji: "👍", count: 1, mine: true }]);
    expect(applyReaction([], "🎉", true, false)).toEqual([{ emoji: "🎉", count: 1, mine: false }]);
  });
  it("bumps an existing pill's count when a DIFFERENT user adds the same emoji", () => {
    const start: Reaction[] = [{ emoji: "👍", count: 1, mine: true }];
    expect(applyReaction(start, "👍", true, false)).toEqual([{ emoji: "👍", count: 2, mine: true }]);
  });
  it("sets mine=true when I add to a pill others already have", () => {
    const start: Reaction[] = [{ emoji: "❤️", count: 2, mine: false }];
    expect(applyReaction(start, "❤️", true, true)).toEqual([{ emoji: "❤️", count: 3, mine: true }]);
  });
  it("dedupes a redundant add of MY reaction the pill already reflects (broadcast echo)", () => {
    const start: Reaction[] = [{ emoji: "👍", count: 1, mine: true }];
    // Optimistic already set mine:true+count:1; the confirming broadcast is a no-op.
    expect(applyReaction(start, "👍", true, true)).toBe(start);
  });
  it("removes one from a shared pill and clears mine when it was mine", () => {
    const start: Reaction[] = [{ emoji: "😂", count: 3, mine: true }];
    expect(applyReaction(start, "😂", false, true)).toEqual([{ emoji: "😂", count: 2, mine: false }]);
  });
  it("drops the pill entirely when the last reactor removes it", () => {
    const start: Reaction[] = [{ emoji: "😮", count: 1, mine: true }];
    expect(applyReaction(start, "😮", false, true)).toEqual([]);
  });
  it("a foreign remove decrements the count but leaves my mine flag intact", () => {
    const start: Reaction[] = [{ emoji: "🎉", count: 2, mine: true }];
    expect(applyReaction(start, "🎉", false, false)).toEqual([{ emoji: "🎉", count: 1, mine: true }]);
  });
  it("dedupes a redundant remove I already reflected, and no-ops a remove of a missing pill", () => {
    const notMine: Reaction[] = [{ emoji: "👍", count: 1, mine: false }];
    expect(applyReaction(notMine, "👍", false, true)).toBe(notMine); // my remove already reflected
    const other: Reaction[] = [{ emoji: "❤️", count: 1, mine: false }];
    expect(applyReaction(other, "👍", false, false)).toBe(other); // nothing to remove
  });
  it("leaves OTHER pills untouched when toggling one among several", () => {
    const many: Reaction[] = [
      { emoji: "👍", count: 2, mine: false },
      { emoji: "❤️", count: 1, mine: true },
    ];
    // Add to 👍 — ❤️ passes through the map's else-arm unchanged.
    expect(applyReaction(many, "👍", true, true)).toEqual([
      { emoji: "👍", count: 3, mine: true },
      { emoji: "❤️", count: 1, mine: true },
    ]);
    // Remove from 👍 (count>1) — ❤️ again untouched.
    expect(applyReaction(many, "👍", false, false)).toEqual([
      { emoji: "👍", count: 1, mine: false },
      { emoji: "❤️", count: 1, mine: true },
    ]);
  });
});

describe("typed readers — 200 / 401 / 403 / 500-HTML / network / timeout", () => {
  const readers: [string, () => Promise<unknown>][] = [
    ["listChats", () => listChats(BASE)],
    ["loadHistory", () => loadHistory(BASE, "c1")],
    ["loadHistoryAfter", () => loadHistoryAfter(BASE, "c1", "m1")],
    ["getMembers", () => getMembers(BASE, "g1")],
  ];
  const cases: [string, () => Response | never, unknown][] = [
    ["401", () => new Response("{}", { status: 401 }), { ok: false, error: { kind: "unauthorized", status: 401 } }],
    ["403", () => new Response('{"error":"forbidden"}', { status: 403 }), { ok: false, error: { kind: "http", status: 403, body: { error: "forbidden" } } }],
    ["500 HTML", () => new Response("<html>bad gateway</html>", { status: 500 }), { ok: false, error: { kind: "http", status: 500, body: null } }],
    ["network", () => { throw new Error("offline"); }, { ok: false, error: { kind: "network" } }],
    ["200 non-JSON", () => new Response("<html>", { status: 200 }), { ok: false, error: { kind: "parse" } }],
  ];
  for (const [name, call] of readers) {
    for (const [label, impl, expected] of cases) {
      it(`${name}: ${label} is a typed error, never an empty success`, async () => {
        vi.stubGlobal("fetch", vi.fn(async () => impl()));
        expect(await call()).toEqual(expected);
      });
    }
    it(`${name}: a timeout is a typed timeout`, async () => {
      vi.useFakeTimers();
      vi.stubGlobal("fetch", vi.fn((_u: string, init: RequestInit) => new Promise((_r, rej) => {
        init.signal?.addEventListener("abort", () => rej(new Error("aborted")));
      })));
      const p = call();
      await vi.advanceTimersByTimeAsync(10_500);
      expect(await p).toEqual({ ok: false, error: { kind: "timeout" } });
      vi.useRealTimers();
    });
  }
  it("a 401 raises the sessionEnded signal once; transient errors never do", async () => {
    resetSessionEnded();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    await listChats(BASE);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    await listChats(BASE);
    expect(hasSessionEnded()).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    await loadHistory(BASE, "c1");
    expect(hasSessionEnded()).toBe(true);
    resetSessionEnded();
  });

  it("the maintenance signal fires ONLY for 503 restore_reconciling (never sessionEnded); any other 503/5xx does not", async () => {
    clearMaintenance(); resetSessionEnded();
    for (const res of [() => new Response("{}", { status: 503 }), () => new Response('{"error":"other"}', { status: 503 }), () => new Response('{"error":"restore_reconciling"}', { status: 500 }), () => new Response("", { status: 503 })]) {
      vi.stubGlobal("fetch", vi.fn(async () => res()));
      await listChats(BASE);
      expect(hasMaintenance()).toBe(false);
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"restore_reconciling"}', { status: 503, headers: { "Retry-After": "60" } })));
    await listChats(BASE);
    expect(hasMaintenance()).toBe(true);
    expect(hasSessionEnded()).toBe(false);
    clearMaintenance();
  });
  it("the socket reconnect probe (a normal /api/session read) raises maintenance on the gate's 503, and only then", async () => {
    clearMaintenance();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    expect(await probeSession(BASE)).toBe(false);
    expect(hasMaintenance()).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"restore_reconciling"}', { status: 503 })));
    expect(await probeSession(BASE)).toBe(false);
    expect(hasMaintenance()).toBe(true);
    expect(hasSessionEnded()).toBe(false);
    clearMaintenance();
  });
});
