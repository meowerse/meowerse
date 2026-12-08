/** @vitest-environment happy-dom */
/**
 * Black-box behavior tests for the chat island (the audit flagged it as a
 * 1253-line god component with ZERO behavior coverage). These drive the REAL
 * component through a mocked WebSocket + mocked lib, asserting the risky behaviors
 * the audit named. They are deliberately black-box (against <Chat>, not internals)
 * so they pin behavior ACROSS the useConversation extraction — a regression there
 * fails these.
 */
import { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act, fireEvent, cleanup, within, MockWebSocket, setVisibility } from "../test/rtl";
import type { RequestResult } from "@meowerse/ui";
import type { ChatSummary, Message, Member } from "../lib/chat";
import type { SessionUser } from "../lib/meowsengerApi";

// Controlled fixtures + spies, referenced from the hoisted vi.mock factories.
const H = vi.hoisted(() => ({
  realGate: false, // true: use the production 10 s gap / 250 ms resume debounce
  session: {
    authenticated: true,
    user: { id: "u1", username: "alice", displayName: "Alice", avatarUrl: null, verified: true },
  } as { authenticated: boolean; user?: unknown },
  chats: [] as ChatSummary[],
  history: {} as Record<string, Message[]>,
  members: {} as Record<string, Member[]>,
  around: null as { found: boolean; messages: Message[]; hasOlder: boolean; hasNewer: boolean } | null,
  after: [] as Message[],
  order: [] as string[],
  // Failure injection (null ⇒ succeed): a RequestError kind per reader.
  failChats: null as null | { kind: string; status?: number },
  failHistory: null as null | { kind: string; status?: number },
  failSession: null as null | { kind: string; status?: number },
  /** Holds every unpaged history read until released (null = no hold). */
  historyGate: null as Promise<void> | null,
  olderGate: null as Promise<void> | null,
  /** rows answered to a `before=` (older page) read */
  older: [] as Message[],
  rowRenders: 0,
  disableImpl: (async () => {}) as () => Promise<void>,
}));

vi.mock("../lib/meowsengerApi", () => ({
  getSession: vi.fn(async () => (H.failSession ? { ok: false as const, error: H.failSession } : { ok: true as const, status: 200, data: H.session })),
  loginUrl: (b: string) => `${b}/auth/login`,
  logoutUrl: (b: string) => `${b}/auth/logout`,
}));

vi.mock("../lib/chat", async (importActual) => {
  const actual = await importActual<typeof import("../lib/chat")>();
  return {
    ...actual, // keep the PURE helpers real: applyReaction, wsUrl, slugify
    // Like the real `read`, a 401 raises the app-level session-ended signal.
    listChats: vi.fn(async (_b: string, opts?: { quiet?: boolean }) => {
      if (H.failChats) { if (H.failChats.kind === "unauthorized" && !opts?.quiet) notifySessionEnded(); return { ok: false as const, error: H.failChats }; }
      return { ok: true as const, status: 200, data: H.chats };
    }),
    loadHistory: vi.fn(async (_b: string, chatId: string, before?: string) => {
      if (before) { if (H.olderGate) await H.olderGate; return { ok: true as const, status: 200, data: H.older }; }
      if (H.historyGate) await H.historyGate;
      if (H.failHistory) { if (H.failHistory.kind === "unauthorized") notifySessionEnded(); return { ok: false as const, error: H.failHistory }; }
      return { ok: true as const, status: 200, data: H.history[chatId] ?? [] };
    }),
    loadHistoryAround: vi.fn(async () => H.around ?? { found: false, messages: [], hasOlder: false, hasNewer: false }),
    loadHistoryAfter: vi.fn(async () => ({ ok: true as const, status: 200, data: H.after })),
    getMembers: vi.fn(async (_b: string, chatId: string) => ({ ok: true as const, status: 200, data: H.members[chatId] ?? [] })),
    resolveChat: vi.fn(async () => ({ error: "not_found" })),
    openDirect: vi.fn(async () => ({ error: "user_not_found" })),
  };
});

// Count row renders: MessageItem calls renderBody once per non-deleted row render.
vi.mock("../lib/messageText", async (importActual) => {
  const a = await importActual<typeof import("../lib/messageText")>();
  return { ...a, renderBody: (t: string) => { H.rowRenders++; return a.renderBody(t); } };
});

// The real drawer needs a full mutation flow; a stub that reports a change is enough here.
vi.mock("./MemberDrawer", () => ({
  MemberDrawer: ({ onChanged }: { onChanged: () => void }) => <button onClick={onChanged}>drawer-changed</button>,
}));

vi.mock("../lib/push", async (importActual) => ({
  ...(await importActual<typeof import("../lib/push")>()),
  syncPushSubscription: vi.fn(async () => false),
  disablePush: vi.fn(async () => { H.order.push("disablePush"); await H.disableImpl(); }),
}));

// These tests drive the poll via a plain focus: remove the production 250 ms debounce / 10 s gap
// (the real values are covered in lib/store/chatList.test.ts and the "list coordinator" tests below).
vi.mock("../lib/store/chatList", async (importActual) => {
  const m = await importActual<typeof import("../lib/store/chatList")>();
  return { ...m, createListGate: <T,>(run: () => Promise<T | null>) => m.createListGate(run, H.realGate ? {} : { gap: 0 }), watchResume: (cb: () => void) => m.watchResume(cb, H.realGate ? undefined : 0) };
});

// Imported AFTER the mocks register (vi.mock is hoisted, so this order is fine).
import Chat from "./Chat";
import AppShell from "./AppShell";
import { notifySessionEnded, resetSessionEnded } from "../lib/sessionEnded";
import { listChats, loadHistory, resolveChat } from "../lib/chat";
import { conversationCache, memberCache, getEpoch, setScope, clearAll } from "../lib/store";

/** Chat now receives the session user + first list from AppShell (one source of truth). */
function ChatBoot() {
  const [initialChats] = useState<RequestResult<ChatSummary[]>>(() =>
    H.failChats ? { ok: false, error: H.failChats as never } : { ok: true, status: 200, data: H.chats });
  return <Chat base="" user={H.session.user as SessionUser} initialChats={initialChats} />;
}

function dm(over: Partial<ChatSummary> = {}): ChatSummary {
  return {
    id: "c1", type: "direct", name: null, lastMessage: "hi", lastSenderId: "u2",
    lastActivity: 1000, unreadCount: 0, peerId: "u2", peerUsername: "bob",
    peerDisplayName: "Bob", peerAvatarUrl: null, peerLastSeenAt: null, ...over,
  };
}
function msg(over: Partial<Message> = {}): Message {
  return { id: "m1", chatId: "c1", senderId: "u2", body: "hello there", createdAt: 1000, ...over };
}
function setUrl(path: string): void {
  window.history.replaceState({}, "", path);
}
/** Scope a query to the message LOG — a live message now also updates the sidebar
 *  row's preview (realtime sidebar), so a whole-screen getByText would match twice. */
function logEl(): HTMLElement {
  return document.querySelector(".mw-chat__log") as HTMLElement;
}

/** Mount at ?chat=c1, wait for the socket to be created + first history to render. */
async function mountOpen(): Promise<MockWebSocket> {
  setUrl("/app?chat=c1");
  render(<ChatBoot />);
  await waitFor(() => expect(MockWebSocket.room).toBeTruthy());
  return MockWebSocket.room;
}
/** Open the socket (connected) so sends/read/away frames flow. */
function open(ws: MockWebSocket): void {
  act(() => ws.mockOpen());
}
function emit(ws: MockWebSocket, frame: unknown): void {
  act(() => ws.mockEmit(frame));
}

beforeEach(() => {
  clearAll(); // the in-memory conversation cache is module state: isolate each test (a warm entry would otherwise leak between tests)
  H.chats = [dm()];
  H.history = { c1: [msg({ id: "m1", body: "hello there", createdAt: 1000 })] };
  H.members = {};
  H.around = null;
  H.after = [];
  H.older = [];
  H.realGate = false;
  H.failChats = null;
  H.failHistory = null;
  H.failSession = null;
  H.historyGate = null;
  H.olderGate = null;
  resetSessionEnded();
  H.session = { authenticated: true, user: { id: "u1", username: "alice", displayName: "Alice", avatarUrl: null, verified: true } };
  setUrl("/app");
});

describe("Chat island — deep-link + connection", () => {
  it("opens ?chat= and connects a socket (URL-sync guard doesn't strip the link before consume)", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    expect(ws.url).toContain("c1");
  });

  it("appends a live message frame to the log", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    emit(ws, { type: "message", message: msg({ id: "m2", senderId: "u2", body: "a new live line", createdAt: 2000 }) });
    await waitFor(() => expect(within(logEl()).getByText("a new live line")).toBeTruthy());
  });
});

describe("Chat island — read-receipt visibility gate (audit)", () => {
  it("does NOT send a read while the tab is hidden, and DOES once visible", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    // Hidden tab: opening the socket must NOT auto-ack (would advance the peer's
    // "seen" tick + wipe unread for messages no human saw).
    setVisibility("hidden");
    open(ws);
    expect(ws.sentFrames().some((f) => f.type === "read")).toBe(false);
    // Becoming visible + a focus catch-up acks up to the newest loaded message.
    act(() => setVisibility("visible"));
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(ws.sentFrames().some((f) => f.type === "read" && f.upTo === 1000)).toBe(true));
  });
});

describe("Chat island — detached-window suppression (audit)", () => {
  it("a deep-link ?m jump into a detached window suppresses live-append + shows 'jump to latest'", async () => {
    H.history = { c1: [msg({ id: "m50", body: "recent tail", createdAt: 5000 })] };
    H.around = {
      found: true,
      messages: [msg({ id: "mOld", body: "way back when", createdAt: 100 })],
      hasOlder: false,
      hasNewer: true, // there ARE newer messages below the loaded window
    };
    setUrl("/app?chat=c1&m=mOld");
    render(<ChatBoot />);
    await waitFor(() => expect(MockWebSocket.room).toBeTruthy());
    const ws = MockWebSocket.room;
    // The jump lands: the old message + a "jump to latest" affordance are shown.
    await waitFor(() => expect(screen.getByText("way back when")).toBeTruthy());
    await waitFor(() => expect(screen.getByLabelText("jump to latest messages")).toBeTruthy());
    // A live message must NOT append into the detached window.
    open(ws);
    emit(ws, { type: "message", message: msg({ id: "m99", body: "should be suppressed", createdAt: 6000 }) });
    expect(within(logEl()).queryByText("should be suppressed")).toBeNull();
  });
});

describe("Chat island — away presence on visibilitychange (audit)", () => {
  it("emits away:true when hidden and away:false when visible again", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    act(() => setVisibility("hidden"));
    await waitFor(() => expect(ws.sentFrames().some((f) => f.type === "away" && f.away === true)).toBe(true));
    act(() => setVisibility("visible"));
    await waitFor(() => expect(ws.sentFrames().some((f) => f.type === "away" && f.away === false)).toBe(true));
  });
});

describe("Chat island — reconnect backoff", () => {
  it("opens a fresh socket after an unexpected drop", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    act(() => ws.mockDrop()); // unexpected close → schedule a backoff reconnect
    // A fresh ROOM socket replaces the dropped one (the inbox socket is separate).
    await waitFor(() => expect(MockWebSocket.room).not.toBe(ws), { timeout: 2000 });
  });

  it("reconnects on online / visibilitychange wake", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    act(() => ws.mockDrop());
    if (MockWebSocket.inbox) act(() => MockWebSocket.inbox!.mockDrop());
    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(MockWebSocket.room).not.toBe(ws));
  });
});

