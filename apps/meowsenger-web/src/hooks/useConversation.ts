import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { loadHistory, loadHistoryAround, loadHistoryAfter, wsUrl, applyReaction, type Message } from "../lib/chat";
import type { SessionUser } from "../lib/meowsengerApi";
import type { Bubble } from "../components/MessageItem";
import { pushConfirmedFor } from "../lib/pushLazy";
import { retryDelay, retryAfterOf } from "../lib/backoff";
import { PROBE_AFTER_FAILED_OPENS, probeSession, startHeartbeat } from "../lib/socketHealth";
import { hasSessionEnded, notifySessionEnded, subscribeSessionEnded } from "../lib/sessionEnded";
// The ONLY store import allowed here: token-authorised, memory-only cache writes.
import { enter, valid, beginWork, touch, peekEntry, putT, patchT, type EntryToken, type ScrollAnchor } from "../lib/store/conversationTokens";

/** Server → client WS frames (Slice 2 + Slice 3 presence/typing/receipts + Slice 4
 *  edit/delete, spec §6). */
type Frame =
  | { type: "ready"; chatId: string; you: string }
  | { type: "sent"; tempId: string; message: Message }
  | { type: "message"; message: Message }
  | { type: "presence_snapshot"; online: string[]; away?: string[] }
  | { type: "presence"; userId: string; online: boolean; away?: boolean }
  | { type: "typing"; userId: string; on: boolean }
  | { type: "read_receipt"; userId: string; upTo: number }
  | { type: "edited"; id: string; body: string; editedAt: number }
  | { type: "deleted"; id: string }
  | { type: "reaction"; id: string; emoji: string; userId: string; on: boolean }
  // The server closed this socket because the user was removed from / left the chat
  // (membership revoked) → the client drops the chat and stops reconnecting.
  // `reason:"session"`: the LOGIN ended (not a chat removal) -> treat as a signed-out session.
  | { type: "revoked"; reason?: string }
  // A purged account's messages were re-attributed server-side (WP3): reload the newest page.
  | { type: "refetch" }
  // `tempId` correlates a refused send; `messageId` a refused edit/delete/react (older
  // servers send neither -> the client falls back to the oldest in-flight edit).
  | { type: "error"; code: string; tempId?: string; messageId?: string; op?: string };

// How long the ".is-flash" highlight lingers after a jump-to-original.
const FLASH_MS = 1200;
// A peer's "typing…" auto-clears if no fresh on:true arrives within this window.
const TYPING_TTL_MS = 5000;
// How close to the bottom (px) still counts as "at bottom" for read + autoscroll.
const NEAR_BOTTOM_PX = 80;

/** The server's message-body limit (conversation DO `bad_body`). Mirrored client-side. */
export const MAX_BODY = 4000;
/** The server's history page size (a page this long may have more behind it). */
const HISTORY_PAGE = 50;
/** How many unknown `before=` cursors (rows the server purged) one older-page/sweep attempt may skip. */
const OLDER_CURSOR_TRIES = 3;
/** Reconnect catch-up pages at most this many forward pages before falling back to the newest page. */
const CATCHUP_MAX_PAGES = 5;
/** A failed catch-up is retried (with backoff) this many times, then left for the next reconnect. */
const CATCHUP_MAX_RETRIES = 4;
/** Per-chat cap on queued (unsent) items, so a long offline stretch can't grow without bound. */
const OUTBOX_MAX = 100;

/** The outcome of a send/edit/delete request. The composer clears its text only on
 *  "sent" or "queued"; "rejected" keeps what the user typed. */
export type SendResult = "sent" | "queued" | "rejected";

/** One queued action, held in memory only (never persisted: bodies must not reach
 *  localStorage/sessionStorage/IndexedDB). A send keeps the client `tempId` it was
 *  given at enqueue time and reuses it on flush AND on any reconnect resend / retry --
 *  never regenerated -- so the server dedupes on (senderId, tempId). */
/** Below the server's 24 h dedupe window (send_dedupe), with margin. */
const UNACKED_MAX_AGE_MS = 23 * 60 * 60 * 1000;
type SendItem = { kind: "send"; tempId: string; body: string; replyToId: string | null; replyTo: Bubble["replyTo"]; createdAt: number };
type OutboxItem =
  | SendItem
  | { kind: "edit"; id: string; body: string; editedAt: number }
  | { kind: "delete"; id: string };

/** The single insertion point for server messages: replace the row with this id (or this
 *  `tempId`, for an ack of an optimistic bubble) in place, drop any later duplicate, else
 *  append. An ack plus a history row (or a broadcast) for the same message is therefore
 *  always ONE row. The local `tempId` is kept so a later history load still recognises
 *  the bubble as ours. */
export function upsertById(list: Bubble[], incoming: Message, tempId?: string): Bubble[] {
  const out: Bubble[] = [];
  let placed = false;
  for (const b of list) {
    const match = b.id === incoming.id || (tempId != null && b.tempId === tempId);
    if (!match) { out.push(b); continue; }
    if (placed) continue; // a duplicate of the same message: drop it
    placed = true;
    const keepTemp = tempId ?? b.tempId;
    const { pending: _p, queued: _q, ...rest } = b;
    out.push({ ...rest, ...incoming, ...(keepTemp ? { tempId: keepTemp } : {}) });
  }
  if (!placed) out.push({ ...incoming, ...(tempId ? { tempId } : {}) });
  return out;
}

/** Merge a page of server rows into the log through `upsertById`. `prepend` puts rows
 *  that are new to the log before it (older history); otherwise they go after. */
function mergeRows(prev: Bubble[], rows: Message[], where: "append" | "prepend"): Bubble[] {
  const have = new Set(prev.map((b) => b.id));
  const fresh = rows.filter((m) => !have.has(m.id));
  let next = prev;
  for (const m of rows) if (have.has(m.id)) next = upsertById(next, m);
  if (fresh.length === 0) return next;
  let added: Bubble[] = [];
  for (const m of fresh) added = upsertById(added, m);
  return where === "prepend" ? [...added, ...next] : [...next, ...added];
}

/** A bubble the server has not confirmed (an optimistic send awaiting its ack, or a refused one). */
function isUnconfirmed(b: Bubble): boolean {
  return b.pending === true || b.sendFailed === true || (b.tempId != null && b.id === b.tempId);
}

/** Confirmed rows in server order (createdAt ascending, stable so ties keep their relative
 *  order), then the unconfirmed local bubbles, which are always the newest from our side. */
function orderLog(list: Bubble[]): Bubble[] {
  const confirmed = list.filter((b) => !isUnconfirmed(b));
  const local = list.filter(isUnconfirmed);
  // Array.prototype.sort is stable.
  confirmed.sort((a, b) => a.createdAt - b.createdAt);
  return [...confirmed, ...local];
}

/** The pure row reducer for edited/deleted/reaction frames: shared by the view (commitLog)
 *  and by the detached-window cache patch, so both always agree. */
type RowFrame =
  | { type: "edited"; id: string; body: string; editedAt: number }
  | { type: "deleted"; id: string }
  | { type: "reaction"; id: string; emoji: string; userId: string; on: boolean };
function applyRowFrame<T extends Message>(list: T[], frame: RowFrame, isMine: boolean): T[] {
  if (frame.type === "edited") {
    return list.map((b) => {
      if (b.id !== frame.id) return b;
      const { editFailed: _e, ...rest } = b as T & { editFailed?: boolean };
      return { ...rest, body: frame.body, editedAt: frame.editedAt } as T;
    });
  }
  if (frame.type === "deleted") return list.map((b) => (b.id === frame.id ? { ...b, isDeleted: true, body: "" } : b));
  return list.map((b) => (b.id === frame.id ? { ...b, reactions: applyReaction(b.reactions, frame.emoji, frame.on, isMine) } : b));
}

/** The cache holds CONFIRMED rows only, with every UI-only flag stripped. `tempId` stays
 *  (local recognition of our own acked rows; never a keep rule). */
function confirmedRows(list: Bubble[], max = Infinity): Message[] {
  // Newest-first scan: only the newest `max` confirmed rows are ever copied/stripped.
  const out: Message[] = [];
  for (let i = list.length - 1; i >= 0 && out.length < max; i--) {
    const b = list[i];
    if (isUnconfirmed(b) || b.queued) continue;
    const { pending: _p, queued: _q, sendFailed: _s, unconfirmed: _u, editFailed: _e, ...row } = b;
    out.push(row);
  }
  return out.reverse();
}

/** What the layout-effect cleanup captured BEFORE the next chat's refs were set. */
interface LeaveSnapshot { chatId: string | null; log: Bubble[]; hasMore: boolean; hasNewer: boolean; anchor: ScrollAnchor | null; tok: EntryToken | null; verified: boolean }
const CACHE_MAX_ROWS = 200; // mirrors conversationCache.MAX_MESSAGES (the store caps again)
const bottomAnchor = (rows: Array<{ id: string }>): ScrollAnchor => ({ messageId: rows[rows.length - 1]?.id ?? "", offsetPx: 0, atBottom: true });

/** W3: the leave-save. Authorised only by the entry token; refused after a purge/wipe. */
function saveOnLeave(s: LeaveSnapshot): void {
  const { tok, chatId } = s;
  if (!tok || !chatId || tok.chatId !== chatId) return;
  if (!s.verified) return; // the cold load has not landed: whatever the log holds is a partial window
  if (s.hasNewer) {
    // Detached window: rows are never written; only the anchor (bottom) is patched.
    patchT(tok, (e) => ({ ...e, scrollAnchor: bottomAnchor(e.messages) }));
    return;
  }
  const rows = confirmedRows(s.log);
  if (rows.length === 0) return; // never clobber an entry with a not-yet-loaded (empty) log
  const floor = Math.max(0, rows.length - CACHE_MAX_ROWS);
  let from = Math.max(floor, rows.length - HISTORY_PAGE);
  let anchor: ScrollAnchor | null = null;
  if (s.anchor && !s.anchor.atBottom) {
    const idx = rows.findIndex((r) => r.id === s.anchor!.messageId);
    if (idx >= floor && Number.isFinite(s.anchor.offsetPx)) { from = Math.max(floor, idx - HISTORY_PAGE); anchor = s.anchor; }
  }
  const kept = rows.slice(from);
  putT(tok, {
    messages: kept,
    hasMore: s.hasMore || from > 0,
    fetchedAt: peekEntry(chatId)?.fetchedAt ?? 0,
    scrollAnchor: anchor ?? bottomAnchor(kept),
  });
}

/** Scroll to the bottom unless already there: a redundant scrollTop write cancels iOS momentum. */
function pinBottom(el: HTMLElement): void {
  if (!(el.scrollHeight - el.clientHeight - el.scrollTop < 1)) el.scrollTop = el.scrollHeight; // NaN (non-DOM stand-in) writes
}

/** DOM-based scroll anchor (never `rowsRef`): the first message row still visible. */
function computeAnchor(el: HTMLElement, atBottom: boolean): ScrollAnchor | null {
  if (typeof el.querySelectorAll !== "function") return null; // a non-DOM stand-in (tests)
  const rows = el.querySelectorAll<HTMLElement>("[data-mid]");
  if (rows.length === 0) return null;
  if (atBottom) return { messageId: rows[rows.length - 1].dataset.mid ?? "", offsetPx: 0, atBottom: true };
  const top = el.getBoundingClientRect().top;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].getBoundingClientRect().bottom > top) hi = mid; else lo = mid + 1;
  }
  const rect = rows[lo].getBoundingClientRect();
  const offsetPx = rect.top - top;
  if (rect.bottom <= top || !Number.isFinite(offsetPx)) return null;
  return { messageId: rows[lo].dataset.mid ?? "", offsetPx, atBottom: false };
}

/** A history page replaced the log: keep EVERY local bubble that carries a tempId
 *  (still pending OR already acked) that the page doesn't already contain by id. An acked
 *  one older than the page's tail is placed by createdAt (never after a newer server row);
 *  unconfirmed ones stay at the tail. */