describe("Chat island — optimistic send + reconcile", () => {
  it("shows an optimistic pending bubble, sends {type:send}, then reconciles on {sent}", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    const box = screen.getByLabelText("message") as HTMLTextAreaElement;
    act(() => fireEvent.change(box, { target: { value: "outgoing hi" } }));
    act(() => fireEvent.click(screen.getByRole("button", { name: "send" })));
    // Optimistic bubble + a send frame carrying the tempId.
    await waitFor(() => expect(within(logEl()).getByText("outgoing hi")).toBeTruthy());
    const sendFrame = ws.sentFrames().find((f) => f.type === "send");
    expect(sendFrame).toBeTruthy();
    expect(sendFrame!.body).toBe("outgoing hi");
    // Server ack reconciles the tempId → real message (no duplicate row).
    emit(ws, { type: "sent", tempId: sendFrame!.tempId, message: msg({ id: "srv1", senderId: "u1", body: "outgoing hi", createdAt: 3000 }) });
    await waitFor(() => expect(within(logEl()).getAllByText("outgoing hi").length).toBe(1));
  });
});

describe("Chat island — edit / delete / reaction frames", () => {
  it("applies an edited frame in place", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    emit(ws, { type: "edited", id: "m1", body: "edited body", editedAt: 4000 });
    await waitFor(() => expect(screen.getByText("edited body")).toBeTruthy());
    expect(screen.queryByText("hello there")).toBeNull();
  });

  it("renders a tombstone on a deleted frame", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    emit(ws, { type: "deleted", id: "m1" });
    await waitFor(() => expect(screen.getByText("message deleted")).toBeTruthy());
    expect(screen.queryByText("hello there")).toBeNull();
  });
});

describe("Chat island — presence + typing", () => {
  it("shows the peer online from a snapshot and 'typing…' from a typing frame", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    emit(ws, { type: "presence_snapshot", online: ["u2"], away: [] });
    await waitFor(() => expect(screen.getAllByText("online").length).toBeGreaterThan(0));
    emit(ws, { type: "typing", userId: "u2", on: true });
    await waitFor(() => expect(screen.getByText("typing…")).toBeTruthy());
  });
});

describe("Chat island — render isolation (N6/N7)", () => {
  async function mountMany(n: number): Promise<MockWebSocket> {
    H.history = { c1: Array.from({ length: n }, (_, i) => msg({ id: `m${i}`, body: `line ${i}`, createdAt: 1000 + i * 1000, senderId: i % 3 ? "u2" : "u1" })) };
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText(`line ${n - 1}`)).toBeTruthy());
    open(ws);
    return ws;
  }

  it("a typing frame, a presence frame and a toast re-render 0 message rows", async () => {
    const ws = await mountMany(30);
    const before = H.rowRenders;
    emit(ws, { type: "typing", userId: "u2", on: true });
    await waitFor(() => expect(screen.getByText("typing…")).toBeTruthy());
    emit(ws, { type: "presence_snapshot", online: ["u2"], away: [] });
    await waitFor(() => expect(screen.getAllByText("online").length).toBeGreaterThan(0));
    emit(ws, { type: "error", code: "rate_limited" });
    await waitFor(() => expect(screen.getByText("you're sending too fast — slow down a moment")).toBeTruthy());
    expect(H.rowRenders - before).toBe(0);
  });

  it("a new live message renders only the rows it touches, not the whole log", async () => {
    const ws = await mountMany(30);
    const before = H.rowRenders;
    emit(ws, { type: "message", message: msg({ id: "mnew", senderId: "u2", body: "fresh", createdAt: 99_000 }) });
    await waitFor(() => expect(within(logEl()).getByText("fresh")).toBeTruthy());
    expect(H.rowRenders - before).toBeLessThanOrEqual(2);
  });
});

describe("Chat island — last-seen label", () => {
  it("refreshes on the one-minute clock with no other state change", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // Date only: waitFor keeps its real timers
    try {
      vi.setSystemTime(1_000_000_000);
      H.chats = [dm({ peerLastSeenAt: 1_000_000_000 - 30_000 })];
      const tick: Array<() => void> = [];
      const real = window.setInterval.bind(window);
      vi.spyOn(window, "setInterval").mockImplementation(((fn: () => void, ms?: number) => { if (ms === 60_000) tick.push(fn); return real(fn, ms); }) as typeof window.setInterval);
      await mountOpen();
      await waitFor(() => expect(screen.getByText("last seen just now")).toBeTruthy());
      vi.setSystemTime(1_000_000_000 + 61_000);
      act(() => tick.forEach((f) => f()));
      await waitFor(() => expect(screen.getByText("last seen 1m ago")).toBeTruthy());
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

describe("Chat island — error frame", () => {
  it("surfaces a mapped toast for a server error frame", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    emit(ws, { type: "error", code: "rate_limited" });
    await waitFor(() => expect(screen.getByText("you're sending too fast — slow down a moment")).toBeTruthy());
  });
});

describe("Chat island — day separators (#10/#12)", () => {
  it("renders a separator before the first message of each calendar day", async () => {
    // Two messages ~25h apart → two distinct calendar days → two separators.
    H.history = {
      c1: [
        msg({ id: "d1", body: "first day", createdAt: 1000 }),
        msg({ id: "d2", body: "next day", createdAt: 90_000_000 }),
      ],
    };
    await mountOpen();
    await waitFor(() => expect(screen.getByText("next day")).toBeTruthy());
    expect(screen.getAllByRole("separator").length).toBe(2);
  });

  it("renders a single separator when all messages share a day", async () => {
    H.history = {
      c1: [
        msg({ id: "s1", body: "one", createdAt: 1000 }),
        msg({ id: "s2", body: "two", createdAt: 2000 }),
      ],
    };
    await mountOpen();
    await waitFor(() => expect(screen.getByText("two")).toBeTruthy());
    expect(screen.getAllByRole("separator").length).toBe(1);
  });
});

describe("Chat island — tab-title unread badge (#14)", () => {
  it("reflects the count of chats with unread in document.title, and restores on unmount", async () => {
    H.chats = [
      dm({ unreadCount: 2 }),
      dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", unreadCount: 1 }),
    ];
    setUrl("/app"); // no active chat → no read zeroes the counts
    const { unmount } = render(<ChatBoot />);
    await waitFor(() => expect(document.title).toBe("(2) meowsenger"));
    unmount();
    expect(document.title).toBe("meowsenger");
  });
});

describe("Chat island — SR announce of new incoming messages (#7)", () => {
  it("announces new incoming messages only — never the backlog or own sends", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const live = document.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(live).toBeTruthy();
    // The initial backlog message must NOT be announced.
    expect(live.textContent ?? "").not.toContain("hello there");
    // A live incoming frame IS announced, naming the sender.
    open(ws);
    emit(ws, { type: "message", message: msg({ id: "m2", senderId: "u2", body: "a fresh line", createdAt: 2000 }) });
    await waitFor(() => expect(live.textContent ?? "").toContain("a fresh line"));
    expect(live.textContent ?? "").toContain("Bob");
    // My own outgoing message is NOT announced.
    const box = screen.getByLabelText("message") as HTMLTextAreaElement;
    act(() => fireEvent.change(box, { target: { value: "my own line" } }));
    act(() => fireEvent.click(screen.getByRole("button", { name: "send" })));
    await waitFor(() => expect(within(logEl()).getByText("my own line")).toBeTruthy());
    expect(live.textContent ?? "").not.toContain("my own line");
  });
});

describe("Chat island — SWR read path (PR-7b)", () => {
  it("T7b-15: no announcement for the cache paint or a revalidation; one live peer message is announced once, own never", async () => {
    setScope("u1");
    conversationCache.put("c1", { messages: [msg({ id: "m1", body: "cached line", createdAt: 1000 })], hasMore: false, fetchedAt: 1 }, getEpoch());
    // the server also holds a newer peer row the cache does not: the revalidation adds it SILENTLY
    H.history = { c1: [msg({ id: "m1", body: "cached line", createdAt: 1000 }), msg({ id: "m2", body: "revalidated line", createdAt: 1500 })] };
    const ws = await mountOpen();
    await waitFor(() => expect(within(logEl()).getByText("revalidated line")).toBeTruthy());
    const live = document.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(live.textContent ?? "").toBe("");
    open(ws);
    const frame = { type: "message", message: msg({ id: "m3", senderId: "u2", body: "a fresh line", createdAt: 2000 }) };
    emit(ws, frame);
    emit(ws, frame); // a duplicate frame
    await waitFor(() => expect(live.textContent ?? "").toContain("a fresh line"));
    expect((live.textContent ?? "").match(/a fresh line/g)).toHaveLength(1);
    expect(live.textContent ?? "").not.toContain("revalidated line");
    expect(live.textContent ?? "").not.toContain("cached line");
    // my own message (a frame from me) is not announced
    emit(ws, { type: "message", message: msg({ id: "m4", senderId: "u1", body: "my own line", createdAt: 3000 }) });
    await waitFor(() => expect(within(logEl()).getByText("my own line")).toBeTruthy());
    expect(live.textContent ?? "").not.toContain("my own line");
  });

  it("T7b-15b: older pages, a reconnect catch-up and a peer row delivered by the newest page BEFORE its live frame are never announced (D-PR7-1)", async () => {
    // a full page so scrolling to the top pages older rows
    H.history = { c1: Array.from({ length: 50 }, (_, i) => msg({ id: `h${i + 1}`, body: `row ${i + 1}`, createdAt: 1000 + i })) };
    H.older = [msg({ id: "old1", senderId: "u2", body: "older peer line", createdAt: 900 })];
    const ws = await mountOpen();
    await waitFor(() => expect(within(logEl()).getByText("row 50")).toBeTruthy());
    const live = document.querySelector('[aria-live="polite"]') as HTMLElement;
    open(ws);
    // older page (scrollTop is 0 in happy-dom, below the 60px trigger)
    act(() => { fireEvent.scroll(logEl()); });
    await waitFor(() => expect(within(logEl()).getByText("older peer line")).toBeTruthy());
    expect(live.textContent ?? "").toBe("");
    // reconnect catch-up delivers a peer row
    H.after = [msg({ id: "cu1", senderId: "u2", body: "catch-up peer line", createdAt: 5000 })];
    act(() => ws.mockDrop());
    await waitFor(() => expect(MockWebSocket.room).not.toBe(ws), { timeout: 3000 });
    const ws2 = MockWebSocket.room;
    open(ws2);
    await waitFor(() => expect(within(logEl()).getByText("catch-up peer line")).toBeTruthy());
    expect(live.textContent ?? "").toBe("");
    // the same row's LATE live frame (already present) is not announced either
    emit(ws2, { type: "message", message: msg({ id: "cu1", senderId: "u2", body: "catch-up peer line", createdAt: 5000 }) });
    expect(live.textContent ?? "").toBe("");
  });

  it("T7b-16: an EMPTY cached entry is cold: skeleton while loading, never an instant 'no messages yet'", async () => {
    setScope("u1");
    conversationCache.put("c1", { messages: [], hasMore: false, fetchedAt: 1 }, getEpoch());
    let release!: () => void;
    H.historyGate = new Promise<void>((r) => { release = r; });
    await mountOpen();
    await waitFor(() => expect(document.querySelector(".mw-skel-log")).toBeTruthy());
    expect(screen.queryByText(/no messages yet/i)).toBeNull();
    release();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    expect(document.querySelector(".mw-skel-log")).toBeNull();
  });
});

describe("Chat island — bulk-delete confirmation (#37)", () => {
  it("confirms before deleting the eligible selection, then sends the delete frame", async () => {
    H.history = { c1: [msg({ id: "mine1", senderId: "u1", body: "delete me", createdAt: Date.now() })] };
    const ws = await mountOpen();
    open(ws);
    await waitFor(() => expect(screen.getByText("delete me")).toBeTruthy());
    // Enter select mode via the row context menu → "select".
    act(() => fireEvent.contextMenu(screen.getByText("delete me")));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "select" })).toBeTruthy());
    act(() => fireEvent.click(screen.getByRole("menuitem", { name: "select" })));
    // The select-bar delete opens a confirm dialog — no delete frame is sent yet.
    act(() => fireEvent.click(screen.getByRole("button", { name: "delete" })));
    await waitFor(() => expect(screen.getByText(/delete 1 message\?/)).toBeTruthy());
    expect(ws.sentFrames().some((f) => f.type === "delete")).toBe(false);
    // Confirming actually sends the delete.
    const deletes = screen.getAllByRole("button", { name: "delete" });
    act(() => fireEvent.click(deletes[deletes.length - 1]));
    await waitFor(() => expect(ws.sentFrames().some((f) => f.type === "delete" && f.id === "mine1")).toBe(true));
  });
});

describe("Chat island — message actions toolbar (#43)", () => {
  it("is a role=toolbar with a single tab stop; arrow keys rove focus", async () => {
    await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const toolbar = document.querySelector('[role="toolbar"][aria-label="message actions"]') as HTMLElement;
    expect(toolbar).toBeTruthy();
    const btns = Array.from(toolbar.querySelectorAll("button"));
    expect(btns.filter((b) => b.getAttribute("tabindex") === "0").length).toBe(1);
    expect(btns.filter((b) => b.getAttribute("tabindex") === "-1").length).toBe(btns.length - 1);
    btns[0].focus();
    act(() => fireEvent.keyDown(toolbar, { key: "ArrowRight" }));
    expect(document.activeElement).toBe(btns[1]);
  });
});

describe("Chat island — menu focus restore (#9)", () => {
  it("returns focus to the ⋯ trigger when the menu closes", async () => {
    await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const toolbar = document.querySelector('[role="toolbar"][aria-label="message actions"]') as HTMLElement;
    const moreBtn = Array.from(toolbar.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "more actions",
    ) as HTMLElement;
    moreBtn.focus();
    act(() => fireEvent.click(moreBtn));
    await waitFor(() => expect(screen.getByRole("menu")).toBeTruthy());
    act(() => fireEvent.keyDown(window, { key: "Escape" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(moreBtn);
  });
});

describe("Chat island — per-chat UI reset on switch (audit trap)", () => {
  it("closes the search panel when switching chats", async () => {
    H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "yo" })];
    H.history = {
      c1: [msg({ id: "m1", body: "hello there", createdAt: 1000 })],
      c2: [msg({ id: "n1", chatId: "c2", senderId: "u3", body: "carol says hi", createdAt: 1500 })],
    };
    await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    // Open the in-chat search panel (its "close search" button is a unique marker).
    act(() => fireEvent.click(screen.getByLabelText("search this chat")));
    await waitFor(() => expect(screen.getByLabelText("close search")).toBeTruthy());
    // Switch to the other chat via its sidebar row → the search panel must reset (close).
    act(() => fireEvent.click(screen.getByText("Carol")));
    await waitFor(() => expect(screen.getByText("carol says hi")).toBeTruthy());
    expect(screen.queryByLabelText("close search")).toBeNull();
  });
});

describe("Chat island — mobile header (connection dot + overflow menu)", () => {
  it("the dot follows the inbox LINK, announces via a polite status, and a chat's room join never turns it yellow", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const dot = document.querySelector(".mw-chat__conn") as HTMLElement;
    expect(dot).toBeTruthy();
    // Room socket still joining, link not yet open: neutral, never "wait".
    expect(dot.getAttribute("data-state")).toBe("idle");
    await waitFor(() => expect(MockWebSocket.inbox).toBeTruthy());
    act(() => MockWebSocket.inbox!.mockOpen());
    await waitFor(() => expect(dot.getAttribute("data-state")).toBe("on"));
    const live = document.querySelector('[role="status"][aria-live="polite"]') as HTMLElement;
    open(ws);
    await waitFor(() => expect(live.textContent).toBe("connected"));
    // Room drops, link up: dot stays "on" past the 800 ms join line (fake timers from here).
    vi.useFakeTimers();
    try {
      act(() => ws.mockDrop());
      act(() => { vi.advanceTimersByTime(2000); });
      expect(dot.getAttribute("data-state")).toBe("on");
      // ...and escalates to yellow only once the room has been down > 8 s.
      act(() => { vi.advanceTimersByTime(6100); });
      expect(dot.getAttribute("data-state")).toBe("wait");
      expect(live.textContent).toBe("reconnecting…");
    } finally { vi.useRealTimers(); }
  });

  it("an inbox-link outage > 1.5 s turns the dot yellow; reopening restores it", async () => {
    const ws = await mountOpen();
    open(ws);
    await waitFor(() => expect(MockWebSocket.inbox).toBeTruthy());
    act(() => MockWebSocket.inbox!.mockOpen());
    const dot = document.querySelector(".mw-chat__conn") as HTMLElement;
    await waitFor(() => expect(dot.getAttribute("data-state")).toBe("on"));
    vi.useFakeTimers();
    try {
      act(() => MockWebSocket.inbox!.mockDrop());
      act(() => { vi.advanceTimersByTime(1000); });
      expect(dot.getAttribute("data-state")).toBe("on");
      act(() => { vi.advanceTimersByTime(600); });
      expect(dot.getAttribute("data-state")).toBe("wait");
      // The reconnect backoff (<= 1 s on the first attempt) reopens a fresh inbox socket.
      act(() => { vi.advanceTimersByTime(12000); });
      act(() => MockWebSocket.inbox!.mockOpen());
      expect(dot.getAttribute("data-state")).toBe("on");
    } finally { vi.useRealTimers(); }
  });

  it("the browser's offline/online events drive the dot (netOnline wiring)", async () => {
    const ws = await mountOpen();
    open(ws);
    await waitFor(() => expect(MockWebSocket.inbox).toBeTruthy());
    act(() => MockWebSocket.inbox!.mockOpen());
    const dot = document.querySelector(".mw-chat__conn") as HTMLElement;
    await waitFor(() => expect(dot.getAttribute("data-state")).toBe("on"));
    const onLine = vi.spyOn(navigator, "onLine", "get");
    try {
      onLine.mockReturnValue(false);
      act(() => { window.dispatchEvent(new Event("offline")); });
      expect(dot.getAttribute("data-state")).toBe("off");
      onLine.mockReturnValue(true);
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(dot.getAttribute("data-state")).toBe("on");
    } finally { onLine.mockRestore(); }
  });

  it("the ⋯ overflow menu exposes search + copy link", async () => {
    const ws = await mountOpen();
    open(ws);
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    act(() => fireEvent.click(screen.getByLabelText("more chat actions")));
    await waitFor(() => expect(screen.getByRole("menu")).toBeTruthy());
    expect(screen.getByRole("menuitem", { name: "copy link" })).toBeTruthy();
    // Choosing "search" from the menu opens the in-chat search panel.
    act(() => fireEvent.click(screen.getByRole("menuitem", { name: "search" })));
    await waitFor(() => expect(screen.getByLabelText("close search")).toBeTruthy());
  });
});