interface LiveGuard {
  /** A live frame changed this id after the fetch started. */
  isLive: (id: string) => boolean;
  /** A live `deleted` frame was seen for this id in this chat (even if no local row existed). */
  wasDeleted: (id: string) => boolean;
}
/** A fetched row that a live `deleted` frame already tombstoned must not come back alive. */
function tombstoned(m: Message, live?: LiveGuard): Message {
  return live?.wasDeleted(m.id) ? { ...m, isDeleted: true, body: "" } : m;
}

function keepLocalOwn(hist: Message[], prev: Bubble[], live?: LiveGuard): Bubble[] {
  const isLive = live?.isLive;
  const local = new Map(prev.map((b) => [b.id, b]));
  // A row a live frame changed after the fetch started (or a tombstone) is newer than the
  // fetched copy: the local row wins.
  const localWins = (id: string) => { const b = local.get(id); return !!b && (b.isDeleted === true || isLive?.(id) === true); };
  const have = new Set(hist.map((m) => m.id));
  const merged: Bubble[] = hist.map((m) => (localWins(m.id) ? local.get(m.id)! : { ...tombstoned(m, live) }));
  // A live-touched row absent from the page is kept only if it belongs to the page's time
  // range (or is newer). An OLD row that merely got a reaction/edit/delete during the fetch
  // would otherwise sort above the page, become loadOlder's `before` cursor and hide the gap.
  const oldest = hist.length > 0 ? Math.min(...hist.map((m) => m.createdAt)) : -Infinity;
  const kept = prev.filter((b) => !have.has(b.id) && (b.tempId || (isLive?.(b.id) && b.createdAt >= oldest)));
  return orderLog([...merged, ...kept]);
}

/** What the cache held when the chat was entered (a snapshot, never the live log): the gap and
 *  the "is this row from the cache" judgements are made against THIS (C2). */
export interface RangeEntry { ids: Set<string>; newest: Message | null; oldest: Message | null }

/** Range-replace merge: `fetched` is complete server truth for `[floor, ceil]` (createdAt).
 *  A fetched row wins over the current one unless a live frame changed it after the fetch
 *  started or it is a tombstone. A current row MISSING from `fetched` survives only if it is
 *  unconfirmed/queued, live-touched, newer than the page and not from the cache (a catch-up or
 *  live row; a cached row newer than the page was purged), or below `floor` (a range the fetch
 *  did not cover). `tempId` is NOT a keep reason: acked own rows keep it forever, so it would
 *  resurrect rows the server purged. With `dropEntryBelowFloor` (a gap: the cache and the page
 *  do not touch) nothing below the floor survives except unconfirmed/queued rows. */
export function mergeRange(
  cur: Bubble[], fetched: Message[], floor: number, ceil: number, live: LiveGuard, E: RangeEntry | null,
  opts?: { dropEntryBelowFloor?: boolean },
): Bubble[] {
  const drop = opts?.dropEntryBelowFloor === true;
  const local = new Map(cur.map((b) => [b.id, b]));
  const merged: Bubble[] = fetched.map((m) => {
    const b = local.get(m.id);
    return b && (b.isDeleted === true || live.isLive(m.id)) ? b : { ...tombstoned(m, live) };
  });
  const have = new Set(fetched.map((m) => m.id));
  const kept = cur.filter((b) => {
    if (have.has(b.id)) return false;
    if (isUnconfirmed(b) || b.queued) return true;
    if (live.isLive(b.id)) return !drop || b.createdAt >= floor;
    if (b.createdAt > ceil && !E?.ids.has(b.id)) return true;
    return b.createdAt < floor && !drop;
  });
  return orderLog([...merged, ...kept]);
}

/** The oldest confirmed, non-deleted row: the only safe `before=` cursor (a tombstone may have
 *  been hard-purged server-side, and an unknown cursor means "unknown", not "start of chat"). */
function cursorRow<T extends Message>(rows: T[]): T | undefined {
  return rows.find((b) => !isUnconfirmed(b as unknown as Bubble) && !(b as unknown as Bubble).queued && !b.isDeleted);
}

/** Reconnect catch-up: fold server rows (older-to-newer) into the log by id (server state
 *  wins for rows already there, EXCEPT rows a live frame changed after the fetch started and
 *  tombstones, which a fetched row never undoes), then restore server order. */
function mergeCatchUp(prev: Bubble[], rows: Message[], live?: LiveGuard): Bubble[] {
  const local = new Map(prev.map((b) => [b.id, b]));
  const fresh = rows
    .filter((m) => { const b = local.get(m.id); return !(b && (b.isDeleted === true || live?.isLive(m.id) === true)); })
    .map((m) => tombstoned(m, live));
  return orderLog(mergeRows(prev, fresh, "append"));
}

/** The wire frame for a send (flush, reconnect resend and retry all use this -- one tempId). */
function sendFrame(item: SendItem): string {
  return JSON.stringify({ type: "send", tempId: item.tempId, body: item.body, ...(item.replyToId ? { replyToId: item.replyToId } : {}) });
}
function optimisticBubble(item: SendItem, chatId: string, myId: string): Bubble {
  return {
    id: item.tempId, tempId: item.tempId, chatId, senderId: myId, body: item.body,
    createdAt: item.createdAt, pending: true, replyToId: item.replyToId, replyTo: item.replyTo,
  };
}

/** Human-readable copy for the transient error toast the server can send. */
const ERROR_COPY: Record<string, string> = {
  cannot_edit: "can't edit this message anymore",
  cannot_delete: "can't delete this message anymore",
  bad_body: "message couldn't be sent",
  read_only: "this is a broadcast channel — only admins can post",
  rate_limited: "you're sending too fast — slow down a moment",
};

const OUTBOX_FULL_COPY = "too many changes waiting — reconnect first";

/** Same tag the service worker uses (public/sw.js), so an in-page and a push
 *  notification for the same burst collapse into one. */
const NOTIFY_TAG = "meowsenger-msg";

/**
 * Notify about an incoming message while the tab is backgrounded (Slice 9).
 * Conservative — only when the Notification API exists, the document is hidden, and
 * permission is already GRANTED (never auto-requests). When this device's push
 * subscription is confirmed for this account the service worker's push already covers it, so nothing is shown
 * here (no double notification). Otherwise it goes through the SW registration with the
 * SW's tag (so duplicates collapse), falling back to a page Notification.
 */
async function maybeNotify(title: string, body: string, meId: string, chatId: string): Promise<void> {
  if (typeof Notification === "undefined") return;
  if (typeof document !== "undefined" && !document.hidden) return;
  if (Notification.permission !== "granted") return;
  const text = body || "sent a message";
  try {
    if (await pushConfirmedFor(meId)) return; // the SW push covers this device (confirmed for this account)
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) {
      await reg.showNotification(title, { body: text, tag: NOTIFY_TAG, data: { chatId } }); // same shape as the SW's, so a tap opens the chat
      return;
    }
  } catch { /* fall through to the page notification */ }
  try {
    new Notification(title, { body: text, tag: NOTIFY_TAG });
  } catch { /* some browsers throw off a non-SW context — ignore */ }
}

/** What the view passes into the conversation engine. Every callback is mirrored to
 *  a ref inside the hook so `sendRead`/`applyFrame` stay referentially stable — an
 *  unstable one would churn the socket effect's deps and cause a reconnect storm. */
export interface UseConversationInput {
  base: string;
  /** The open chat (null = none). Drives the whole socket + history lifecycle. */
  activeId: string | null;
  /** The signed-in user (for the optimistic bubble senderId + own-message gating). */
  me: SessionUser | null;
  /** Resolve a sender id → display name (for the backgrounded-message notification). */
  resolveSenderName: (senderId: string) => string;
  /** Surface a transient toast (server error frames, jump failures). */
  onToast: (text: string) => void;
  /** A read receipt was sent for `chatId` → the view zeroes its sidebar unread. */
  onActiveRead: (chatId: string) => void;
  /** A live message arrived in the OPEN chat → the view updates that chat's sidebar
   *  row (preview + move-to-top) in realtime, without waiting for the poll/inbox.
   *  Optional so hook-only tests can omit it. */
  onActiveMessage?: (message: Message, optimistic?: boolean) => void;
  /** A NEW message from someone else arrived LIVE in the attached open chat (never from the
   *  cache, a revalidate, a catch-up, paging or a jump): the view announces it. */
  onIncoming?: (message: Message) => void;
  /** A `deleted` frame landed → the view drops the id from its own selection set. */
  onMessageDeleted: (id: string) => void;
  /** Called at the EXACT send-dispatch point → the view clears its armed reply. */
  consumeReply: () => void;
  /** The server revoked membership (removed/left) → the view drops the chat + toasts. */
  /** The chat whose membership is gone (its socket's chat / the forbidden read's chat). */
  onRevoked: (chatId: string) => void;
}

/** A 401 from a history read: the session ended. */
export function isUnauthorized(res: { ok: boolean; error?: { kind: string } }): boolean {
  return !res.ok && res.error?.kind === "unauthorized";
}
/** A definitive 403 from a history read: the caller is no longer a member of the chat. */
export function isForbidden(res: { ok: boolean; error?: { kind: string; status?: number } }): boolean {
  return !res.ok && res.error?.kind === "http" && res.error.status === 403;
}

export interface UseConversation {
  messages: Bubble[];
  connected: boolean;
  loadingHistory: boolean;
  historyError: boolean;
  olderError: boolean;
  retryHistory: () => Promise<void>;
  retryOlder: () => Promise<void>;
  hasNewer: boolean;
  online: Set<string>;
  away: Set<string>;
  peerTyping: boolean;
  peerLastReadAt: number;
  logRef: RefObject<HTMLDivElement | null>;
  /** True while the log is at (or near) the live tail; the view reads it for the new-messages pill. */
  atBottomRef: RefObject<boolean>;
  onLogScroll: () => void;
  /** Returns false while an older page is prepending (the tap is remembered and replayed once the prepend settles, unless the reader scrolls first). Otherwise one scroll to the live tail (smooth under no-preference). Our own scroll: not the user's, and the tail stays "bottom" while it runs. */
  scrollToTail: (onStart?: () => void) => boolean;
  /** End a scrollToTail in flight (user input, scrollend): atBottom is recomputed from the REAL distance. */
  endTail: () => void;
  registerRow: (id: string, el: HTMLDivElement | null) => void;
  /** Read-only mirror of the active chat id, for the view's own async guards. */
  activeRef: RefObject<string | null>;
  /** Send, or queue in the per-chat in-memory outbox when the socket isn't open. */
  send: (body: string, replyToId?: string | null) => SendResult;
  sendEdit: (m: Bubble, body: string) => SendResult;
  /** Retry a refused send with the same tempId. */
  retrySend: (m: Bubble) => SendResult;
  /** Drop a refused send's bubble and return its text (for the composer). */
  discardFailedSend: (m: Bubble) => string;
  sendDelete: (m: Bubble) => SendResult;
  /** Bulk delete: the capacity is checked ONCE; if it doesn't fit nothing is queued/sent. */
  sendDeleteMany: (ms: Bubble[]) => SendResult;
  /** Queued (unsent) action count per chat id -- drives the sidebar "unsent" badge. */
  queuedByChat: Map<string, number>;
  /** A message was sent from a detached view but the jump to the live tail failed. */
  sentUnseen: boolean;
  /** How many actions are queued (unsent) across ALL chats; for the session-ended snapshot. */
  queuedCount: () => number;
  sendReact: (m: Bubble, emoji: string) => void;
  sendTyping: (active: boolean) => void;
  jumpToMessage: (id: string) => Promise<void>;
  jumpToLatest: () => Promise<void>;
  /** Stash a message id to jump to on the NEXT chat open (deep-link + cross-chat search). */
  armJump: (msgId: string) => void;
}

/**
 * The realtime conversation engine for the active chat: owns the message log, the
 * hibernation-aware WebSocket (open/reconnect/backoff), history paging (older /
 * newer / centered-around for deep-link jumps), presence/typing/read-receipts, and
 * the send/edit/delete/react actions — extracted whole from the Chat island so the
 * view is a thin shell over a testable state machine. Every internal ref stays
 * private; the view interacts only through this return object + the input callbacks.
 */