describe("Chat island — realtime sidebar", () => {
  it("a cross-chat inbox delta updates the preview + reorders the sidebar", async () => {
    H.chats = [
      dm(),
      dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "old", lastActivity: 100 }),
    ];
    H.history = { c1: [msg({ id: "m1", body: "hello there", createdAt: 1000 })] };
    await mountOpen(); // opens the active room (c1) + the persistent inbox socket
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const inbox = await waitFor(() => {
      const i = MockWebSocket.inbox;
      if (!i) throw new Error("inbox socket not opened");
      return i;
    });
    act(() => inbox.mockOpen());
    // Someone messages c2 (which is NOT open) → the inbox DO relays a delta.
    emit(inbox, { type: "chat_update", chatId: "c2", preview: "carol pinged you", at: 5000, senderId: "u3" });
    await waitFor(() => expect(screen.getByText("carol pinged you")).toBeTruthy());
    // c2 jumped to the top of the list.
    const names = Array.from(document.querySelectorAll(".mw-chatrow__name")).map((n) => n.textContent);
    expect(names[0]).toContain("Carol");
  });

  it("an OLDER inbox delta never overwrites a newer preview (out-of-order delivery)", async () => {
    H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "old", lastActivity: 100 })];
    H.history = { c1: [msg({ id: "m1", body: "hello there", createdAt: 1000 })] };
    await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const inbox = await waitFor(() => {
      const i = MockWebSocket.inbox;
      if (!i) throw new Error("inbox socket not opened");
      return i;
    });
    act(() => inbox.mockOpen());
    emit(inbox, { type: "chat_update", chatId: "c2", preview: "newer one", at: 6000, senderId: "u3" });
    await waitFor(() => expect(screen.getByText("newer one")).toBeTruthy());
    emit(inbox, { type: "chat_update", chatId: "c2", preview: "older one", at: 5000, senderId: "u3" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("older one")).toBeNull();
    expect(screen.getByText("newer one")).toBeTruthy();
  });

  it("a content-free inbox invalidation refetches the chat list instead of blanking a preview", async () => {
    H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "old", lastActivity: 100 })];
    H.history = { c1: [msg({ id: "m1", body: "hello there", createdAt: 1000 })] };
    await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const inbox = await waitFor(() => {
      const i = MockWebSocket.inbox;
      if (!i) throw new Error("inbox socket not opened");
      return i;
    });
    act(() => inbox.mockOpen());
    // The server relists c2 with a fresh preview; the signal itself carries none.
    H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "fresh from server", lastActivity: 900 })];
    emit(inbox, { type: "chat_update", chatId: "c2", invalidate: true });
    await waitFor(() => expect(screen.getByText("fresh from server")).toBeTruthy());
    expect(screen.queryByText("old")).toBeNull();
  });

  describe("list coordinator (real gap + debounce)", () => {
    const calls = () => vi.mocked(listChats).mock.calls.length;
    async function mountReal(real = true): Promise<MockWebSocket> {
      H.realGate = real;
      H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "old", lastActivity: 100 })];
      await mountOpen();
      await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
      const inbox = await waitFor(() => { const i = MockWebSocket.inbox; if (!i) throw new Error("no inbox"); return i; });
      act(() => inbox.mockOpen());
      return inbox;
    }
    it("tab hide/show and rapid focus toggles within the gap make 0 list requests", async () => {
      await mountReal();
      const base = calls();
      for (let i = 0; i < 5; i++) {
        act(() => setVisibility("hidden")); act(() => setVisibility("visible")); act(() => { window.dispatchEvent(new Event("focus")); });
      }
      await new Promise((r) => setTimeout(r, 400)); // past the 250 ms debounce
      expect(calls() - base).toBe(0);
    });
    it("a list response that lands after clearAll (account switch) is dropped", async () => {
      const inbox = await mountReal();
      let resolve!: (v: Awaited<ReturnType<typeof listChats>>) => void;
      vi.mocked(listChats).mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
      emit(inbox, { type: "chat_update", chatId: "c2", invalidate: true });
      await waitFor(() => expect(resolve).toBeTruthy());
      act(() => clearAll());
      resolve({ ok: true as const, status: 200, data: [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "STALE-ACCOUNT", lastActivity: 900 })] });
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByText("STALE-ACCOUNT")).toBeNull();
    });
    it("a tab return after the 10 s gap gives exactly 1 request", async () => {
      await mountReal();
      const real = Date.now(); const spy = vi.spyOn(Date, "now").mockImplementation(() => real + 9_000);
      try {
        const base = calls();
        act(() => { window.dispatchEvent(new Event("focus")); });
        await new Promise((r) => setTimeout(r, 400));
        expect(calls() - base).toBe(0); // 9 s: still inside the gap
        spy.mockImplementation(() => real + 11_000);
        act(() => { window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange")); });
        await waitFor(() => expect(calls() - base).toBe(1));
        await new Promise((r) => setTimeout(r, 400));
        expect(calls() - base).toBe(1);
      } finally { spy.mockRestore(); }
    });
    it("base change while an older fetch is in flight: the older response landing after the newer is not applied", async () => {
      H.realGate = false;
      H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "old", lastActivity: 100 })];
      const boot = { ok: true as const, status: 200, data: H.chats };
      const ui = (b: string) => <Chat base={b} user={H.session.user as SessionUser} initialChats={boot} />;
      const { rerender } = render(ui(""));
      await waitFor(() => expect(MockWebSocket.inbox).toBeTruthy());
      const oldInbox = MockWebSocket.inbox!; act(() => oldInbox.mockOpen());
      type R = Awaited<ReturnType<typeof listChats>>;
      let resolveOlder!: (v: R) => void; let resolveNewer!: (v: R) => void;
      const rows = (t: string): R => ({ ok: true as const, status: 200, data: [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: t, lastActivity: 900 })] });
      vi.mocked(listChats).mockImplementationOnce(() => new Promise<R>((r) => { resolveOlder = r; }));
      emit(oldInbox, { type: "chat_update", chatId: "c2", invalidate: true }); // old gate: fetch in flight
      rerender(ui("/b")); // new base => new gate (the old fetch is still in flight)
      await waitFor(() => expect(MockWebSocket.inbox).not.toBe(oldInbox));
      const newInbox = MockWebSocket.inbox!; act(() => newInbox.mockOpen());
      vi.mocked(listChats).mockImplementationOnce(() => new Promise<R>((r) => { resolveNewer = r; }));
      emit(newInbox, { type: "chat_update", chatId: "c2", invalidate: true });
      await waitFor(() => expect(resolveNewer).toBeTruthy());
      resolveNewer(rows("NEWER"));
      await waitFor(() => expect(screen.getByText("NEWER")).toBeTruthy());
      resolveOlder(rows("OLDER"));
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByText("OLDER")).toBeNull();
      expect(screen.getByText("NEWER")).toBeTruthy();
    });
    it("a chat that vanishes from an applied list is purged from the conversation + member caches (not the open one)", async () => {
      const inbox = await mountReal();
      setScope("u1");
      conversationCache.put("c2", { messages: [msg({ id: "m9", body: "secret line", createdAt: 1 })], hasMore: false, fetchedAt: 1 }, getEpoch());
      expect(conversationCache.peek("c2")).toBeTruthy();
      H.chats = [dm()]; // c2 gone: we were removed
      inbox.mockEmit({ type: "chat_update", chatId: "c2", invalidate: true });
      await waitFor(() => expect(conversationCache.peek("c2")).toBeFalsy());
    });
    it("an unknown-chat delta forces exactly one fetch even inside the gap", async () => {
      const inbox = await mountReal();
      const base = calls();
      H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "old", lastActivity: 100 }), dm({ id: "c9", peerId: "u9", peerUsername: "zed", peerDisplayName: "Zed", lastMessage: "new chat", lastActivity: 5000 })];
      inbox.mockEmit({ type: "chat_update", chatId: "c9", preview: "new chat", at: 5000, senderId: "u9" }); // outside act(), like a real socket event
      await waitFor(() => expect(screen.getByText("Zed")).toBeTruthy());
      await new Promise((r) => setTimeout(r, 100));
      expect(calls() - base).toBe(1);
    });
    it("the 45 s poll is skipped while the inbox socket is open, and runs when it is not", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const inbox = await mountReal(false);
        const base = calls();
        act(() => { vi.advanceTimersByTime(46_000); });
        expect(calls() - base).toBe(0);
        act(() => inbox.mockDrop());
        act(() => { vi.advanceTimersByTime(46_000); });
        await waitFor(() => expect(calls() - base).toBe(1));
      } finally { vi.useRealTimers(); }
    });
  });

  describe("invalidation refetch coalescing", () => {
    type ListRes = Awaited<ReturnType<typeof listChats>>;
    const okList = (rows: ChatSummary[]): ListRes => ({ ok: true as const, status: 200, data: rows });
    function deferred() {
      let resolve!: (v: ListRes) => void;
      const promise = new Promise<ListRes>((r) => { resolve = r; });
      return { promise, resolve };
    }
    async function mountWithInbox(): Promise<MockWebSocket> {
      H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "old", lastActivity: 100 })];
      await mountOpen();
      await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
      const inbox = await waitFor(() => {
        const i = MockWebSocket.inbox;
        if (!i) throw new Error("inbox socket not opened");
        return i;
      });
      act(() => inbox.mockOpen());
      return inbox;
    }
    const invalidate = (ws: MockWebSocket) => emit(ws, { type: "chat_update", chatId: "c2", invalidate: true });
    const row = (preview: string) => dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: preview, lastActivity: 900 });

    it("a burst of invalidations runs one fetch in flight plus one trailing fetch", async () => {
      const inbox = await mountWithInbox();
      const mock = vi.mocked(listChats);
      const base = mock.mock.calls.length;
      const d1 = deferred(); const d2 = deferred();
      mock.mockImplementationOnce(() => d1.promise).mockImplementationOnce(() => d2.promise);
      for (let i = 0; i < 8; i++) invalidate(inbox);
      expect(mock.mock.calls.length - base).toBe(1); // only one concurrent listChats
      d1.resolve(okList([dm(), row("first")]));
      await waitFor(() => expect(mock.mock.calls.length - base).toBe(2)); // exactly one trailing call
      d2.resolve(okList([dm(), row("trailing")]));
      await waitFor(() => expect(screen.getByText("trailing")).toBeTruthy());
      expect(mock.mock.calls.length - base).toBe(2);
    });

    it("an older response that arrives after a newer one is never applied", async () => {
      const inbox = await mountWithInbox();
      const mock = vi.mocked(listChats);
      const older = deferred(); const newer = deferred();
      mock.mockImplementationOnce(() => older.promise); // slow, started first
      invalidate(inbox);
      mock.mockImplementationOnce(() => newer.promise); // the trailing fetch (never overlaps the slow one)
      invalidate(inbox);
      older.resolve(okList([dm(), row("OLDER")]));
      await waitFor(() => expect(screen.getByText("OLDER")).toBeTruthy());
      newer.resolve(okList([dm(), row("NEWER")]));
      await waitFor(() => expect(screen.getByText("NEWER")).toBeTruthy());
      expect(screen.queryByText("OLDER")).toBeNull(); // the newest applied last
    });

    it("a single failed background refetch keeps the list and raises no error banner", async () => {
      const inbox = await mountWithInbox();
      const mock = vi.mocked(listChats);
      const base = mock.mock.calls.length;
      mock.mockImplementationOnce(async () => ({ ok: false as const, error: { kind: "network" } }) as ListRes);
      invalidate(inbox);
      await waitFor(() => expect(mock.mock.calls.length - base).toBe(1));
      await new Promise((r) => setTimeout(r, 30));
      expect(screen.queryByText("couldn't refresh chats.")).toBeNull();
      expect(screen.getByText("Carol")).toBeTruthy(); // list still shown
    });
  });

  it("an inbox delta for a message sent by the caller themselves does NOT mark the chat as unread", async () => {
    H.chats = [
      dm(),
      dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "old", lastActivity: 100 }),
    ];
    H.history = { c1: [msg({ id: "m1", body: "hello there", createdAt: 1000 })] };
    await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const inbox = await waitFor(() => {
      const i = MockWebSocket.inbox;
      if (!i) throw new Error("inbox socket not opened");
      return i;
    });
    act(() => inbox.mockOpen());
    // Caller sends to c2 from another device (senderId is me: "u1")
    emit(inbox, { type: "chat_update", chatId: "c2", preview: "i sent this from phone", at: 6000, senderId: "u1" });
    await waitFor(() => expect(screen.getByText("i sent this from phone")).toBeTruthy());
    const carolRow = screen.getByText("Carol").closest(".mw-chatrow");
    expect(carolRow?.classList.contains("has-unread")).toBe(false);
    expect(carolRow?.querySelector(".mw-chatrow__unread")).toBeNull();
  });

  it("a live message in the OPEN chat refreshes that chat's sidebar preview (part A)", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    emit(ws, { type: "message", message: msg({ id: "m2", body: "fresh preview line", createdAt: 7000 }) });
    await waitFor(() => expect(within(logEl()).getByText("fresh preview line")).toBeTruthy());
    // The active chat's sidebar row preview reflects the new message.
    const previews = Array.from(document.querySelectorAll(".mw-chatrow__preview")).map((p) => p.textContent);
    expect(previews.some((t) => t?.includes("fresh preview line"))).toBe(true);
  });

  it("the inbox socket reconnects after an unexpected drop, and ignores non-delta frames", async () => {
    await mountOpen();
    const inbox = await waitFor(() => {
      const i = MockWebSocket.inbox;
      if (!i) throw new Error("inbox socket not opened");
      return i;
    });
    act(() => inbox.mockOpen());
    // A non-delta frame (e.g. the ready handshake) is a no-op — no throw, no sidebar change.
    emit(inbox, { type: "inbox_ready" });
    // An unexpected drop schedules a backoff reconnect → a fresh inbox socket appears.
    act(() => inbox.mockDrop());
    await waitFor(() => expect(MockWebSocket.inbox).not.toBe(inbox), { timeout: 2000 });
  });
});

describe("Chat island — logout wipes the in-memory store before the POST", () => {
  it("clearAll happens before fetch(logoutUrl) and broadcasts only the type", async () => {
    H.order = [];
    H.disableImpl = async () => {};
    const posted: unknown[] = [];
    vi.stubGlobal("BroadcastChannel", class { postMessage(m: unknown) { posted.push(m); } close() {} });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      H.order.push(conversationCache.peek("secret") ? "fetch:store-NOT-cleared" : `fetch:${url}`);
      return new Response("{}", { status: 200 });
    }));
    render(<ChatBoot />);
    await screen.findByLabelText("log out");
    conversationCache.put("secret", { messages: [], hasMore: false, fetchedAt: 1 }, getEpoch());
    expect(conversationCache.peek("secret")).toBeDefined();
    fireEvent.click(screen.getByLabelText("log out"));
    await waitFor(() => expect(H.order).toContain("fetch:/auth/logout"));
    expect(conversationCache.peek("secret")).toBeUndefined();
    expect(posted).toEqual([{ type: "logout" }]);
    vi.unstubAllGlobals();
    setScope("u1"); clearAll();
  });
});

describe("Chat island — logout drops the push subscription (cross-account privacy)", () => {
  async function logout(): Promise<void> {
    H.order = [];
    const fetchMock = vi.fn(async (url: string) => { H.order.push(`fetch:${url}`); return new Response("{}", { status: 200 }); });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatBoot />);
    fireEvent.click(await screen.findByLabelText("log out"));
    await waitFor(() => expect(H.order.some((o) => o === "fetch:/auth/logout")).toBe(true));
  }
  it("calls disablePush BEFORE the logout POST", async () => {
    H.disableImpl = async () => {};
    await logout();
    expect(H.order.indexOf("disablePush")).toBeGreaterThanOrEqual(0);
    expect(H.order.indexOf("disablePush")).toBeLessThan(H.order.indexOf("fetch:/auth/logout"));
    vi.unstubAllGlobals();
  });
  it("still logs out when disablePush fails", async () => {
    H.disableImpl = async () => { throw new Error("boom"); };
    await logout();
    expect(H.order).toContain("fetch:/auth/logout");
    vi.unstubAllGlobals();
  });
});

describe("Chat island — honest error states (no false empty)", () => {
  it("a failed sidebar poll keeps the previous chats and shows a subtle retry (not 'no chats yet')", async () => {
    render(<ChatBoot />);
    await screen.findByText("Bob");
    H.failChats = { kind: "network" };
    act(() => { window.dispatchEvent(new Event("focus")); });
    await screen.findByText("couldn't refresh chats.");
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(screen.queryByText("no chats yet")).toBeNull();
    // retry succeeds → the error clears
    H.failChats = null;
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await waitFor(() => expect(screen.queryByText("couldn't refresh chats.")).toBeNull());
    expect(screen.getByText("Bob")).toBeTruthy();
  });

  it("a failed FIRST list load shows 'couldn't load chats', never 'no chats yet'", async () => {
    H.failChats = { kind: "http", status: 500 };
    render(<ChatBoot />);
    await screen.findByText("couldn't load chats.");
    expect(screen.queryByText("no chats yet")).toBeNull();
  });

  it("a genuinely empty list still shows 'no chats yet'", async () => {
    H.chats = [];
    render(<ChatBoot />);
    await screen.findByText("no chats yet");
    expect(screen.queryByText(/couldn't/)).toBeNull();
  });

  it("failed history shows 'couldn't load messages' + retry (not 'no messages yet'); retry loads them", async () => {
    H.failHistory = { kind: "http", status: 500 };
    await mountOpen();
    await screen.findByText("couldn't load messages.");
    expect(screen.queryByText(/no messages yet/)).toBeNull();
    H.failHistory = null;
    fireEvent.click(within(document.querySelector(".mw-chat__log") as HTMLElement).getByRole("button", { name: "retry" }));
    await waitFor(() => expect(within(logEl()).getByText("hello there")).toBeTruthy());
    expect(screen.queryByText("couldn't load messages.")).toBeNull();
  });

  it("genuinely empty history still shows 'no messages yet'", async () => {
    H.history = { c1: [] };
    await mountOpen();
    await screen.findByText(/no messages yet/);
    expect(screen.queryByText("couldn't load messages.")).toBeNull();
  });
});

describe("Chat island — deep link survives a failed first list load", () => {
  it("applies ?chat= once the sidebar retry succeeds", async () => {
    H.failChats = { kind: "http", status: 500 };
    setUrl("/app?chat=c1");
    render(<ChatBoot />);
    await screen.findByText("couldn't load chats.");
    expect(MockWebSocket.room).toBeUndefined();
    H.failChats = null;
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await waitFor(() => expect(MockWebSocket.room).toBeTruthy());
    await waitFor(() => expect(within(logEl()).getByText("hello there")).toBeTruthy());
  });
});

describe("Chat island — history 403", () => {
  it("shows the no-longer-a-member copy and closes the chat (no retry row)", async () => {
    H.failHistory = { kind: "http", status: 403 };
    await mountOpen();
    await screen.findByText("you're no longer a member of this chat");
    expect(screen.queryByText("couldn't load messages.")).toBeNull();
  });
});

describe("Chat island — revoked purges the store", () => {
  it("a revoked frame purges the active chat from the cache, others stay", async () => {
    setScope("u1");
    const e = getEpoch();
    conversationCache.put("c1", { messages: [], hasMore: false, fetchedAt: 1 }, e);
    conversationCache.put("c9", { messages: [], hasMore: false, fetchedAt: 1 }, e);
    const ws = await mountOpen();
    expect(conversationCache.peek("c1")).toBeDefined(); // same-user mount keeps the cache
    open(ws); emit(ws, { type: "revoked" });
    await screen.findByText("you're no longer a member of this chat");
    expect(conversationCache.peek("c1")).toBeUndefined();
    expect(conversationCache.peek("c9")).toBeDefined();
    clearAll();
  });
});

describe("Chat island — a members 403 purges that chat", () => {
  it("a forbidden roster read purges the group from the cache; others stay", async () => {
    const { getMembers } = await import("../lib/chat");
    H.chats = [dm({ id: "c1", type: "group", name: "team", peerId: null, peerUsername: null, peerDisplayName: null })];
    vi.mocked(getMembers).mockImplementationOnce(async () => ({ ok: false as const, error: { kind: "http" as const, status: 403 } }) as never);
    setScope("u1");
    const e = getEpoch();
    conversationCache.put("c1", { messages: [], hasMore: false, fetchedAt: 1 }, e);
    conversationCache.put("c9", { messages: [], hasMore: false, fetchedAt: 1 }, e);
    await mountOpen();
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalled());
    await waitFor(() => expect(conversationCache.peek("c1")).toBeUndefined());
    expect(conversationCache.peek("c9")).toBeDefined();
    await screen.findByText("you're no longer a member of this chat"); // same as a revoke
    clearAll();
  });

  it("a 403 that lands after switching away purges the old chat but keeps the new one open", async () => {
    const { getMembers } = await import("../lib/chat");
    H.chats = [
      dm({ id: "c1", type: "group", name: "team", peerId: null, peerUsername: null, peerDisplayName: null }),
      dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "yo" }),
    ];
    H.history = { c1: [msg({ id: "m1", body: "team msg" })], c2: [msg({ id: "m2", chatId: "c2", body: "carol msg" })] };
    let release!: () => void;
    vi.mocked(getMembers).mockImplementationOnce(() => new Promise((r) => {
      release = () => r({ ok: false as const, error: { kind: "http" as const, status: 403 } } as never);
    }));
    setScope("u1");
    conversationCache.put("c1", { messages: [], hasMore: false, fetchedAt: 1 }, getEpoch());
    await mountOpen();
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalled());
    act(() => fireEvent.click(screen.getByText("Carol")));
    await screen.findByText("carol msg");
    await act(async () => { release(); });
    await waitFor(() => expect(conversationCache.peek("c1")).toBeUndefined());
    expect(screen.getByText("carol msg")).toBeTruthy(); // the chat they opened stays open
    expect(screen.queryByText("you're no longer a member of this chat")).toBeNull();
    clearAll();
  });
});

describe("Chat island — roster cache + role from the summary", () => {
  const grp = (over: Partial<ChatSummary> = {}) => dm({ id: "c1", type: "group", name: "team", peerId: null, peerUsername: null, peerDisplayName: null, ...over });
  const roster = [{ userId: "u1", username: "alice", displayName: "Alice", avatarUrl: null, role: "member" as const, joinedAt: 1 }];

  it("re-entering a group within the TTL makes no member request", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockClear();
    H.chats = [grp(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "yo" })];
    H.history = { c1: [msg({ id: "m1", body: "team msg" })], c2: [msg({ id: "m2", chatId: "c2", body: "carol msg" })] };
    H.members = { c1: roster };
    await mountOpen();
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(memberCache.get("c1")).toBeDefined());
    act(() => fireEvent.click(screen.getByText("Carol")));
    await screen.findByText("carol msg");
    act(() => fireEvent.click(screen.getByText("team")));
    await screen.findByText("team msg");
    expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1);
    clearAll();
  });

  it("a channel admin gets the composer from the summary while the roster is still loading; a member gets the note", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockImplementationOnce(() => new Promise(() => {}));
    H.chats = [grp({ type: "channel", myRole: "admin" })];
    await mountOpen();
    await waitFor(() => expect(document.querySelector("textarea")).toBeTruthy());
    expect(screen.queryByText(/only admins post/)).toBeNull();
    clearAll();
  });

  const bob = { userId: "u2", username: "bob", displayName: "Bob", avatarUrl: null, role: "member" as const, joinedAt: 1 };

  it("past the TTL with the chat open: names stay, one background revalidation, count follows a removal", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockClear();
    H.chats = [grp()];
    H.history = { c1: [msg({ id: "m1", senderId: "u2", body: "team msg" })] };
    H.members = { c1: [...roster, bob] };
    await mountOpen();
    await screen.findByText("2 members");
    expect(screen.getAllByText("Bob").length).toBeGreaterThan(0);
    const real = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + 6 * 60_000);
    H.members = { c1: roster }; // bob was removed meanwhile
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(screen.getAllByText("Bob").length).toBeGreaterThan(0); // never blank while revalidating
    await screen.findByText("1 member");
    expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(2);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(2); // fresh again: no more requests
    spy.mockRestore();
    clearAll();
  });

  it("a role change in a refreshed list drives the composer from the summary and revalidates the roster", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockClear();
    H.chats = [grp({ type: "channel", myRole: "member" })];
    H.members = { c1: roster }; // cached roster says member
    await mountOpen();
    await screen.findByText(/only admins post/);
    await waitFor(() => expect(memberCache.get("c1")).toBeDefined());
    expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1);
    H.chats = [grp({ type: "channel", myRole: "admin" })];
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(document.querySelector("textarea")).toBeTruthy()); // summary wins over the stale 'member' roster
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(2));
    H.chats = [grp({ type: "channel", myRole: "member" })]; // demoted
    act(() => { window.dispatchEvent(new Event("focus")); });
    await screen.findByText(/only admins post/);
    expect(document.querySelector("textarea")).toBeNull();
    clearAll();
  });

  it("a role change landing during the FIRST roster fetch retries once at once (no 'someone' for a minute)", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockClear();
    H.chats = [grp({ type: "channel", myRole: "member" })];
    H.members = { c1: roster };
    let release!: () => void;
    vi.mocked(getMembers).mockImplementationOnce(() => new Promise((r) => { release = () => r({ ok: true as const, status: 200, data: roster } as never); }));
    await mountOpen();
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1));
    H.chats = [grp({ type: "channel", myRole: "admin" })];
    act(() => { window.dispatchEvent(new Event("focus")); }); // markStale with no cached roster: only bumps the counter
    await waitFor(() => expect(document.querySelector("textarea")).toBeTruthy());
    await act(async () => { release(); }); // the first fetch is discarded...
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(2)); // ...and retried immediately
    await waitFor(() => expect(memberCache.get("c1")).toBeDefined());
    clearAll();
  });

  it("the roster retry backoff is wiped by clearAll (account switch)", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockClear();
    H.chats = [grp()];
    H.history = { c1: [msg({ id: "m1", senderId: "u1", body: "team msg" })] };
    vi.mocked(getMembers).mockImplementationOnce(async () => ({ ok: false as const, error: { kind: "network" as const } } as never));
    await mountOpen();
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1));
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1); // backing off
    clearAll(); setScope("u1");
    H.members = { c1: roster };
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(2)); // backoff gone with the account
    clearAll();
  });

  it("no roster retry for a chat that left the list meanwhile (no roster returns for a purged chat)", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockClear();
    const other = dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "yo" });
    H.chats = [grp(), other];
    H.members = { c1: roster };
    let release!: () => void;
    vi.mocked(getMembers).mockImplementationOnce(() => new Promise((r) => { release = () => r({ ok: true as const, status: 200, data: roster } as never); }));
    await mountOpen();
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1));
    memberCache.invalidate("c1"); // purge == invalidate: bumps the counter
    H.chats = [other];
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(screen.queryByText("team")).toBeNull());
    await act(async () => { release(); });
    await act(async () => { await Promise.resolve(); });
    expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1);
    expect(memberCache.get("c1")).toBeUndefined();
    clearAll();
  });

  it("a roster failure that lands AFTER clearAll/account switch writes no backoff", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockClear();
    H.chats = [grp()];
    H.history = { c1: [msg({ id: "m1", senderId: "u1", body: "team msg" })] };
    let fail!: () => void;
    vi.mocked(getMembers).mockImplementationOnce(() => new Promise((r) => { fail = () => r({ ok: false as const, error: { kind: "network" as const } } as never); }));
    await mountOpen();
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(1));
    clearAll(); setScope("u1"); // the in-flight fetch now belongs to a dead epoch
    await act(async () => { fail(); });
    H.members = { c1: roster };
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(vi.mocked(getMembers)).toHaveBeenCalledTimes(2)); // not held back by the dead epoch's backoff
    clearAll();
  });

  const staleNow = () => { const real = Date.now; return vi.spyOn(Date, "now").mockImplementation(() => real() + 6 * 60_000); };
  const setVis = (v: "visible" | "hidden") => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
  const mountGroupWithBob = async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockClear();
    H.chats = [grp()];
    H.history = { c1: [msg({ id: "m1", senderId: "u2", body: "team msg" })] };
    H.members = { c1: [...roster, bob] };
    await mountOpen();
    await screen.findByText("2 members");
    return vi.mocked(getMembers);
  };

  it("a drawer change keeps the names on screen while the roster refetches, then replaces them", async () => {
    const gm = await mountGroupWithBob();
    let release!: (v: unknown) => void;
    gm.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
    act(() => fireEvent.click(screen.getByLabelText("group members")));
    const changed = await screen.findByText("drawer-changed");
    act(() => fireEvent.click(changed));
    await waitFor(() => expect(gm).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText("Bob").length).toBeGreaterThan(0); // not blanked to the placeholder
    expect(screen.queryByText("someone")).toBeNull();
    await act(async () => { release({ ok: true, status: 200, data: [...roster, { ...bob, displayName: "Robert" }] }); });
    await waitFor(() => expect(screen.getAllByText("Robert").length).toBeGreaterThan(0));
    clearAll();
  });

  it("a hidden tab never revalidates; returning to visible does, once, with no overlapping requests", async () => {
    const gm = await mountGroupWithBob();
    const spy = staleNow();
    setVis("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(gm).toHaveBeenCalledTimes(1);
    setVis("visible");
    gm.mockImplementationOnce(() => new Promise(() => {}) as never); // stays in flight
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(gm).toHaveBeenCalledTimes(2);
    spy.mockRestore(); clearAll();
  });

  it("a failing revalidation backs off: the next ticks inside the backoff make no request", async () => {
    const gm = await mountGroupWithBob();
    const spy = staleNow();
    gm.mockImplementationOnce(async () => ({ ok: false as const, error: { kind: "network" as const } }) as never);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(gm).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(gm).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText("Bob").length).toBeGreaterThan(0); // still showing the last roster
    spy.mockRestore(); clearAll();
  });

  it("a channel member sees the read-only note with no roster", async () => {
    const { getMembers } = await import("../lib/chat");
    vi.mocked(getMembers).mockImplementationOnce(() => new Promise(() => {}));
    H.chats = [grp({ type: "channel", myRole: "member" })];
    await mountOpen();
    await screen.findByText(/only admins post/);
    expect(document.querySelector("textarea")).toBeNull();
    clearAll();
  });
});