export function useConversation(input: UseConversationInput): UseConversation {
  const { base, activeId, me } = input;

  // The log lives in `view`, tagged with the chat it belongs to, so a render can never pair
  // the new `activeId` with the previous chat's rows. `logStateRef` is its synchronous mirror
  // (the source of every computation); `commitLog` is the ONLY writer of both.
  const [view, setView] = useState<{ chatId: string | null; log: Bubble[]; cold: boolean }>({ chatId: null, log: [], cold: true });
  const messages = view.log;
  const [connected, setConnected] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  // The initial history load failed (network/5xx/403) — NOT the same as "no messages".
  const [historyError, setHistoryError] = useState(false);
  // Loading an OLDER page failed — render a retry row instead of silently stopping.
  const [olderError, setOlderError] = useState(false);
  const [online, setOnline] = useState<Set<string>>(new Set());
  const [away, setAway] = useState<Set<string>>(new Set());
  const [peerTyping, setPeerTyping] = useState(false);
  const [peerLastReadAt, setPeerLastReadAt] = useState(0);
  const [hasNewer, setHasNewer] = useState(false);
  // A send went out while the view was detached and the jump to the live tail failed.
  const [sentUnseen, setSentUnseen] = useState(false);

  // Render-phase chat switch (React's "storing information from previous renders"): the
  // per-chat state is reset in the SAME render that sees the new `activeId`, so no committed
  // render pairs the new chat with the old chat's rows. A WARM entry (non-empty, verified:
  // fetchedAt > 0) paints its cached rows at once; anything else is COLD. `peekEntry` does not
  // touch LRU recency (that is the layout effect's job).
  if (view.chatId !== activeId) {
    const cached = activeId ? peekEntry(activeId) : undefined;
    const warm = !!cached && cached.messages.length > 0 && cached.fetchedAt > 0;
    setView({ chatId: activeId, log: warm ? cached.messages.map((m) => ({ ...m })) : [], cold: !warm });
    setOnline(new Set());
    setAway(new Set());
    setPeerTyping(false);
    setPeerLastReadAt(0);
    setHistoryError(false);
    setOlderError(false);
    setSentUnseen(false);
    setHasNewer(false);
    setLoadingHistory(activeId !== null && !warm);
  }

  const socketRef = useRef<WebSocket | null>(null);
  // The chat `socketRef`'s socket serves. Between B's layout effect and A's passive cleanup
  // `socketRef` still holds A's socket while `activeRef` is B: nothing may send on it then.
  const socketChatRef = useRef<string | null>(null);
  const rowsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const activeRef = useRef<string | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const prependingRef = useRef(false);
  const tailWantedRef = useRef<{ onStart?: () => void } | null>(null); // pill tapped mid-prepend: scroll to the tail once it settles (unless the reader scrolls first)
  const prependRestoreRef = useRef<{ chatId: string; prevHeight: number; anchor: ScrollAnchor | null; done: () => void } | null>(null); // the reader's position when an older page lands: restored in the commit's layout effect
  const scrollToTailRef = useRef<(onStart?: () => void) => boolean>(() => false);
  const reconnectRef = useRef<{ timer: number | null; attempts: number }>({ timer: null, attempts: 0 });
  const closingRef = useRef(false);
  const typingTimerRef = useRef<number | null>(null);
  const sentTypingRef = useRef(false);
  const atBottomRef = useRef(true);
  const sentReadUpToRef = useRef(0);

  // ---- the message log: one synchronous mirror, one writer ----------------------------
  const logStateRef = useRef<Bubble[]>([]);
  const hasMoreRef = useRef(false);
  const hasNewerRef = useRef(false); // detached (jumped) window: older than the live tail
  // Authorises every cache write; taken ONCE per chat entry (layout effect below).
  const tokRef = useRef<EntryToken | null>(null);
  const anchorRef = useRef<ScrollAnchor | null>(null);
  // Set by the first `verified:true` commit of the entry (cold load / its retry), reset on a
  // real chat change. Until then neither the write-through nor the leave-save may cache.
  const verifiedRef = useRef(false);
  // What the cache held at entry (warm only): see RangeEntry. null = cold entry.
  const entryRef = useRef<RangeEntry | null>(null);
  // A scroll position to re-apply in a layout phase (entry restore / preserved across a fetch).
  const restoreRef = useRef<ScrollAnchor | "bottom" | null>(null);
  const programmaticRef = useRef(false); // our own scroll writes are not the user's
  const tailUntilRef = useRef(0); // a smooth scrollToTail is in flight until this time (ms)
  const tailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTopRef = useRef(0); // previous frame's scrollTop (an upward frame = the user, not us)
  const userScrolledRef = useRef(false);
  // Revalidation generation, shared by every entry: bumped by each run and by the socket
  // effect's cleanup, so a run that was superseded (or whose chat was left) can never commit.
  const revalGenRef = useRef(0);
  const revalAcRef = useRef<AbortController | null>(null);
  const enteredRef = useRef<string | null | undefined>(undefined); // the chat the per-chat refs were last reset for

  /** W1: write the attached log through to the cache. A write is accepted only with a token
   *  taken at chat entry / fetch start that is still valid (checked again inside `putT`). */
  const writeThrough = useCallback((chatId: string, next: Bubble[], tok: EntryToken | null, verified?: boolean) => {
    if (!tok || tok.chatId !== chatId || hasNewerRef.current || !verifiedRef.current) return;
    // Only the newest CACHE_MAX_ROWS are copied; trimming older rows means older rows exist.
    const rows = confirmedRows(next, CACHE_MAX_ROWS + 1);
    const trimmed = rows.length > CACHE_MAX_ROWS;
    if (trimmed) rows.shift();
    if (rows.length === 0 && !verified) return; // an unverified empty log never clobbers an entry
    putT(tok, {
      messages: rows,
      hasMore: hasMoreRef.current || trimmed,
      fetchedAt: verified ? Date.now() : (peekEntry(chatId)?.fetchedAt ?? 0),
      scrollAnchor: undefined,
    });
  }, []);

  /** Set the paging flags (refs first, then state) for the ACTIVE chat only. */
  const setFlags = useCallback((chatId: string, f: { hasMore?: boolean; detached?: boolean }) => {
    if (chatId !== activeRef.current) return;
    if (f.hasMore !== undefined) hasMoreRef.current = f.hasMore;
    if (f.detached !== undefined) { hasNewerRef.current = f.detached; setHasNewer(f.detached); }
  }, []);

  /** THE single mutator of the message log (view state, its mirror ref and the cache).
   *  Returns the new log, or null when `chatId` is no longer the active chat (a late result
   *  from a chat the user left touches nothing). Side effects belong to the CALLER, after
   *  this returns -- never inside `fn`. */
  const commitLog = useCallback((
    chatId: string,
    fn: (cur: Bubble[]) => Bubble[],
    o: { src: "live" | "fetch" | "local"; hasMore?: boolean; detached?: boolean; tok?: EntryToken | null; verified?: boolean },
  ): Bubble[] | null => {
    if (chatId !== activeRef.current) return null;
    setFlags(chatId, { hasMore: o.hasMore, detached: o.detached }); // refs first (I1)
    const cur = logStateRef.current;
    const next = fn(cur);
    if (next === cur && o.hasMore === undefined && o.verified !== true) return cur;
    logStateRef.current = next;
    if (o.verified === true) verifiedRef.current = true; // before the write-through below
    setView((v) => (v.chatId === chatId ? { ...v, log: next } : v));
    writeThrough(chatId, next, o.tok ?? tokRef.current, o.verified);
    return next;
  }, [setFlags, writeThrough]);

  // Per-chat outbox (memory only). The ref is the source of truth; `outboxTick` makes
  // React re-derive the queued bubbles. Entries live until flushed over an OPEN socket
  // of THEIR chat, so switching chats keeps each chat's queue separate and intact.
  const outboxRef = useRef<Map<string, OutboxItem[]>>(new Map());
  const [outboxTick, setOutboxTick] = useState(0);
  const bumpOutbox = useCallback(() => setOutboxTick((n) => n + 1), []);

  // Edits that left the outbox (or were sent live) and await the server's `edited` /
  // `error` answer, oldest first, plus the last server-confirmed text of each so a
  // refused edit can be reverted. (Memory only.)
  // Each entry keeps the text it sent so an `edited` broadcast is only taken as the answer
  // to OUR edit when it carries that text (our other tab editing the same message is not).
  const inflightEditsRef = useRef<Array<{ id: string; body: string }>>([]);
  // Edits whose answer was lost with a socket drop: id -> last server-confirmed text. The
  // reconnect catch-up replaces them with the server's state (the server wins).
  const staleEditsRef = useRef<Map<string, { body: string; editedAt?: number | null }>>(new Map());
  // Sends that left the outbox but have no `sent` ack yet, per chat, oldest first. If the
  // socket drops they are resent on reconnect WITH THE SAME tempId (the server re-acks the
  // original row instead of inserting twice). Memory only. An ack or a tempId error removes.
  const unackedRef = useRef<Map<string, Map<string, SendItem>>>(new Map());
  const editBaselineRef = useRef<Map<string, { body: string; editedAt?: number | null }>>(new Map());
  const settleEdit = useCallback((id: string, body: string, editedAt: number | null | undefined) => {
    // Correlate by message id AND text: an `edited` for the same message with other text is
    // someone else's edit (our other tab, or a peer) and must not consume our in-flight entry.
    const i = inflightEditsRef.current.findIndex((e) => e.id === id && e.body === body);
    if (i < 0) {
      // Someone else's edit of a message we also have in flight: it is now the last
      // server-confirmed text, which a refusal of OUR edit must revert to.
      if (inflightEditsRef.current.some((e) => e.id === id)) editBaselineRef.current.set(id, { body, editedAt });
      return;
    }
    inflightEditsRef.current.splice(i, 1);
    if (inflightEditsRef.current.some((e) => e.id === id)) editBaselineRef.current.set(id, { body, editedAt });
    else editBaselineRef.current.delete(id);
  }, []);
  /** Revert the refused edit of message `messageId` (exact). Without a messageId (an older
   *  server) fall back to FIFO: the oldest in-flight edit, as the server answers in order. */
  const revertRefusedEdit = useCallback((chatId: string, messageId?: string) => {
    let id: string | undefined;
    if (messageId !== undefined) {
      const i = inflightEditsRef.current.findIndex((e) => e.id === messageId);
      if (i < 0) return; // not in flight (e.g. the socket dropped first) -> nothing to revert
      id = inflightEditsRef.current.splice(i, 1)[0].id;
    } else {
      id = inflightEditsRef.current.shift()?.id;
    }
    if (id === undefined) return;
    const baseline = editBaselineRef.current.get(id);
    if (!inflightEditsRef.current.some((e) => e.id === id)) editBaselineRef.current.delete(id);
    if (!baseline) return;
    commitLog(chatId, (prev) => prev.map((b) => (b.id === id && !b.isDeleted ? { ...b, body: baseline.body, editedAt: baseline.editedAt, editFailed: true } : b)), { src: "local" });
  }, [commitLog]);

  const jumpingAfterSendRef = useRef(false);
  const jumpAfterSendRef = useRef<() => void>(() => {});

  // Live-version stamps: a monotonic counter bumped by every live frame that changes a row
  // (message/sent/edited/deleted/reaction), and the counter value per message id. A fetch
  // records the counter when it STARTS; a fetched row whose id was stamped after that is
  // older than the live state and must not overwrite it.
  const liveSeqRef = useRef(0);
  const liveStampRef = useRef<Map<string, number>>(new Map());
  const stampLive = useCallback((id: string) => { liveStampRef.current.set(id, ++liveSeqRef.current); }, []);
  const liveDeletedRef = useRef<Set<string>>(new Set());
  const liveSince = useCallback((startSeq: number): LiveGuard => ({
    isLive: (id) => (liveStampRef.current.get(id) ?? 0) > startSeq,
    wasDeleted: (id) => liveDeletedRef.current.has(id),
  }), []);

  const loadingNewerRef = useRef(false);
  const pendingJumpRef = useRef<string | null>(null);
  // Set when a `revoked` frame arrives → the onclose handler must NOT reconnect
  // (the /ws gate would reject the now-removed member anyway). Reset per chat switch.
  const revokedRef = useRef(false);
  // `refetch` (a purged sender was re-attributed) reloads the newest page via attachLatest, defined further down.
  const attachLatestRef = useRef<((silent: boolean) => Promise<boolean>) | null>(null);

  // Mirror the current user id + all view callbacks into refs so the stable
  // sendRead/applyFrame read the CURRENT values without depending on them (keeping
  // the socket effect from re-firing every render).
  const meIdRef = useRef<string | null>(me?.id ?? null);
  useEffect(() => { meIdRef.current = me?.id ?? null; }, [me]);
  const resolveSenderNameRef = useRef(input.resolveSenderName);
  const onToastRef = useRef(input.onToast);
  const onActiveReadRef = useRef(input.onActiveRead);
  const onActiveMessageRef = useRef(input.onActiveMessage);
  const onIncomingRef = useRef(input.onIncoming);
  const onMessageDeletedRef = useRef(input.onMessageDeleted);
  const onRevokedRef = useRef(input.onRevoked);
  useEffect(() => {
    resolveSenderNameRef.current = input.resolveSenderName;
    onToastRef.current = input.onToast;
    onActiveReadRef.current = input.onActiveRead;
    onActiveMessageRef.current = input.onActiveMessage;
    onIncomingRef.current = input.onIncoming;
    onMessageDeletedRef.current = input.onMessageDeleted;
    onRevokedRef.current = input.onRevoked;
  });

  /** Position the log (DOM-based, never `rowsRef`): the anchor row if it is still rendered, else
   *  the bottom. Our own writes are flagged so they are not mistaken for the user scrolling. */
  const applyScroll = useCallback((a: ScrollAnchor | "bottom"): void => {
    const el = logRef.current;
    if (!el) return;
    programmaticRef.current = true;
    requestAnimationFrame(() => { programmaticRef.current = false; });
    if (a !== "bottom" && !a.atBottom && Number.isFinite(a.offsetPx) && typeof el.querySelector === "function") {
      const esc = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(a.messageId) : a.messageId.replace(/["\\]/g, "\\$&");
      const rowEl = el.querySelector<HTMLElement>(`[data-mid="${esc}"]`);
      if (rowEl) {
        const delta = (rowEl.getBoundingClientRect().top - el.getBoundingClientRect().top) - a.offsetPx;
        if (Math.abs(delta) >= 1) el.scrollTop += delta; // a no-op write still cancels iOS momentum
        atBottomRef.current = false;
        anchorRef.current = a;
        return;
      }
    }
    pinBottom(el);
    atBottomRef.current = true;
    anchorRef.current = null;
  }, []);

  // The ONE place the per-chat refs are set. Layout effects run during the commit, so the
  // refs flip together with the DOM and before any event can observe the new chat. Its
  // CLEANUP is the leave-save (W3): layout cleanups run before the next layout effect body,
  // so the snapshot is taken while the refs still describe the chat being left, and nothing
  // is written from the passive socket cleanup.
  useLayoutEffect(() => {
    const chatId = view.chatId;
    activeRef.current = chatId;
    // Reset per-chat state only on a REAL chat change: this effect also re-runs for the same
    // chat (Fast Refresh, Suspense/Activity), and must not wipe the mirror of a live view.
    if (enteredRef.current !== chatId) {
      enteredRef.current = chatId;
      logStateRef.current = view.log; // the render-phase switch's log: cached rows (warm) or []
      hasNewerRef.current = false;
      atBottomRef.current = true;
      anchorRef.current = null;
      // Never verified at entry: nothing is written back until a revalidation (or the cold
      // load) commits server truth, so a live frame cannot turn a stale warm window into a
      // "fresh" cache entry that has a hole in the middle.
      verifiedRef.current = false;
      userScrolledRef.current = false;
      tailUntilRef.current = 0; // a smooth scroll of the chat just left must not force this one to bottom
      if (tailTimerRef.current != null) { clearTimeout(tailTimerRef.current); tailTimerRef.current = null; }
      restoreRef.current = null;
      const cached = chatId && !view.cold ? peekEntry(chatId) : undefined;
      if (cached && cached.messages.length > 0) {
        const msgs = cached.messages;
        hasMoreRef.current = cached.hasMore;
        entryRef.current = { ids: new Set(msgs.map((m) => m.id)), newest: msgs[msgs.length - 1], oldest: msgs[0] };
        // A pending deep-link jump positions the view itself.
        if (pendingJumpRef.current === null) applyScroll(cached.scrollAnchor ?? "bottom");
      } else {
        hasMoreRef.current = false;
        entryRef.current = null;
      }
    }
    tokRef.current = chatId ? enter(chatId) : null;
    if (chatId) touch(chatId);
    return () => {
      saveOnLeave({
        chatId, log: logStateRef.current, hasMore: hasMoreRef.current, hasNewer: hasNewerRef.current,
        anchor: anchorRef.current, tok: tokRef.current, verified: verifiedRef.current,
      });
    };
  }, [view.chatId]);

  // A fetch commit made while the user is scrolled up re-applies their anchor before paint
  // (rows inserted above it must not move the reader). A prepend is skipped here: it has its own
  // restore (the layout effect below: anchor row first, height diff only without an anchor).
  useLayoutEffect(() => {
    const r = restoreRef.current;
    if (!r) return;
    restoreRef.current = null;
    if (prependingRef.current) return;
    // anchorRef is the reader's CURRENT position (computeAnchor runs synchronously in
    // onLogScroll), so it is always restored: `userScrolledRef` is also set by non-user scrolls.
    applyScroll(r);
  }, [view.log, applyScroll]);

  // An older page landed: put the reader back BEFORE paint. A restore left to the next rAF can run
  // after a frame already showed the prepended rows at scrollTop 0 (every row shifts: CLS 0.27+).
  useLayoutEffect(() => {
    const r = prependRestoreRef.current;
    const el = logRef.current;
    if (!r || !el) return;
    prependRestoreRef.current = null;
    r.done();
    if (r.chatId !== activeRef.current) return; // the chat switched between the commit and this render: never apply the old chat's anchor
    // Anchor row first: live rows appended while the page was in flight make a height diff overshoot.
    if (r.anchor) { applyScroll(r.anchor); return; }
    programmaticRef.current = true; // a scroll event from our own write is not the reader's
    requestAnimationFrame(() => { programmaticRef.current = false; });
    el.scrollTop = el.scrollHeight - r.prevHeight;
  }, [view.log, applyScroll]);

  // Send a `read` receipt for the newest message, if we haven't already and the
  // socket is open. Optimistically zeroes the active chat's sidebar unread badge.
  const sendRead = useCallback((msgs: Bubble[]) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || msgs.length === 0) return;
    if (socketChatRef.current !== activeRef.current) return; // the socket still serves the chat just left
    // Only mark seen when the tab is actually VISIBLE. A background tab must not
    // auto-ack — that would advance the peer's "seen" tick + wipe our unread for
    // messages no human saw. The visibility/focus catch-up re-acks once shown.
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    // Newest CONFIRMED row only: an unconfirmed bubble's createdAt is the device clock, never a valid cursor.
    let newest = 0;
    for (let i = msgs.length - 1; i >= 0; i--) if (!isUnconfirmed(msgs[i])) { newest = msgs[i].createdAt; break; }
    if (newest <= 0 || newest <= sentReadUpToRef.current) return;
    sentReadUpToRef.current = newest;
    ws.send(JSON.stringify({ type: "read", upTo: newest }));
    const chatId = activeRef.current;
    if (chatId) onActiveReadRef.current(chatId);
  }, []);

  // Autoscroll pinned to the newest message — unless prepending older history, in
  // a detached (jumped) window, OR the user has scrolled up to read back. Without
  // the atBottom guard, any incoming frame (message/edit/delete/reaction) re-renders
  // `messages` and teleports a reader to the bottom mid-scroll. Own-sends still pin:
  // send()/initial-load/jumpToLatest all set atBottomRef.current = true first.
  useEffect(() => {
    if (prependingRef.current || hasNewerRef.current || !atBottomRef.current) return;
    const el = logRef.current;
    if (el) pinBottom(el);
  }, [messages]);

  // The view is (back) on the live tail: clear detached state and flush anything held.
  const flushOutboxRef = useRef<() => void>(() => {});
  const markAttached = useCallback(() => {
    const chatId = activeRef.current;
    if (chatId) setFlags(chatId, { detached: false });
    setSentUnseen(false);
    flushOutboxRef.current();
  }, [setFlags]);

  // Infinite scroll up: load an older page via before=<oldestId> and prepend it,
  // preserving the visual scroll position.
  const settlePrepend = () => {
    prependingRef.current = false;
    const w = tailWantedRef.current;
    if (w) { tailWantedRef.current = null; if (scrollToTailRef.current()) w.onStart?.(); }
  };
  const loadOlder = useCallback(async () => {
    const el = logRef.current;
    const chatId = activeRef.current;
    if (!el || !chatId || prependingRef.current || tailUntilRef.current !== 0 || !hasMoreRef.current) return; // not mid-tail: the restore would cancel it
    prependingRef.current = true;
    // The oldest confirmed NON-deleted row is the cursor. `found:false` proves the id is not a
    // row of this room (a cached row the server purged): drop it from the log and retry with the
    // next safe cursor (bounded); only if that also fails does the retry row show.
    let olderRes: Awaited<ReturnType<typeof loadHistory>> | null = null;
    let prevHeight = el.scrollHeight;
    for (let tries = 0; tries < OLDER_CURSOR_TRIES; tries++) {
      const oldest = cursorRow(logStateRef.current);
      if (!oldest) { settlePrepend(); return; }
      prevHeight = el.scrollHeight;
      const res = await loadHistory(base, chatId, oldest.id);
      if (activeRef.current !== chatId) { tailWantedRef.current = null; settlePrepend(); return; }
      if (res.ok && res.unknown) {
        commitLog(chatId, (prev) => prev.filter((b) => b.id !== oldest.id), { src: "local" });
        continue;
      }
      olderRes = res;
      break;
    }
    if (!olderRes) {
      // Every tried cursor was unknown: never merge (the empty answer is not "start of chat").
      settlePrepend();
      setOlderError(true);
      return;
    }
    if (!olderRes.ok) {
      if (isForbidden(olderRes)) { settlePrepend(); onRevokedRef.current(chatId); return; }
      // Keep paging possible + show a retry row; never treat a failure as "start of chat".
      settlePrepend();
      setOlderError(true);
      return;
    }
    setOlderError(false);
    const older = olderRes.data;
    let committed!: () => void;
    const landed = new Promise<void>((r) => { committed = r; });
    prependRestoreRef.current = { chatId, prevHeight, anchor: computeAnchor(el, false), done: committed };
    const before = logStateRef.current;
    const after = commitLog(chatId, (prev) => mergeRows(prev, older, "prepend"), { src: "fetch", hasMore: older.length >= 50 });
    if (after === null) return; // the chat switched: the entry effect already reset the prepend state
    if (after === before) {
      // An empty older page leaves the log unchanged, so no layout effect will run: nothing to restore, settle now.
      prependRestoreRef.current = null;
      settlePrepend();
      return;
    }
    // React may render the commit AFTER the next frame under load: wait for it (the layout effect restores before
    // paint), else a frame-time restore would run against the old height and the rows would jump. Bounded.
    await Promise.race([landed, new Promise<void>((r) => setTimeout(r, 500))]);
    if (activeRef.current !== chatId) return;
    await new Promise<void>((resolve) => requestAnimationFrame(() => {
      const now = logRef.current;
      const r = prependRestoreRef.current;
      // Fallback when the commit has not rendered yet. With an anchor the DOM is uncommitted (a height diff would be ~0), so
      // leave the restore pending for the late commit's layout effect (it is chat-guarded and cleared on chat switch);
      // only the anchor-less height diff is applied here.
      if (r && !r.anchor && r.chatId === chatId && activeRef.current === chatId) {
        if (now) now.scrollTop = now.scrollHeight - r.prevHeight;
        prependRestoreRef.current = null;
      }
      if (activeRef.current === chatId) settlePrepend();
      resolve();
    }));
  }, [base, commitLog]);

  // Forward pagination — only in a detached window (hasNewer). Loads the next page
  // of NEWER messages via after=<newestLoadedId>; a short page ⇒ reattach to live.
  const loadNewer = useCallback(async () => {
    const chatId = activeRef.current;
    if (!chatId || loadingNewerRef.current || !hasNewerRef.current) return;
    const newest = logStateRef.current[logStateRef.current.length - 1];
    if (!newest) return;
    loadingNewerRef.current = true;
    try {
      const rowsRes = await loadHistoryAfter(base, chatId, newest.id);
      if (activeRef.current !== chatId) return;
      if (!rowsRes.ok) return; // stay detached; the next scroll retries
      const rows = rowsRes.data;
      if (rows.length > 0) {
        commitLog(chatId, (prev) => mergeRows(prev, rows, "append"), { src: "fetch", detached: rows.length < 50 ? false : undefined });
      }
      if (rows.length < 50) {
        markAttached();
        // Catch a message that landed AFTER the historyAfter query but was suppressed
        // while detached: pull the newest page + merge (it overlaps the window's end).
        const tailRes = await loadHistory(base, chatId);
        if (activeRef.current === chatId && tailRes.ok && tailRes.data.length > 0) {
          const tail = tailRes.data;
          commitLog(chatId, (prev) => mergeRows(prev, tail, "append"), { src: "fetch" });
        }
      }
    } finally {
      loadingNewerRef.current = false;
    }
  }, [base, markAttached, commitLog]);

  const endTail = useCallback(() => {
    if (!programmaticRef.current) tailWantedRef.current = null; // user input / the reader's scrollend voids a deferred tap; our own restore's scrollend does not
    if (tailTimerRef.current != null) { clearTimeout(tailTimerRef.current); tailTimerRef.current = null; }
    if (tailUntilRef.current === 0) return;
    tailUntilRef.current = 0;
    const el = logRef.current;
    if (!el) return;
    if (el.scrollTop < 60) void loadOlder(); // a near-top scroll event during the window was refused
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    atBottomRef.current = atBottom;
    anchorRef.current = computeAnchor(el, atBottom);
    if (atBottom && !hasNewerRef.current) sendRead(logStateRef.current);
  }, [loadOlder, sendRead]);

  const scrollToTail = useCallback((onStart?: () => void): boolean => {
    const el = logRef.current;
    // A prepend restore would cancel the scroll and skip the pin, so a message acked mid-flight would go unseen.
    if (!el) return false;
    if (prependingRef.current) { tailWantedRef.current = { onStart }; return false; }
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    atBottomRef.current = true; // like send()/jumpToLatest: a message landing mid-flight pins instead of counting
    lastTopRef.current = el.scrollTop;
    if (!reduce) {
      // The window ends on scrollend / user input / reaching the tail; this timer is only the fallback.
      tailUntilRef.current = performance.now() + 700;
      if (tailTimerRef.current != null) clearTimeout(tailTimerRef.current);
      tailTimerRef.current = setTimeout(endTail, 700);
    }
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? "auto" : "smooth" });
    // Instant scroll that moved nothing (content fits) fires no scroll event, so ack here.
    if (reduce && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX && !hasNewerRef.current) sendRead(logStateRef.current);
    return true;
  }, [endTail, sendRead]);
  scrollToTailRef.current = scrollToTail;
  useEffect(() => () => { if (tailTimerRef.current != null) clearTimeout(tailTimerRef.current); }, []);

  const onLogScroll = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const movedUp = el.scrollTop < lastTopRef.current - 1;
    lastTopRef.current = el.scrollTop;
    // Trust the in-flight window only while we are still travelling DOWN toward a tail we have not reached.
    if (tailUntilRef.current !== 0 && (movedUp || dist < NEAR_BOTTOM_PX || performance.now() >= tailUntilRef.current)) {
      tailUntilRef.current = 0;
      if (tailTimerRef.current != null) { clearTimeout(tailTimerRef.current); tailTimerRef.current = null; }
    }
    const toTail = tailUntilRef.current !== 0;
    if (!programmaticRef.current && !toTail) { userScrolledRef.current = true; tailWantedRef.current = null; }
    if (el.scrollTop < 60) void loadOlder();
    if (dist < 120 && hasNewerRef.current) void loadNewer();
    const nearBottom = dist < NEAR_BOTTOM_PX;
    const atBottom = nearBottom || toTail; // mid-flight frames are not "scrolled up"
    atBottomRef.current = atBottom;
    // TODO(perf, review 5): this measures the DOM on every scroll event. Kept synchronous on purpose:
    // the leave-save reads it in a layout cleanup, where a throttled/rAF value could be stale or
    // belong to the previous chat. Revisit only with a way to flush the pending value on leave.
    anchorRef.current = computeAnchor(el, atBottom);
    if (nearBottom && !hasNewerRef.current) sendRead(logStateRef.current); // acks only on a really settled bottom; sendRead dedups on newest createdAt
  }, [loadOlder, loadNewer, sendRead]);

  // `chatId` is the chat of the SOCKET that delivered the frame (its effect's closure), never
  // `activeRef`: an old socket can still deliver a frame after a switch (until its passive
  // cleanup), and that frame must not act on the new chat.
  const applyFrame = useCallback((frame: Frame, chatId: string) => {
    const isActive = chatId === activeRef.current;
    if (frame.type === "revoked") {
      // Membership revoked (removed/left). Mark it so the imminent onclose does NOT
      // reconnect (only for the chat this socket serves), then let the view drop THAT chat.
      if (isActive) revokedRef.current = true;
      unackedRef.current.delete(chatId);
      if (frame.reason === "session") {
        // The LOGIN ended, not this chat's membership: raise the app's existing session-ended
        // path (banner + draft hand-back; the installed auth channel wipes the account cache via
        // clearAll, after the snapshot). No "removed from chat" purge/toast.
        notifySessionEnded();
      } else onRevokedRef.current(chatId);
      return;
    }
    if (frame.type === "refetch") {
      if (isActive) void attachLatestRef.current?.(true);
      return;
    }
    if (frame.type === "sent") {
      unackedRef.current.get(chatId)?.delete(frame.tempId);
      if (isActive) {
        stampLive(frame.message.id);
        commitLog(chatId, (prev) => upsertById(prev, frame.message, frame.tempId), { src: "live" });
      }
      onActiveMessageRef.current?.(frame.message); // my own send → refresh this chat's sidebar row
      return;
    }
    if (frame.type === "error") {
      // A refused send stops being resent -- but only once the user can SEE the refusal. For a chat
      // that is no longer on screen the entry is kept: re-entering the chat resends it (same tempId)
      // and a repeated refusal then lands on screen as "not sent -- retry". Never a silent loss.
      if (!isActive) return;
      if (frame.tempId) unackedRef.current.get(chatId)?.delete(frame.tempId);
      onToastRef.current(ERROR_COPY[frame.code] ?? "something went wrong");
      if (frame.tempId) {
        // ...and turn its bubble into "not sent -- retry / edit".
        const tid = frame.tempId;
        commitLog(chatId, (prev) => prev.map((b) => (b.tempId === tid && b.id === tid ? { ...b, pending: false, sendFailed: true } : b)), { src: "live" });
      }
      if (frame.code === "cannot_edit") revertRefusedEdit(chatId, frame.messageId);
      // A rate-limited EDIT was refused too: roll its optimistic body back (never FIFO-guess: only with an exact id).
      else if (frame.code === "rate_limited" && frame.op === "edit" && frame.messageId) revertRefusedEdit(chatId, frame.messageId);
      return;
    }
    if (!isActive) return; // every other frame only concerns the chat on screen
    if (frame.type === "message") {
      stampLive(frame.message.id);
      // A live message belongs at the tail. In a DETACHED window (hasNewer) the tail
      // isn't loaded, so appending would render it out of context → skip (and never cache
      // it); the unread badge + "jump to latest" surface it. Otherwise append (dedupe by id).
      if (!hasNewerRef.current) {
        const before = logStateRef.current;
        const next = commitLog(chatId, (prev) => (prev.some((b) => b.id === frame.message.id) ? prev : upsertById(prev, frame.message)), { src: "live" });
        if (next && next !== before && atBottomRef.current) sendRead(next);
        // Announce only a row that was NOT in the log, from someone else, still alive: a
        // duplicate frame, our own send and any fetched/cached row stay silent.
        if (next && next !== before && frame.message.senderId !== meIdRef.current && !frame.message.isDeleted) onIncomingRef.current?.(frame.message);
      }
      if (frame.message.senderId !== meIdRef.current) {
        void maybeNotify(resolveSenderNameRef.current(frame.message.senderId), frame.message.body, meIdRef.current ?? "", frame.message.chatId);
      }
      onActiveMessageRef.current?.(frame.message); // realtime sidebar preview for the open chat
    } else if (frame.type === "presence_snapshot") {
      setOnline(new Set(frame.online));
      setAway(new Set(frame.away ?? []));
    } else if (frame.type === "presence") {
      setOnline((prev) => {
        const next = new Set(prev);
        if (frame.online) next.add(frame.userId); else next.delete(frame.userId);
        return next;
      });
      setAway((prev) => {
        const next = new Set(prev);
        if (frame.online && frame.away) next.add(frame.userId); else next.delete(frame.userId);
        return next;
      });
    } else if (frame.type === "typing") {
      setPeerTyping(frame.on);
      if (typingTimerRef.current != null) clearTimeout(typingTimerRef.current);
      if (frame.on) typingTimerRef.current = window.setTimeout(() => setPeerTyping(false), TYPING_TTL_MS);
    } else if (frame.type === "read_receipt") {
      setPeerLastReadAt((prev) => Math.max(prev, frame.upTo));
    } else if (frame.type === "edited" || frame.type === "deleted" || frame.type === "reaction") {
      stampLive(frame.id);
      const isMine = frame.type === "reaction" && frame.userId === meIdRef.current;
      if (frame.type === "edited") settleEdit(frame.id, frame.body, frame.editedAt);
      if (frame.type === "deleted") liveDeletedRef.current.add(frame.id);
      commitLog(chatId, (prev) => applyRowFrame(prev, frame, isMine), { src: "live" });
      // W2: a detached view never writes rows through commitLog, so patch the cached row.
      const tok = tokRef.current;
      if (hasNewerRef.current && tok && tok.chatId === chatId) patchT(tok, (e) => ({ ...e, messages: applyRowFrame(e.messages, frame, isMine) }));
      if (frame.type === "deleted") onMessageDeletedRef.current(frame.id);
    }
  }, [sendRead, stampLive, commitLog, revertRefusedEdit, settleEdit]);

  const sendTyping = useCallback((active: boolean) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (socketChatRef.current !== activeRef.current) return;
    if (active === sentTypingRef.current) return;
    sentTypingRef.current = active;
    ws.send(JSON.stringify({ type: "typing", on: active }));
  }, []);

  const sendAway = useCallback((awayNow: boolean) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "away", away: awayNow }));
  }, []);
  useEffect(() => {
    function onVis() { sendAway(document.visibilityState !== "visible"); }
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [sendAway]);

  // On return to the tab, if the open chat is pinned to the bottom, ack whatever
  // arrived while away (the visibility gate suppressed it live). A scrolled-up user
  // isn't auto-acked. (The view runs its own focus/visibility listeners for the
  // sidebar-list refresh — these are independent.)
  useEffect(() => {
    function catchUpRead() {
      if (document.visibilityState !== "visible") return;
      if (activeRef.current && atBottomRef.current) sendRead(logStateRef.current);
    }
    function onFocus() { catchUpRead(); }
    function onVisible() { if (document.visibilityState === "visible") catchUpRead(); }
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sendRead]);

  // Drain the ACTIVE chat's outbox, in order, over its open socket. A item leaves the
  // queue only after `ws.send` returned without throwing, so a close race (readyState
  // CLOSING, or a throw) leaves it queued for the next open instead of dropping it.
  // The flushed send reuses the tempId minted at enqueue time; the server dedupes on
  // (senderId, tempId), and a send left unacked by a drop is resent with that same id.
  const flushOutbox = useCallback((forChat?: string) => {
    const chatId = activeRef.current;
    const ws = socketRef.current;
    const myId = meIdRef.current;
    // The one socket belongs to the active chat: a caller bound to another chat sends nothing.
    if (forChat !== undefined && forChat !== chatId) return;
    if (socketChatRef.current !== chatId) return; // the socket still serves the chat just left
    // Edits/deletes/sends do NOT depend on the live tail: only the socket gates a flush.
    if (!chatId || !ws || ws.readyState !== WebSocket.OPEN || !myId) return;
    const q = outboxRef.current.get(chatId);
    if (!q || q.length === 0) return;
    let changed = false;
    let sentNew = false;
    while (q.length > 0) {
      const item = q[0];
      try {
        if (item.kind === "send") {
          ws.send(sendFrame(item));
        } else if (item.kind === "edit") {
          ws.send(JSON.stringify({ type: "edit", id: item.id, body: item.body }));
        } else {
          ws.send(JSON.stringify({ type: "delete", id: item.id }));
        }
      } catch { break; }
      q.shift();
      changed = true;
      if (item.kind === "send") {
        const un = unackedRef.current.get(chatId) ?? new Map<string, SendItem>();
        un.set(item.tempId, item);
        unackedRef.current.set(chatId, un);
        const optimistic = optimisticBubble(item, chatId, myId);
        commitLog(chatId, (prev) => (prev.some((b) => b.tempId === item.tempId) ? prev : [...prev, optimistic]), { src: "local" });
        atBottomRef.current = true;
        sentNew = true;
        onActiveMessageRef.current?.(optimistic, true); // device-clock timestamp: preview only, never ordering
      } else if (item.kind === "edit") {
        const cur = logStateRef.current.find((b) => b.id === item.id);
        if (cur && !editBaselineRef.current.has(item.id)) editBaselineRef.current.set(item.id, { body: cur.body, editedAt: cur.editedAt });
        inflightEditsRef.current.push({ id: item.id, body: item.body });
        stampLive(item.id); // like an acked send: an in-flight edit beats an older fetched copy
        commitLog(chatId, (prev) => prev.map((b) => (b.id === item.id ? { ...b, body: item.body, editedAt: item.editedAt, editFailed: undefined } : b)), { src: "local" });
      }
    }
    if (q.length === 0) outboxRef.current.delete(chatId);
    if (changed) bumpOutbox();
    // A new message went out from a detached view: bring the live tail in so it is seen.
    if (sentNew && hasNewerRef.current) jumpAfterSendRef.current();
  }, [bumpOutbox, commitLog, stampLive]);
  flushOutboxRef.current = flushOutbox;

  // After a (re)connect, BEFORE the outbox flush (so order is kept): resend every send that
  // left the outbox but was never acked, with its original tempId. A send that did land is
  // re-acked by the server (no second insert/broadcast); the ack merges by tempId/id, so a
  // bubble never shows twice. Re-creates the optimistic bubble if a chat switch dropped it.
  const resendUnacked = useCallback((forChat?: string) => {
    const chatId = activeRef.current;
    const ws = socketRef.current;
    const myId = meIdRef.current;
    if (forChat !== undefined && forChat !== chatId) return; // the one socket belongs to the active chat
    if (socketChatRef.current !== chatId) return;
    if (!chatId || !ws || ws.readyState !== WebSocket.OPEN || !myId) return;
    const pending = unackedRef.current.get(chatId);
    if (!pending || pending.size === 0) return;
    for (const item of [...pending.values()]) {
      // The server remembers (sender, tempId) for 24 h. An older unacked send may already
      // be in history, and a resend could then post it twice: never auto-resend it; say
      // "couldn't confirm" so the user checks before retrying.
      if (Date.now() - item.createdAt > UNACKED_MAX_AGE_MS) {
        pending.delete(item.tempId);
        commitLog(chatId, (prev) => prev.map((b) => (b.tempId === item.tempId && b.id === item.tempId ? { ...b, pending: false, sendFailed: true, unconfirmed: true } : b)), { src: "local" });
        continue;
      }
      try { ws.send(sendFrame(item)); } catch { break; }
      const optimistic = optimisticBubble(item, chatId, myId);
      commitLog(chatId, (prev) => (prev.some((b) => b.tempId === item.tempId) ? prev : [...prev, optimistic]), { src: "local" });
    }
  }, [commitLog]);

  // Open exactly ONE socket to the active chat; reload history on select. The view's
  // per-chat UI resets (menus/selection/etc.) live in a SEPARATE view-side effect.
  useEffect(() => {
    // The refs that gate writes (activeRef, the log mirror, the flags, the token) and the
    // render-visible per-chat state were already reset by the render-phase switch and the
    // layout effect above; only the socket-side bookkeeping is reset here.
    sentTypingRef.current = false;
    sentReadUpToRef.current = 0;
    revokedRef.current = false;
    inflightEditsRef.current = [];
    editBaselineRef.current.clear();
    staleEditsRef.current.clear();
    liveStampRef.current.clear();
    liveDeletedRef.current.clear();
    if (typingTimerRef.current != null) { clearTimeout(typingTimerRef.current); typingTimerRef.current = null; }
    if (!activeId) return;
    const chatId = activeId;
    // Grab (and clear) a pending ?m deep-link jump for THIS chat synchronously, so a
    // fast switch away before history loads can't leak it into the next chat's load.
    const pendingJump = pendingJumpRef.current;
    pendingJumpRef.current = null;

    let cancelled = false;
    const ftok = tokRef.current; // the fetch-start token (set by the layout effect for THIS entry)
    setConnected(false);
    loadingNewerRef.current = false;
    prependingRef.current = false;
    tailWantedRef.current = null;
    prependRestoreRef.current = null;
    const loadStartSeq = liveSeqRef.current; // live frames stamped after this beat the fetched rows
    const E = entryRef.current; // the cache as it was at entry (warm), or null (cold)
    // ---- revalidation (a warm entry) -----------------------------------------------------
    // P0 = the newest page. A gap is judged against the ENTRY snapshot (the live log may
    // already hold frames / flushed sends), then up to 3 older pages are swept while the cache
    // reaches below the fetched range; one range-replace merge makes the window server truth.
    let revalStatus: "idle" | "running" | "failed" = "idle";
    let revalTimer: number | null = null;
    async function revalidate(retry = 0): Promise<void> {
      if (!E || !ftok) return;
      const gen = ++revalGenRef.current;
      revalAcRef.current?.abort(); // a superseded run
      if (revalTimer != null) { clearTimeout(revalTimer); revalTimer = null; }
      const st = beginWork(); // aborted by clearAll(); done() below, else the scope leaks it
      const ac = new AbortController();
      revalAcRef.current = ac;
      const onAbort = () => ac.abort();
      st.signal.addEventListener("abort", onAbort, { once: true });
      if (st.signal.aborted) ac.abort();
      revalStatus = "running";
      const alive = () => activeRef.current === chatId && revalGenRef.current === gen && valid(ftok);
      const fail = (retryAfterMs?: number) => {
        revalStatus = "failed";
        if (retry < CATCHUP_MAX_RETRIES) revalTimer = window.setTimeout(() => { revalTimer = null; if (alive()) void revalidate(retry + 1); }, retryDelay(retry, Math.random, retryAfterMs));
      };
      const live = liveSince(liveSeqRef.current);
      try {
        const p0 = await loadHistory(base, chatId, undefined, { signal: ac.signal });
        if (!alive()) return;
        if (!p0.ok) {
          if (isForbidden(p0)) { onRevokedRef.current(chatId); return; }
          if (isUnauthorized(p0)) return; // the session ended: nothing to retry
          fail(retryAfterOf(p0));
          return;
        }
        if (hasNewerRef.current) { revalStatus = "idle"; return; } // jumped away: never replace that window
        const P0 = p0.data;
        const ceilOf = (rows: Message[]) => rows.reduce((hi, m) => Math.max(hi, m.createdAt), -Infinity);
        const gap = P0.length === HISTORY_PAGE && !!E.newest && E.newest.createdAt < P0[0].createdAt && !P0.some((m) => m.id === E.newest!.id);
        // Keep the reader where they are across the commit (their anchor row survives a
        // range-replace unless the server purged it; applyScroll then falls back to the bottom).
        const keepPlace = () => { if (!atBottomRef.current && anchorRef.current && !anchorRef.current.atBottom) restoreRef.current = anchorRef.current; };
        if (gap) {
          // A gap means the cache and P0 do not touch: the merge drops EVERY cached row, so the
          // reader's anchor row is gone by construction. Go to the bottom.
          restoreRef.current = "bottom"; atBottomRef.current = true;
          commitLog(chatId, (cur) => mergeRange(cur, P0, P0[0].createdAt, ceilOf(P0), live, E, { dropEntryBelowFloor: true }), { src: "fetch", hasMore: true, tok: ftok, verified: true });
          if (atBottomRef.current) sendRead(logStateRef.current);
          revalStatus = "idle";
          return;
        }
        const pages: Message[][] = [P0];
        let sweepFailed = false;
        const badCursors = new Set<string>(); // ids the server called unknown (purged between pages)
        // I2: the cursor and the "is it full" test ALWAYS come from pages[0], the oldest page.
        while (pages[0].length === HISTORY_PAGE && !!E.oldest && E.oldest.createdAt < pages[0][0].createdAt && pages.length < 4) {
          const cursor = cursorRow(pages[0].filter((m) => !badCursors.has(m.id))); // I3: oldest NON-deleted row
          if (!cursor) break;
          const pk = await loadHistory(base, chatId, cursor.id, { signal: ac.signal });
          if (!alive()) return;
          if (hasNewerRef.current) { revalStatus = "idle"; return; } // jumped away during the sweep
          if (!pk.ok) {
            if (isForbidden(pk)) { onRevokedRef.current(chatId); return; }
            if (isUnauthorized(pk)) return;
            sweepFailed = true;
            break;
          }
          if (pk.unknown) {
            // found:false proves the id is not a row of the room: try the next safe cursor
            // (bounded); never prepend the newest page.
            badCursors.add(cursor.id);
            if (badCursors.size >= OLDER_CURSOR_TRIES) { sweepFailed = true; break; }
            continue;
          }
          pages.unshift(pk.data);
        }
        const byId = new Map<string, Message>();
        for (const m of pages.flat()) byId.set(m.id, m); // pages may overlap by the deleted rows before a cursor
        const fetched = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
        const floor = pages[0].length === HISTORY_PAGE ? pages[0][0].createdAt : -Infinity;
        const ceil = ceilOf(fetched);
        if (hasNewerRef.current) { revalStatus = "idle"; return; } // jumped away: never merge into that window
        const keptBelow = logStateRef.current.some((b) => !isUnconfirmed(b) && !b.queued && b.createdAt < floor && !live.isLive(b.id));
        keepPlace();
        commitLog(chatId, (cur) => mergeRange(cur, fetched, floor, ceil, live, E), { src: "fetch", hasMore: floor !== -Infinity || keptBelow, tok: ftok, verified: true });
        if (atBottomRef.current) sendRead(logStateRef.current);
        if (sweepFailed) fail(); else revalStatus = "idle";
      } finally {
        st.signal.removeEventListener("abort", onAbort);
        st.done();
        if (revalAcRef.current === ac) revalAcRef.current = null;
      }
    }

    if (E) {
      void revalidate();
      if (pendingJump) requestAnimationFrame(() => { if (activeRef.current === chatId) void jumpToMessage(pendingJump); });
    } else loadHistory(base, chatId).then((res) => {
      if (cancelled) return;
      setLoadingHistory(false);
      if (!res.ok) {
        // 403 = no longer a member: close the chat with the revoked copy, no retry loop.
        if (isForbidden(res)) { onRevokedRef.current(chatId); return; }
        setHistoryError(true);
        return;
      }
      const hist = res.data;
      // Keep in-flight (flushed, un-acked) bubbles and live rows: a fast socket can flush the
      // outbox / deliver frames before this read lands, and it must not wipe them.
      const live = liveSince(loadStartSeq);
      const full = hist.length >= HISTORY_PAGE;
      const floor = full ? hist[0].createdAt : -Infinity;
      const ceil = hist.reduce((hi, m) => Math.max(hi, m.createdAt), -Infinity);
      commitLog(chatId, (prev) => mergeRange(prev, hist, floor, ceil, live, null), { src: "fetch", hasMore: full, detached: false, tok: ftok, verified: true });
      if (hist.length > 0) sendRead(hist.map((m) => ({ ...m })));
      if (pendingJump) requestAnimationFrame(() => { if (!cancelled && activeRef.current === chatId) void jumpToMessage(pendingJump); });
    });

    function clearReconnect() {
      if (reconnectRef.current.timer != null) {
        clearTimeout(reconnectRef.current.timer);
        reconnectRef.current.timer = null;
      }
    }

    // ---- reconnect catch-up -------------------------------------------------------
    // After every open but the first: fetch what was missed (?after=<newest confirmed id>,
    // paging until short, bounded), merge by id, then reconcile edits whose answer was lost
    // with the old socket. Runs AFTER the unacked resend and the outbox flush (see onopen).
    let catchGen = 0;
    let catchTimer: number | null = null;
    const newestConfirmedId = (): string | null => {
      const list = logStateRef.current;
      for (let i = list.length - 1; i >= 0; i--) if (!isUnconfirmed(list[i]) && !list[i].queued) return list[i].id;
      return null;
    };
    async function catchUp(retry = 0): Promise<void> {
      const gen = ++catchGen;
      if (catchTimer != null) { clearTimeout(catchTimer); catchTimer = null; } // a newer run supersedes a pending retry
      const startSeq = liveSeqRef.current; // live frames stamped after this beat any fetched row
      const live = liveSince(startSeq);
      const alive = () => !cancelled && activeRef.current === chatId && catchGen === gen;
      const again = (retryAfterMs?: number) => {
        if (retry >= CATCHUP_MAX_RETRIES || !alive()) return;
        if (catchTimer != null) clearTimeout(catchTimer);
        catchTimer = window.setTimeout(() => { catchTimer = null; void catchUp(retry + 1); }, retryDelay(retry, Math.random, retryAfterMs));
      };
      // A detached (jumped) window has no live tail to extend; the user pages forward instead.
      if (hasNewerRef.current) return;
      let anchor = newestConfirmedId();
      let rows: Message[] = [];
      let replaceWithNewest = anchor == null; // nothing to anchor on: take the newest page
      let overflow = false;
      for (let page = 0; anchor != null && page < CATCHUP_MAX_PAGES; page++) {
        const res = await loadHistoryAfter(base, chatId, anchor);
        if (!alive()) return;
        if (!res.ok) { if (isForbidden(res)) onRevokedRef.current(chatId); else again(retryAfterOf(res)); return; }
        if (res.unknown) { replaceWithNewest = true; break; } // our anchor is gone: reconcile on the newest page
        rows = rows.concat(res.data);
        if (res.data.length < HISTORY_PAGE) break;
        anchor = res.data[res.data.length - 1].id;
        if (page === CATCHUP_MAX_PAGES - 1) overflow = true;
      }
      let fetched = rows;
      if (replaceWithNewest || overflow) {
        const res = await loadHistory(base, chatId);
        if (!alive()) return;
        if (!res.ok) { if (isForbidden(res)) onRevokedRef.current(chatId); else again(retryAfterOf(res)); return; }
        fetched = res.data;
        commitLog(chatId, (prev) => keepLocalOwn(fetched, prev, live), { src: "fetch", hasMore: fetched.length >= HISTORY_PAGE });
        if (overflow) onToastRef.current("lots of new messages while you were away — showing the latest");
      } else if (rows.length > 0) {
        commitLog(chatId, (prev) => mergeCatchUp(prev, rows, live), { src: "fetch" });
      }
      if (!(await reconcileStaleEdits(fetched, alive, live.isLive))) { if (alive()) again(); return; }
      if (!alive()) return;
      if (atBottomRef.current) sendRead(logStateRef.current);
    }
    // Edits that were in flight when the old socket closed: the server's state replaces the
    // optimistic text (the answer to those frames is lost; it either landed or it did not).
    // Skips an id re-sent on THIS socket (answer pending) or still queued. Resolves false if a
    // lookup failed (the caller retries the whole catch-up; the entries are kept).
    async function reconcileStaleEdits(fetched: Message[], alive: () => boolean, isLive: (id: string) => boolean): Promise<boolean> {
      const stale = staleEditsRef.current;
      if (stale.size === 0) return true;
      const queued = outboxRef.current.get(chatId) ?? [];
      const mine = new Map(fetched.map((m) => [m.id, m]));
      for (const [id, baseline] of [...stale]) {
        if (inflightEditsRef.current.some((e) => e.id === id) || queued.some((i) => i.kind !== "send" && i.id === id)) { stale.delete(id); continue; }
        if (isLive(id)) { stale.delete(id); continue; } // a live frame already gave the newest state
        let server: Message | undefined = mine.get(id);
        if (!server) {
          try {
            const around = await loadHistoryAround(base, chatId, id);
            if (!alive()) return true;
            // Only a SUCCESSFUL response may say "gone" (loadHistoryAround rejects otherwise).
            server = around.found ? around.messages.find((m) => m.id === id) : undefined;
          } catch { return false; } // unknown: retry later (counted against the cap), never "gone"
        }
        stale.delete(id);
        if (isLive(id)) continue; // a live frame landed during the lookup
        const next = server ?? baseline; // gone from the server: fall back to the last confirmed text
        commitLog(chatId, (prev) => prev.map((b) => (b.id === id && !b.isDeleted
          ? { ...b, body: next.body, editedAt: next.editedAt, ...(server ? { isDeleted: server.isDeleted } : {}), editFailed: undefined }
          : b)), { src: "fetch" });
      }
      return true;
    }

    // ---- socket lifecycle ---------------------------------------------------------
    let opens = 0;
    let failedOpens = 0; // consecutive closes without an open in between
    let stopped = false; // session ended: never reconnect
    let hb: ReturnType<typeof startHeartbeat> | null = null;
    const stopHb = () => { hb?.stop(); hb = null; };
    const unsubEnded = subscribeSessionEnded(() => {
      stopped = true;
      clearReconnect();
      stopHb();
      const ws = socketRef.current;
      if (ws) { ws.onclose = null; try { ws.close(); } catch { /* already closed */ } }
      setConnected(false);
    });

    // The socket closed (or was declared dead by the heartbeat).
    function handleClosed(): void {
      stopHb();
      if (cancelled || closingRef.current || stopped || activeRef.current !== chatId) return;
      setConnected(false);
      sentTypingRef.current = false;
      // Unanswered edits have an unknown outcome now: remember them for the catch-up,
      // which replaces their optimistic text with the server's.
      for (const e of inflightEditsRef.current) {
        const b = editBaselineRef.current.get(e.id);
        if (b && !staleEditsRef.current.has(e.id)) staleEditsRef.current.set(e.id, b);
      }
      inflightEditsRef.current = [];
      editBaselineRef.current.clear();
      // Membership was revoked -> don't reconnect (the /ws gate would reject us now).
      if (revokedRef.current) return;
      failedOpens++;
      if (failedOpens % PROBE_AFTER_FAILED_OPENS === 0) void probeSession(base); // 401 -> sessionEnded -> stop
      clearReconnect();
      reconnectRef.current.timer = window.setTimeout(connect, retryDelay(reconnectRef.current.attempts++));
    }

    function connect() {
      if (cancelled || stopped || hasSessionEnded() || activeRef.current !== chatId) return;
      closingRef.current = false;
      const ws = new WebSocket(wsUrl(base, chatId));
      socketRef.current = ws;
      socketChatRef.current = chatId;
      ws.onopen = () => {
        if (cancelled || socketRef.current !== ws) return;
        reconnectRef.current.attempts = 0;
        failedOpens = 0;
        const reopened = opens++ > 0;
        setConnected(true);
        stopHb();
        hb = startHeartbeat(ws, () => {
          // No pong: the connection is dead. Detach it (closing a dead TCP connection can
          // take minutes to report) and reconnect now.
          ws.onclose = null; ws.onmessage = null;
          try { ws.close(); } catch { /* already closed */ }
          handleClosed();
        });
        // Order matters: unacked resend, then outbox flush, then the catch-up merge by id.
        resendUnacked(chatId);
        flushOutbox(chatId);
        sentReadUpToRef.current = 0;
        if (atBottomRef.current) sendRead(logStateRef.current);
        if (typeof document !== "undefined") sendAway(document.visibilityState !== "visible");
        if (reopened) void catchUp();
        if (revalStatus === "failed") void revalidate(); // the warm entry's revalidation never landed
      };
      ws.onmessage = (ev) => {
        if (cancelled) return;
        if (hb?.onFrame(ev.data)) return;
        try { applyFrame(JSON.parse(ev.data as string) as Frame, chatId); } catch { /* ignore junk */ }
      };
      ws.onclose = () => { if (socketRef.current === ws) handleClosed(); };
    }

    connect();

    const onWake = () => {
      if (cancelled || closingRef.current || revokedRef.current || activeRef.current !== chatId) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const ws = socketRef.current;
      if (stopped) return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        clearReconnect();
        reconnectRef.current.attempts = 0;
        connect();
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("online", onWake);
      document.addEventListener("visibilitychange", onWake);
    }

    return () => {
      cancelled = true;
      closingRef.current = true;
      revalGenRef.current++; // no run of this entry may commit any more
      revalAcRef.current?.abort();
      if (revalTimer != null) clearTimeout(revalTimer);
      clearReconnect();
      stopHb();
      unsubEnded();
      if (catchTimer != null) clearTimeout(catchTimer);
      reconnectRef.current.attempts = 0;
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onWake);
        document.removeEventListener("visibilitychange", onWake);
      }
      const ws = socketRef.current;
      socketRef.current = null;
      socketChatRef.current = null;
      if (ws) { ws.onclose = null; try { ws.close(); } catch { /* already closed */ } }
    };
  }, [base, activeId, applyFrame, sendRead, flushOutbox, resendUnacked, liveSince, commitLog]);

  function enqueue(chatId: string, item: OutboxItem): boolean {
    const q = outboxRef.current.get(chatId) ?? [];
    if (q.length >= OUTBOX_MAX) { onToastRef.current(OUTBOX_FULL_COPY); return false; }
    q.push(item);
    outboxRef.current.set(chatId, q);
    bumpOutbox();
    return true;
  }
  /** Drop queued items for a message (a newer edit/delete supersedes them). */
  function dropQueued(chatId: string, id: string, kinds: Array<OutboxItem["kind"]>) {
    const q = outboxRef.current.get(chatId);
    if (!q) return;
    const kept = q.filter((i) => !(kinds.includes(i.kind) && "id" in i && i.id === id));
    if (kept.length === q.length) return;
    if (kept.length === 0) outboxRef.current.delete(chatId); else outboxRef.current.set(chatId, kept);
  }
  /** After enqueueing: try to flush now; report whether the item actually left the queue. */
  function settle(chatId: string, item: OutboxItem): SendResult {
    flushOutbox();
    return outboxRef.current.get(chatId)?.includes(item) ? "queued" : "sent";
  }

  function send(body: string, replyToId?: string | null): SendResult {
    if (!activeId || !me) {
      onToastRef.current("couldn't send — you're not signed in to this chat yet");
      return "rejected";
    }
    if (!body.trim() || body.length > MAX_BODY) return "rejected";
    const chatId = activeId;
    const tempId = `t-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const parent = replyToId ? messages.find((m) => m.id === replyToId && !m.isDeleted) : undefined;
    const replyTo = parent ? { id: parent.id, senderId: parent.senderId, body: parent.body.slice(0, 120) } : null;
    const item: OutboxItem = { kind: "send", tempId, body, replyToId: replyToId ?? null, replyTo, createdAt: Date.now() };
    if (!enqueue(chatId, item)) return "rejected";
    atBottomRef.current = true;
    input.consumeReply();
    // The socket decides, not the view: with it OPEN the message goes out now even from a
    // detached window (the server has it whatever happens next), and the flush then
    // jumps to the live tail; with it closed the item stays queued (and visible).
    return settle(chatId, item);
  }

  /** "not sent -- retry": re-send a refused bubble with the SAME tempId. The failed bubble
   *  is dropped first; the flush (or the queued overlay while offline) recreates it. */
  function retrySend(m: Bubble): SendResult {
    if (!activeId || !m.tempId || !m.sendFailed) return "rejected";
    const chatId = activeId;
    const tid = m.tempId;
    const item: SendItem = { kind: "send", tempId: tid, body: m.body, replyToId: m.replyToId ?? null, replyTo: m.replyTo ?? null, createdAt: m.createdAt };
    if (!enqueue(chatId, item)) return "rejected";
    commitLog(chatId, (prev) => prev.filter((b) => !(b.tempId === tid && b.id === tid)), { src: "local" });
    return settle(chatId, item);
  }
  /** "not sent -- edit": drop the failed bubble and hand its text back for the composer. */
  function discardFailedSend(m: Bubble): string {
    const tid = m.tempId;
    if (tid) {
      if (activeId) {
        unackedRef.current.get(activeId)?.delete(tid);
        commitLog(activeId, (prev) => prev.filter((b) => !(b.tempId === tid && b.id === tid)), { src: "local" });
      }
    }
    return m.body;
  }

  function sendEdit(m: Bubble, body: string): SendResult {
    const trimmed = body.trim();
    if (!trimmed || trimmed === m.body || trimmed.length > MAX_BODY || !activeId) return "rejected";
    const chatId = activeId;
    dropQueued(chatId, m.id, ["edit"]);
    const item: OutboxItem = { kind: "edit", id: m.id, body: trimmed, editedAt: Date.now() };
    if (!enqueue(chatId, item)) return "rejected";
    return settle(chatId, item);
  }
  function sendDelete(m: Bubble): SendResult {
    if (!activeId) return "rejected";
    const chatId = activeId;
    dropQueued(chatId, m.id, ["edit", "delete"]);
    const item: OutboxItem = { kind: "delete", id: m.id };
    if (!enqueue(chatId, item)) return "rejected";
    return settle(chatId, item);
  }
  function sendDeleteMany(ms: Bubble[]): SendResult {
    if (!activeId || ms.length === 0) return "rejected";
    const chatId = activeId;
    const ids = new Set(ms.map((m) => m.id));
    // One capacity check for the whole action (queued items for these messages are about
    // to be superseded, so they don't count): if it can't all fit, queue nothing.
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // Only queued work is capped; online deletes go straight out, any number of them.
      const held = (outboxRef.current.get(chatId) ?? []).filter((i) => !((i.kind === "edit" || i.kind === "delete") && ids.has(i.id))).length;
      if (held + ms.length > OUTBOX_MAX) { onToastRef.current(OUTBOX_FULL_COPY); return "rejected"; }
    }
    let result: SendResult = "sent";
    for (const m of ms) if (sendDelete(m) === "queued") result = "queued";
    return result;
  }
  function sendReact(m: Bubble, emoji: string) {
    if (m.pending || m.isDeleted) return;
    const ws = socketRef.current;
    const chatId = activeRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !chatId) return;
    if (socketChatRef.current !== chatId) return; // the socket still serves the chat just left
    stampLive(m.id); // my own reaction beats a fetched copy that predates the server's answer
    commitLog(chatId, (prev) => prev.map((b) => {
      if (b.id !== m.id) return b;
      const mineNow = (b.reactions ?? []).find((r) => r.emoji === emoji)?.mine ?? false;
      return { ...b, reactions: applyReaction(b.reactions, emoji, !mineNow, true) };
    }), { src: "local" });
    ws.send(JSON.stringify({ type: "react", id: m.id, emoji }));
  }

  const registerRow = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) rowsRef.current.set(id, el);
    else rowsRef.current.delete(id);
  }, []);

  // Scroll a loaded message into view + flash it once it lands on screen (the smooth
  // scroll is async, so the flash starts on arrival via an IntersectionObserver).
  function flashRow(id: string): boolean {
    const el = rowsRef.current.get(id);
    if (!el) return false;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    let flashed = false;
    const flash = () => {
      if (flashed) return;
      flashed = true;
      el.classList.add("is-flash");
      const done = () => { el.classList.remove("is-flash"); el.removeEventListener("animationend", done); };
      el.addEventListener("animationend", done);
      window.setTimeout(done, FLASH_MS + 500);
    };
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { io.disconnect(); flash(); }
    }, { root: logRef.current, threshold: 0.5 });
    io.observe(el);
    window.setTimeout(() => { io.disconnect(); flash(); }, 1500);
    return true;
  }

  // Jump to any message by id: if loaded, scroll + flash. Otherwise fetch a window
  // AROUND it (historyAround, O(1)), replace the log (detached when hasNewer), flash
  // once it renders. Toast if it can't be found.
  async function jumpToMessage(id: string): Promise<void> {
    if (flashRow(id)) return;
    const chatId = activeRef.current;
    if (!chatId) return;
    let around;
    try { around = await loadHistoryAround(base, chatId, id); }
    catch { onToastRef.current("couldn't load that message"); return; }
    if (activeRef.current !== chatId) return;
    if (!around.found) { onToastRef.current("message not found"); return; }
    prependingRef.current = true;
    // Flags and rows in ONE commit, flags first: a detached window is never cached as the tail.
    commitLog(chatId, (prev) => keepLocalOwn(around.messages, prev), { src: "fetch", hasMore: around.hasOlder, detached: around.hasNewer });
    if (!around.hasNewer) { setSentUnseen(false); flushOutbox(); }
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    tailWantedRef.current = null; // a tail tap recorded during the jump's window must not replay later
    prependingRef.current = false;
    flashRow(id);
  }

  // Snap back to the live tail from a detached window: reload the newest page + reattach.
  // Resolves true once attached. `silent` leaves the failure toast to the caller.
  const attachLatest = useCallback(async (silent: boolean): Promise<boolean> => {
    const chatId = activeRef.current;
    if (!chatId) return false;
    const live = liveSince(liveSeqRef.current); // live frames after this point beat the fetched pages
    const histRes = await loadHistory(base, chatId);
    if (activeRef.current !== chatId) return false;
    if (!histRes.ok) { if (!silent) onToastRef.current("couldn't load the latest messages. try again."); return false; }
    const hist = histRes.data;
    // Local bubbles (a just-sent message still pending, or acked but not yet in this
    // page) survive the reload.
    commitLog(chatId, (prev) => keepLocalOwn(hist, prev, live), { src: "fetch", hasMore: hist.length >= 50, detached: false });
    atBottomRef.current = true;
    if (hist.length > 0) sendRead(hist.map((m) => ({ ...m })));
    markAttached(); // flushes anything queued while detached
    // Catch a peer message that landed AFTER the page above was read but was suppressed while
    // we were still detached (as loadNewer does): pull the newest page again and merge it in.
    const tailRes = await loadHistory(base, chatId);
    if (activeRef.current !== chatId) return false;
    if (tailRes.ok && tailRes.data.length > 0) {
      const tail = tailRes.data;
      commitLog(chatId, (prev) => mergeCatchUp(prev, tail, live), { src: "fetch" });
    }
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    return true;
  }, [base, sendRead, markAttached, liveSince, commitLog]);
  attachLatestRef.current = attachLatest;
  const jumpToLatest = useCallback(async () => { await attachLatest(false); }, [attachLatest]);

  // After a send from a detached window: attach the live tail. If that fails the message
  // is STILL sent -- say so, with the jump as the action (never a silent invisible send).
  jumpAfterSendRef.current = () => {
    if (jumpingAfterSendRef.current) return;
    jumpingAfterSendRef.current = true;
    const sentIn = activeRef.current; // the user may switch chats while the jump loads
    void attachLatest(true)
      .then((ok) => { if (!ok && sentIn && activeRef.current === sentIn) setSentUnseen(true); })
      .finally(() => { jumpingAfterSendRef.current = false; });
  };

  // Retry a failed initial history load for the open chat.
  const retryHistory = useCallback(async () => {
    const chatId = activeRef.current;
    if (!chatId) return;
    setHistoryError(false);
    setLoadingHistory(true);
    const ftok = tokRef.current;
    const res = await loadHistory(base, chatId);
    if (activeRef.current !== chatId) return;
    setLoadingHistory(false);
    if (!res.ok) {
      if (isForbidden(res)) { onRevokedRef.current(chatId); return; }
      setHistoryError(true);
      return;
    }
    const hist = res.data;
    // A live frame may have landed while the load failed; keep it, add history.
    commitLog(chatId, (prev) => mergeRows(prev, hist, "prepend"), { src: "fetch", hasMore: hist.length >= 50, detached: false, tok: ftok, verified: true });
    if (hist.length > 0) sendRead(hist.map((m) => ({ ...m })));
  }, [base, sendRead, commitLog]);

  const queuedCount = useCallback(() => {
    let n = 0;
    for (const q of outboxRef.current.values()) n += q.length;
    return n;
  }, []);

  const queuedByChat = useMemo(() => {
    const out = new Map<string, number>();
    for (const [id, q] of outboxRef.current) if (q.length > 0) out.set(id, q.length);
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outboxTick]);

  // What the view renders: the loaded log, with this chat's queued edits/deletes laid
  // over their messages and its queued sends appended as pending bubbles. Derived (not
  // stored) so a chat switch -- which reloads `messages` -- still shows that chat's own
  // queue and no other's.
  const shown = useMemo<Bubble[]>(() => {
    const q = activeId ? outboxRef.current.get(activeId) : undefined;
    if (!q || q.length === 0 || !me) return messages;
    const edits = new Map<string, Extract<OutboxItem, { kind: "edit" }>>();
    const dels = new Set<string>();
    for (const i of q) {
      if (i.kind === "edit") edits.set(i.id, i);
      else if (i.kind === "delete") dels.add(i.id);
    }
    const base2 = messages.map((b) => {
      if (dels.has(b.id)) return { ...b, queued: "delete" as const };
      const e = edits.get(b.id);
      return e ? { ...b, body: e.body, editedAt: e.editedAt, queued: "edit" as const } : b;
    });
    const sends: Bubble[] = [];
    for (const i of q) {
      if (i.kind !== "send") continue;
      sends.push({
        id: i.tempId, tempId: i.tempId, chatId: activeId!, senderId: me.id, body: i.body,
        createdAt: i.createdAt, pending: true, queued: "send", replyToId: i.replyToId, replyTo: i.replyTo,
      });
    }
    return [...base2, ...sends];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, outboxTick, activeId, me]);

  const armJump = useCallback((msgId: string) => { pendingJumpRef.current = msgId; }, []);

  return {
    messages: shown, connected, loadingHistory, historyError, olderError, retryHistory, retryOlder: loadOlder, hasNewer, online, away, peerTyping, peerLastReadAt,
    logRef, atBottomRef, onLogScroll, scrollToTail, endTail, registerRow, activeRef,
    send, sendEdit, retrySend, discardFailedSend, sendDelete, sendDeleteMany, queuedByChat, sentUnseen, queuedCount, sendReact, sendTyping,
    jumpToMessage, jumpToLatest, armJump,
  };
}