describe("Chat island — one session source (real Chat under AppShell)", () => {
  it("boot makes exactly one session read and one chats read (no second fetch in Chat)", async () => {
    const { getSession } = await import("../lib/meowsengerApi");
    vi.mocked(getSession).mockClear();
    vi.mocked(listChats).mockClear();
    setUrl("/app?chat=c1");
    render(<AppShell base="" />);
    await waitFor(() => expect(MockWebSocket.room).toBeTruthy());
    await waitFor(() => expect(within(logEl()).getByText("hello there")).toBeTruthy());
    expect(vi.mocked(getSession)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(listChats)).toHaveBeenCalledTimes(1);
    // the signed-in user reached the sidebar dock from that single read
    expect(screen.getByText("@alice")).toBeTruthy();
  });

  // PR-3 contract (replaces PR-2's "disabled until ready"): the textarea is NEVER disabled.
  // Typing before the socket opens queues the message in memory instead of locking the box.
  it("the composer is never disabled: typing while the socket is CONNECTING keeps working and queues (then flushes on open)", async () => {
    const ws = await mountOpen(); // still CONNECTING
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const input = screen.getByLabelText("message") as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: "typed early" } });
    expect(input.value).toBe("typed early"); // not wiped
    expect(input.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await waitFor(() => expect(input.value).toBe("")); // cleared: queued counts as accepted
    expect(within(logEl()).getByText("typed early")).toBeTruthy();
    expect(within(logEl()).getByText("not sent yet · sends when you're back online (kept only while this tab is open)")).toBeTruthy();
    expect(ws.sentFrames().some((f) => f.type === "send")).toBe(false);
    open(ws);
    await waitFor(() => expect(ws.sentFrames().some((f) => f.type === "send" && f.body === "typed early")).toBe(true));
    expect(screen.queryByText("not sent yet · sends when you're back online (kept only while this tab is open)")).toBeNull();
    expect(within(logEl()).getByText("sending…")).toBeTruthy();
    expect(input.disabled).toBe(false);
  });

  it("a fast DEVICE clock cannot make real server deltas look stale: optimistic send, then a peer delta with the server `at` still applies", async () => {
    const serverNow = Date.now();
    const ws = await mountOpen();
    open(ws);
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    const inbox = await waitFor(() => { const i = MockWebSocket.inbox; if (!i) throw new Error("inbox socket not opened"); return i; });
    act(() => inbox.mockOpen());
    const spy = vi.spyOn(Date, "now").mockImplementation(() => serverNow + 60_000); // phone clock 60 s fast
    try {
      fireEvent.change(screen.getByLabelText("message"), { target: { value: "from my fast phone" } });
      fireEvent.click(screen.getByRole("button", { name: "send" }));
      await waitFor(() => expect(within(logEl()).getByText("from my fast phone")).toBeTruthy());
    } finally { spy.mockRestore(); }
    emit(inbox, { type: "chat_update", chatId: "c1", preview: "peer reply", at: serverNow + 1000, senderId: "u2" });
    await waitFor(() => expect(screen.getByText("peer reply")).toBeTruthy());
  });

  it("IME: Enter while composing (isComposing, or keyCode 229) does not send; a plain Enter does", async () => {
    const ws = await mountOpen();
    open(ws);
    const input = screen.getByLabelText("message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "こんにちは" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(ws.sentFrames().some((f) => f.type === "send")).toBe(false);
    expect(input.value).toBe("こんにちは");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true }); // newline, not send
    expect(ws.sentFrames().some((f) => f.type === "send")).toBe(false);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(ws.sentFrames().some((f) => f.type === "send" && f.body === "こんにちは")).toBe(true));
  });

  it("IME: Enter while composing does not save the inline editor either", async () => {
    H.history = { c1: [msg({ id: "m1", senderId: "u1", body: "mine", createdAt: Date.now() - 1000 })] };
    const ws = await mountOpen();
    open(ws);
    await waitFor(() => expect(within(logEl()).getByText("mine")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "edit" }));
    const box = await screen.findByLabelText("edit message") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "mine!" } });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(ws.sentFrames().some((f) => f.type === "edit")).toBe(false);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(ws.sentFrames().some((f) => f.type === "edit" && f.body === "mine!")).toBe(true));
  });

  it("saving an unchanged edit closes the editor as a no-op (nothing sent, not 'rejected')", async () => {
    H.history = { c1: [msg({ id: "m1", senderId: "u1", body: "mine", createdAt: Date.now() - 1000 })] };
    const ws = await mountOpen();
    open(ws);
    await waitFor(() => expect(within(logEl()).getByText("mine")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "edit" }));
    const box = await screen.findByLabelText("edit message") as HTMLTextAreaElement;
    fireEvent.keyDown(box, { key: "Enter" }); // text untouched
    await waitFor(() => expect(screen.queryByLabelText("edit message")).toBeNull());
    expect(ws.sentFrames().some((f) => f.type === "edit")).toBe(false);
  });

  it("caps the composer at 4000 characters with a counter that appears near the limit", async () => {
    await mountOpen();
    const input = screen.getByLabelText("message") as HTMLTextAreaElement;
    expect(input.maxLength).toBe(4000);
    expect(document.querySelector(".mw-composer__count")).toBeNull();
    fireEvent.change(input, { target: { value: "x".repeat(3700) } });
    expect(document.querySelector(".mw-composer__count")?.textContent).toBe("3700 / 4000");
    expect(document.querySelector(".mw-composer .mw-sr-only[aria-live=\"polite\"]")?.textContent).toBe("400 characters left or fewer");
  });
});

describe("Chat island — session ended (real Chat under AppShell)", () => {
  async function mountShell(): Promise<MockWebSocket> {
    setUrl("/app?chat=c1");
    render(<AppShell base="" />);
    await waitFor(() => expect(MockWebSocket.room).toBeTruthy());
    await waitFor(() => expect(within(logEl()).getByText("hello there")).toBeTruthy());
    return MockWebSocket.room;
  }

  it("a 401 from a poll swaps in the banner, hands back the draft with a working copy, and drops other content", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const ws = await mountShell();
    open(ws);
    const input = screen.getByLabelText("message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "my unsent thought" } });
    H.failChats = { kind: "unauthorized", status: 401 };
    act(() => { window.dispatchEvent(new Event("focus")); });
    await screen.findByText(/your session ended/);
    // other chat content is gone from the DOM
    expect(screen.queryByText("hello there")).toBeNull();
    expect(document.body.textContent).not.toContain("hello there");
    expect(document.body.textContent).not.toContain("Bob");
    // the draft is shown read-only, flagged as not sent, with copy
    const box = screen.getByLabelText(/your unsent message/) as HTMLTextAreaElement;
    expect(box.value).toBe("my unsent thought");
    expect(box.readOnly).toBe(true);
    expect(screen.queryByText(/may not have been sent/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("my unsent thought"));
    await screen.findByText("copied");
    // never persisted
    expect(JSON.stringify({ ...localStorage })).not.toContain("my unsent thought");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("my unsent thought");
  });

  it("a send still pending at 401 shows the 'may not have been sent' warning (no draft box when empty)", async () => {
    const ws = await mountShell();
    open(ws);
    const input = screen.getByLabelText("message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "in flight" } });
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await waitFor(() => expect(document.querySelector(".is-pending")).toBeTruthy());
    H.failChats = { kind: "unauthorized", status: 401 };
    act(() => { window.dispatchEvent(new Event("focus")); });
    await screen.findByText(/a message may not have been sent/);
    expect(screen.queryByLabelText(/your unsent message/)).toBeNull();
    expect(document.body.textContent).not.toContain("in flight");
    expect(document.activeElement?.textContent).toBe("sign in");
  });

  it("a queued (never flushed) send at 401 also shows the 'may not have been sent' warning", async () => {
    await mountShell(); // socket still CONNECTING
    const input = screen.getByLabelText("message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "queued secret" } });
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await waitFor(() => expect(screen.getByText("not sent yet · sends when you're back online (kept only while this tab is open)")).toBeTruthy());
    H.failChats = { kind: "unauthorized", status: 401 };
    act(() => { window.dispatchEvent(new Event("focus")); });
    await screen.findByText(/a message may not have been sent/);
    expect(document.body.textContent).not.toContain("queued secret");
  });

  it("a 401 from the history read also ends the session and clears the rendered messages", async () => {
    const ws = await mountShell();
    open(ws);
    H.failHistory = { kind: "unauthorized", status: 401 };
    // switch to a fresh load of history via the retry path: jump-to-latest is not
    // reachable here, so reload the chat selection by remounting through the sidebar.
    H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol" })];
    H.history = { ...H.history, c2: [] };
    act(() => { window.dispatchEvent(new Event("focus")); });
    fireEvent.click(await screen.findByText("Carol"));
    await screen.findByText(/your session ended/);
    expect(document.body.textContent).not.toContain("hello there");
  });
});

describe("Chat island — phone Back navigation", () => {
  const mm = window.matchMedia;
  const mobile = (on: boolean) => { window.matchMedia = ((q: string) => ({ matches: on && q.includes("max-width"), media: q, addEventListener() {}, removeEventListener() {} })) as never; };
  const popTo = (path: string) => { window.history.replaceState({}, "", path); act(() => { window.dispatchEvent(new PopStateEvent("popstate")); }); };
  const shell = () => document.querySelector(".mw-chat") as HTMLElement;
  afterEach(() => { window.matchMedia = mm; vi.restoreAllMocks(); });

  it("phone: opening a chat pushes ONE entry; popstate returns to the list; forward reopens", async () => {
    mobile(true);
    render(<ChatBoot />);
    const push = vi.spyOn(window.history, "pushState");
    fireEvent.click(await screen.findByRole("button", { name: /bob/i }));
    await waitFor(() => expect(shell().dataset.open).toBe("1"));
    expect(push).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?chat=c1");
    popTo("/app"); // phone Back
    await waitFor(() => expect(shell().dataset.open).toBe("0"));
    expect(push).toHaveBeenCalledTimes(1); // no push loop
    popTo("/app?chat=c1"); // Forward
    await waitFor(() => expect(shell().dataset.open).toBe("1"));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("phone: restores the list scroll when Back shows the list again", async () => {
    mobile(true);
    render(<ChatBoot />);
    const list = () => document.querySelector(".mw-chat__list") as HTMLElement;
    await screen.findByRole("button", { name: /bob/i });
    list().scrollTop = 120;
    fireEvent.click(screen.getByRole("button", { name: /bob/i }));
    await waitFor(() => expect(shell().dataset.open).toBe("1"));
    list().scrollTop = 0; // display:none resets it in a real browser
    popTo("/app");
    await waitFor(() => expect(list().scrollTop).toBe(120));
  });

  it("desktop keeps replaceState (no history entry per chat)", async () => {
    mobile(false);
    render(<ChatBoot />);
    const push = vi.spyOn(window.history, "pushState");
    fireEvent.click(await screen.findByRole("button", { name: /bob/i }));
    await waitFor(() => expect(window.location.search).toBe("?chat=c1"));
    expect(push).not.toHaveBeenCalled();
  });

  it("phone deep link does not push (Back would re-open it: a trap)", async () => {
    mobile(true);
    const push = vi.spyOn(window.history, "pushState");
    await mountOpen();
    expect(push).not.toHaveBeenCalled();
  });

  it("phone deep link with ?m= (and with a slug) does not push: close stays in one entry", async () => {
    mobile(true);
    const push = vi.spyOn(window.history, "pushState");
    const back = vi.spyOn(window.history, "back");
    setUrl("/app?chat=c1&m=m1");
    render(<ChatBoot />);
    await waitFor(() => expect(shell().dataset.open).toBe("1"));
    await waitFor(() => expect(window.location.search).toBe("?chat=c1"));
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "back to chats" }));
    await waitFor(() => expect(shell().dataset.open).toBe("0"));
    expect(back).not.toHaveBeenCalled();
    cleanup();
    vi.mocked(resolveChat).mockResolvedValueOnce({ id: "c1", isMember: true } as never);
    setUrl("/app?chat=bobslug");
    render(<ChatBoot />);
    await waitFor(() => expect(shell().dataset.open).toBe("1"));
    await waitFor(() => expect(window.location.search).toBe("?chat=c1"));
    expect(push).not.toHaveBeenCalled();
  });

  it("popstate to a chat no longer in the list shows the list and loads nothing for it", async () => {
    mobile(true);
    render(<ChatBoot />);
    fireEvent.click(await screen.findByRole("button", { name: /bob/i }));
    await waitFor(() => expect(shell().dataset.open).toBe("1"));
    const list = () => document.querySelector(".mw-chat__list") as HTMLElement;
    popTo("/app");
    await waitFor(() => expect(shell().dataset.open).toBe("0"));
    list().scrollTop = 77;
    vi.mocked(loadHistory).mockClear();
    popTo("/app?chat=ghost"); // Forward to a purged chat
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(shell().dataset.open).toBe("0");
    expect(vi.mocked(loadHistory).mock.calls.some((c) => c[1] === "ghost")).toBe(false);
  });

  it("a double tap on back pops history once", async () => {
    mobile(true);
    render(<ChatBoot />);
    fireEvent.click(await screen.findByRole("button", { name: /bob/i }));
    await waitFor(() => expect(shell().dataset.open).toBe("1"));
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const btn = screen.getByRole("button", { name: "back to chats" });
    fireEvent.click(btn); fireEvent.click(btn);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("a revoke closes the chat at once, pops the pushed entry, and the later popstate reopens nothing", async () => {
    mobile(true);
    render(<ChatBoot />);
    fireEvent.click(await screen.findByRole("button", { name: /bob/i }));
    await waitFor(() => expect(MockWebSocket.room).toBeTruthy());
    const ws = MockWebSocket.room;
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    open(ws); emit(ws, { type: "revoked" });
    await waitFor(() => expect(shell().dataset.open).toBe("0"));
    expect(back).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?chat=c1"); // the marked entry is left alone until the pop
    popTo("/app");
    expect(shell().dataset.open).toBe("0");
  });

  it("resizing past the breakpoint with a marked entry open: close still pops it, no stray entry", async () => {
    mobile(true);
    render(<ChatBoot />);
    fireEvent.click(await screen.findByRole("button", { name: /bob/i }));
    await waitFor(() => expect(shell().dataset.open).toBe("1"));
    mobile(false);
    const push = vi.spyOn(window.history, "pushState");
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: "back to chats" }));
    expect(back).toHaveBeenCalledTimes(1);
    popTo("/app");
    expect(shell().dataset.open).toBe("0");
    expect(push).not.toHaveBeenCalled();
  });
});

describe("Chat island — new-messages pill + switch fade (PR-17b)", () => {
  const mm = window.matchMedia;
  afterEach(() => {
    window.matchMedia = mm; vi.restoreAllMocks(); vi.useRealTimers();
    delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
  });
  /** Make the log look scrolled `up` px from the tail; counts scrollTop WRITES. */
  function scrolledUp(up: number) {
    const el = logEl();
    let top = 1000 - 400 - up;
    const writes = vi.fn();
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { writes(v); top = v; } });
    const scrollTo = vi.fn();
    (el as unknown as { scrollTo: unknown }).scrollTo = scrollTo;
    act(() => { fireEvent.scroll(el); });
    return { writes, scrollTo, silent: (u: number) => { top = 600 - u; }, at: (u: number) => { top = 600 - u; act(() => { fireEvent.scroll(el); }); } };
  }
  let liveT = 2000; // strictly increasing, so a second ack is never hidden by the createdAt dedup
  const live = (ws: MockWebSocket, id: string) => emit(ws, { type: "message", message: msg({ id, senderId: "u2", body: `line ${id}`, createdAt: ++liveT }) });

  it("no pill at the bottom; scrolled up it counts live messages from others, never writes scrollTop, and activating scrolls once", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    live(ws, "a1");
    await waitFor(() => expect(within(logEl()).getByText("line a1")).toBeTruthy());
    expect(screen.queryByText(/new message/)).toBeNull();
    const s = scrolledUp(300);
    s.writes.mockClear();
    live(ws, "a2"); live(ws, "a3");
    const pill = await screen.findByRole("button", { name: /2 new messages/ });
    expect(s.writes).not.toHaveBeenCalled(); // the reader is never teleported
    act(() => fireEvent.click(pill));
    expect(s.scrollTo).toHaveBeenCalledTimes(1);
    expect(s.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: "smooth" });
    expect(screen.queryByText(/new message/)).toBeNull();
  });

  it("reduced motion scrolls instantly; reaching the bottom hides the pill", async () => {
    window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} })) as never;
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    const s = scrolledUp(300);
    live(ws, "b1");
    const pill = await screen.findByRole("button", { name: /1 new message/ });
    s.at(0); // user scrolls to the tail themselves
    await waitFor(() => expect(screen.queryByText(/new message/)).toBeNull());
    live(ws, "b2"); // at the bottom again: no pill
    expect(screen.queryByText(/new message/)).toBeNull();
    s.at(300); live(ws, "b3");
    const pill2 = await screen.findByRole("button", { name: /1 new message/ });
    act(() => fireEvent.click(pill2));
    expect(s.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: "auto" });
    void pill;
  });

  it("a chat switch clears the pill and fades the log 120 ms; reduced motion => no animation", async () => {
    H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "yo" })];
    H.history = { c1: [msg()], c2: [msg({ id: "n1", chatId: "c2", senderId: "u3", body: "carol says hi", createdAt: 1500 })] };
    const anim = vi.fn();
    (HTMLElement.prototype as unknown as { animate: unknown }).animate = anim;
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    anim.mockClear();
    scrolledUp(300); live(ws, "c1x");
    await screen.findByRole("button", { name: /1 new message/ });
    act(() => fireEvent.click(screen.getByText("Carol")));
    await waitFor(() => expect(screen.getByText("carol says hi")).toBeTruthy());
    expect(screen.queryByText(/new message/)).toBeNull();
    expect(anim).toHaveBeenCalledTimes(1);
    expect(anim.mock.calls[0][0]).toEqual([{ opacity: 0.3 }, { opacity: 1 }]);
    expect(anim.mock.calls[0][1]).toMatchObject({ duration: 120 });
    // back to c1 under reduced motion: no further animation
    window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} })) as never;
    act(() => fireEvent.click(screen.getByText("Bob")));
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    expect(anim).toHaveBeenCalledTimes(1);
  });

  it("keyboard activation keeps focus on the log (not <body>); the accessible name omits the arrow", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    scrolledUp(300); live(ws, "f1");
    const pill = await screen.findByRole("button", { name: "1 new message" });
    pill.focus();
    act(() => fireEvent.click(pill)); // Enter/Space on a <button> dispatch click
    expect(screen.queryByText(/new message/)).toBeNull();
    expect(document.activeElement).toBe(logEl());
    expect(document.activeElement).not.toBe(screen.getByLabelText("message")); // never the textarea (touch keyboard)
  });

  it("mid-flight smooth scroll to the tail: a message arriving does not re-bump the count", async () => {
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
    open(ws);
    const s = scrolledUp(300); live(ws, "g1");
    const pill = await screen.findByRole("button", { name: /1 new message/ });
    act(() => fireEvent.click(pill));
    s.at(200); // an intermediate frame of the smooth scroll: still far from the tail
    live(ws, "g2");
    expect(screen.queryByText(/new message/)).toBeNull();
  });

  it("entering a detached window (jump to a reply target) clears a stale pill count", async () => {
    H.history = { c1: [msg({ id: "m50", body: "recent tail", createdAt: 5000 }), msg({ id: "m51", body: "re: old", createdAt: 5100, replyTo: { id: "mOld", senderId: "u2", body: "quoted old" } })] };
    H.around = { found: true, messages: [msg({ id: "mOld", body: "way back when", createdAt: 100 })], hasOlder: false, hasNewer: true };
    const ws = await mountOpen();
    await waitFor(() => expect(screen.getByText("re: old")).toBeTruthy());
    open(ws);
    scrolledUp(300); live(ws, "h1");
    await screen.findByRole("button", { name: /1 new message/ });
    act(() => fireEvent.click(screen.getByText("quoted old")));
    await waitFor(() => expect(screen.getByLabelText("jump to latest messages")).toBeTruthy());
    expect(screen.queryByText(/new message/)).toBeNull();
    H.around = null;
    act(() => fireEvent.click(screen.getByLabelText("jump to latest messages")));
    await waitFor(() => expect(screen.queryByLabelText("jump to latest messages")).toBeNull());
    expect(screen.queryByText(/new message/)).toBeNull(); // not resurrected with the old count
  });

  describe("scrollToTail window (smooth scroll in flight)", () => {
    const fake = () => vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "performance"] });
    const reads = (ws: MockWebSocket) => ws.sentFrames().filter((f) => f.type === "read").length;
    /** Pill up with 300px of real distance, fake timers on, pill activated (scrollTo is a stub: distance never shrinks). */
    async function armed() {
      const ws = await mountOpen();
      await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
      open(ws);
      const s = scrolledUp(300); live(ws, "w1");
      const pill = await screen.findByRole("button", { name: /1 new message/ });
      fake();
      act(() => fireEvent.click(pill));
      return { ws, s };
    }

    it.each([
      ["wheel", (l: HTMLElement) => fireEvent.wheel(l)],
      ["touchstart", (l: HTMLElement) => fireEvent.touchStart(l)],
      ["keydown", (l: HTMLElement) => fireEvent.keyDown(l, { key: "ArrowUp" })],
    ])("user %s inside the window ends it: a live message is counted, never pinned", async (_n, input) => {
      const { ws, s } = await armed();
      act(() => { input(logEl()); });
      s.writes.mockClear();
      live(ws, "w2");
      await screen.findByRole("button", { name: "1 new message" });
      expect(s.writes).not.toHaveBeenCalled();
    });

    it("a frame that moves scrollTop UP inside the window ends it", async () => {
      const { ws, s } = await armed();
      s.at(200); s.at(260); // forward frame then a flick back up
      s.writes.mockClear();
      live(ws, "w2");
      await screen.findByRole("button", { name: "1 new message" });
      expect(s.writes).not.toHaveBeenCalled();
    });

    it.each([["scrollend", () => fireEvent(logEl(), new Event("scrollend"))], ["the timer fallback", () => vi.advanceTimersByTime(1000)]])(
      "window ending by %s recomputes atBottom from the REAL distance (no stale true)", async (_n, end) => {
        const { ws } = await armed();
        act(() => { end(); });
        live(ws, "w2");
        await screen.findByRole("button", { name: "1 new message" });
      });

    it("reaching the real bottom ends the window and acks the read once", async () => {
      const { ws, s } = await armed();
      const before = reads(ws);
      s.at(0); // target reached: the one unseen message (w1) is acked now, exactly once
      expect(reads(ws) - before).toBe(1);
      expect(ws.sentFrames().filter((f) => f.type === "read").pop()!.upTo).toBe(liveT);
      live(ws, "w2"); // at the bottom: seen at once, not counted
      expect(screen.queryByText(/new message/)).toBeNull();
      s.at(250); // user scrolls up again after arrival: must be honoured immediately
      live(ws, "w3");
      await screen.findByRole("button", { name: "1 new message" });
      expect(reads(ws) - before).toBe(2); // w1 on settle + w2 live at the bottom; w3 (scrolled up) is NOT acked
    });

    it("scrollend with the tail really reached (no scroll event fired) acks the unseen message exactly once", async () => {
      const { ws, s } = await armed();
      const before = reads(ws);
      s.silent(0);
      act(() => { fireEvent(logEl(), new Event("scrollend")); });
      expect(reads(ws) - before).toBe(1);
    });

    it("reduced motion: nothing scrolled (content now fits) still acks once", async () => {
      window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} })) as never;
      const ws = await mountOpen();
      await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
      open(ws);
      const s = scrolledUp(300); live(ws, "r1");
      const pill = await screen.findByRole("button", { name: /1 new message/ });
      const before = reads(ws);
      s.silent(0); // content shrank to fit: no scroll event will follow
      act(() => fireEvent.click(pill));
      expect(reads(ws) - before).toBe(1);
    });

    it("older page still loading + pill tapped + message mid-flight: nothing is acked unseen and the pill stays", async () => {
      H.history = { c1: Array.from({ length: 50 }, (_, i) => msg({ id: `h${i + 1}`, body: `row ${i + 1}`, createdAt: 1000 + i })) };
      H.older = [msg({ id: "old1", senderId: "u2", body: "older peer line", createdAt: 900 })];
      let release!: () => void;
      H.olderGate = new Promise<void>((r) => { release = r; });
      const ws = await mountOpen();
      await waitFor(() => expect(within(logEl()).getByText("row 50")).toBeTruthy());
      open(ws);
      act(() => { fireEvent.scroll(logEl()); }); // at the top: the older fetch starts and stays pending
      const s = scrolledUp(300); live(ws, "p1");
      const pill = await screen.findByRole("button", { name: /1 new message/ });
      const before = reads(ws);
      act(() => fireEvent.click(pill));
      live(ws, "p2");
      expect(s.scrollTo).not.toHaveBeenCalled(); // no tail scroll to be cancelled by the prepend restore
      expect(await screen.findByRole("button", { name: "2 new messages" })).toBeTruthy(); // indicator kept, count not lost
      expect(reads(ws) - before).toBe(0); // nothing acked unseen
      await act(async () => { release(); });
      await waitFor(() => expect(within(logEl()).getByText("older peer line")).toBeTruthy());
    });

    /** 50 rows at the top with an older page pending behind a gate; scrolled up 300px with a pill. */
    async function pendingOlderWithPill() {
      H.history = { c1: Array.from({ length: 50 }, (_, i) => msg({ id: `h${i + 1}`, body: `row ${i + 1}`, createdAt: 1000 + i })) };
      H.older = [msg({ id: "old1", senderId: "u2", body: "older peer line", createdAt: 900 })];
      let release!: () => void;
      H.olderGate = new Promise<void>((r) => { release = r; });
      const ws = await mountOpen();
      await waitFor(() => expect(within(logEl()).getByText("row 50")).toBeTruthy());
      open(ws);
      act(() => { fireEvent.scroll(logEl()); });
      const s = scrolledUp(300); live(ws, "p1");
      const pill = await screen.findByRole("button", { name: /1 new message/ });
      return { ws, s, pill, release };
    }

    it("pill tapped while an older page loads: the tail scroll runs once the prepend settles", async () => {
      const { s, pill, release } = await pendingOlderWithPill();
      act(() => fireEvent.click(pill));
      expect(s.scrollTo).not.toHaveBeenCalled();
      await act(async () => { release(); });
      await waitFor(() => expect(s.scrollTo).toHaveBeenCalledTimes(1));
      expect(s.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1000 }));
      await waitFor(() => expect(screen.queryByText(/new message/)).toBeNull()); // the replay clears the count (not the tap)
      expect(document.activeElement).toBe(logEl());
    });

    it("pill tapped while an older page loads, then the reader scrolls: no deferred tail scroll", async () => {
      const { s, pill, release } = await pendingOlderWithPill();
      act(() => fireEvent.click(pill));
      act(() => { fireEvent.wheel(logEl()); });
      await act(async () => { release(); });
      await waitFor(() => expect(within(logEl()).getByText("older peer line")).toBeTruthy());
      expect(s.scrollTo).not.toHaveBeenCalled();
    });

    describe("loadOlder vs the tail window", () => {
      async function topWindow() {
        H.history = { c1: Array.from({ length: 50 }, (_, i) => msg({ id: `h${i + 1}`, body: `row ${i + 1}`, createdAt: 1000 + i })) };
        H.older = [msg({ id: "old1", senderId: "u2", body: "older peer line", createdAt: 900 })];
        const ws = await mountOpen();
        await waitFor(() => expect(within(logEl()).getByText("row 50")).toBeTruthy());
        open(ws);
        const s = scrolledUp(300); live(ws, "t1"); // scrollTop 300: no older fetch yet
        const pill = await screen.findByRole("button", { name: /1 new message/ });
        s.silent(560); // scrollTop 40 (near the top) without an event: the next frame does not move up
        fake();
        act(() => fireEvent.click(pill)); // tail window open
        act(() => { fireEvent.scroll(logEl()); }); // near the top while the window is open
        return { s };
      }
      const olderShown = () => within(logEl()).queryByText("older peer line");

      it("refuses to start while the tail window is open", async () => {
        await topWindow();
        await act(async () => { await Promise.resolve(); });
        expect(olderShown()).toBeNull();
      });

      it("retries on the next scroll event near the top once the window has ended", async () => {
        const { s } = await topWindow();
        s.silent(500); // scrollTop 100: the window ends here without a load (>= 60)
        act(() => { fireEvent(logEl(), new Event("scrollend")); });
        await act(async () => { await Promise.resolve(); });
        expect(olderShown()).toBeNull();
        s.at(560); // scrollTop 40: loads now
        await waitFor(() => expect(olderShown()).toBeTruthy());
      });

      it("endTail loads the older page itself when it ends the window near the top", async () => {
        await topWindow();
        act(() => { fireEvent.wheel(logEl()); }); // user input ends the window at scrollTop 40
        await waitFor(() => expect(olderShown()).toBeTruthy());
      });
    });

    it("a chat switch inside the window does not leak it: the new chat is not forced to bottom and not acked", async () => {
      H.chats = [dm(), dm({ id: "c2", peerId: "u3", peerUsername: "carol", peerDisplayName: "Carol", lastMessage: "yo" })];
      H.history = { c1: [msg()], c2: [msg({ id: "n1", chatId: "c2", senderId: "u3", body: "carol says hi", createdAt: 1500 })] };
      const ws = await mountOpen();
      await waitFor(() => expect(screen.getByText("hello there")).toBeTruthy());
      open(ws);
      const s = scrolledUp(300); live(ws, "w1");
      const pill = await screen.findByRole("button", { name: /1 new message/ });
      fake();
      act(() => fireEvent.click(pill));
      act(() => fireEvent.click(screen.getByText("Carol")));
      await waitFor(() => expect(screen.getByText("carol says hi")).toBeTruthy());
      const ws2 = MockWebSocket.room;
      open(ws2);
      const before = reads(ws2);
      s.at(300 - 0); // first real frame of the new chat, still inside 600 ms: 300px from the tail
      emit(ws2, { type: "message", message: msg({ id: "z1", chatId: "c2", senderId: "u3", body: "carol again", createdAt: 3000 }) });
      await screen.findByRole("button", { name: "1 new message" });
      expect(reads(ws2) - before).toBe(0);
    });
  });
});
