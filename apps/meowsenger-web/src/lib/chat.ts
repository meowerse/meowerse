// Typed REST + WebSocket helpers for the chat UI. All fetches are credentialed
// so the __Host-mw_session cookie rides along (same-origin worker). This is the
// only unit-tested frontend code (>=90% on src/lib/**); the React islands are
// validated by astro check + build.
import { request, type RequestResult } from "@meowerse/ui";
import { isMaintenance, notifyMaintenance } from "./maintenance";
import { notifySessionEnded } from "./sessionEnded";

/**
 * Typed read: never throws, never collapses a failure into an "empty" success.
 * A 401 additionally raises the app-level sessionEnded signal (once per page —
 * see sessionEnded.ts); network/timeout/5xx/403 are returned for the caller to
 * show a retryable error while keeping its last good data.
 */
async function read<B, T>(url: string, pick: (body: B) => T, quiet = false, init?: { signal?: AbortSignal }): Promise<RequestResult<T>> {
  const r = await request<B>(url, init?.signal ? { signal: init.signal } : {});
  if (!r.ok) {
    if (r.error.kind === "unauthorized" && !quiet) notifySessionEnded();
    if (isMaintenance(r.error)) notifyMaintenance(r.error.kind === "http" ? r.error.retryAfterMs : undefined);
    return r;
  }
  return { ok: true, status: r.status, data: pick((r.data ?? {}) as B) };
}

/** A chat summary as rendered in the sidebar (mirrors the worker's ChatSummary). */
export interface ChatSummary {
  id: string;
  // 'direct' (a 1:1 DM) or 'group' (a named group chat — Slice 5).
  type: string;
  // The group's display name (null for DMs — those render the peer's name instead).
  name: string | null;
  lastMessage: string | null;
  lastSenderId: string | null;
  lastActivity: number;
  // Has-unread flag (0/1), derived server-side (last_activity vs the member's
  // last_read_at) — NOT an exact count. Rendered as a dot; the client also zeroes it
  // optimistically on read. Named `unreadCount` for wire-compat with the worker.
  unreadCount: number;
  // Member count for a group (undefined for DMs). Optional so an older list payload
  // without it still parses; the header/drawer prefer the live members fetch.
  memberCount?: number;
  // DM peer identity (null for groups — Slice 5). `peerId` is the other member's
  // user_id — presence/read WS frames key on this, so the UI maps `{userId}`→peer.
  peerId: string | null;
  peerUsername: string | null;
  peerDisplayName: string | null;
  peerAvatarUrl: string | null;
  // Slug (groups/channels only) + visibility, so a shareable link prefers the slug.
  // `peerLastSeenAt` is the DM peer's last-connected ms (null if never/group) for the
  // "last seen …" header. Optional so an older payload without them still parses.
  slug?: string | null;
  visibility?: string;
  peerLastSeenAt?: number | null;
  // The caller's role in this chat (display only; the server enforces). Optional: an older worker omits it.
  myRole?: "owner" | "admin" | "member";
}

/**
 * The public preview of a discoverable chat (mirrors the worker's `ChatPreview`).
 * Carries NO message content — discovery must never leak the log. `isMember`
 * reflects the *caller*. Returned by GET /api/chats/by-slug/:slug for public chats
 * (to anyone signed in) or any chat the caller is already a member of.
 */
export interface ChatPreview {
  id: string;
  // 'direct' | 'group' | 'channel'.
  type: string;
  name: string | null;
  memberCount: number;
  visibility: string;
  isMember: boolean;
  // Slice 7 — for a private+slug chat viewed by a non-member: the server marks it
  // "discoverable but gated" so the UI can offer "request access". `requestStatus`
  // is the caller's own standing (none|pending|approved|rejected). Public chats and
  // members omit both.
  canRequest?: boolean;
  requestStatus?: RequestStatus;
}

/** The caller's own join-request status for a chat (mirrors the worker). */
export type RequestStatus = "none" | "pending" | "approved" | "rejected";

/**
 * The public-safe preview of an invite code (mirrors the worker's `InviteView`).
 * Carries NO bodies/membership — a code only reveals what it already grants. A
 * 12-char code lets its holder JOIN directly, bypassing the visibility gate.
 */
export interface InvitePreview {
  chatId: string;
  // 'direct' | 'group' | 'channel'.
  type: string;
  name: string | null;
  memberCount: number;
}

/**
 * A pending join request as surfaced to owner/admin (mirrors the worker's
 * `JoinRequestView`) — the requester's identity + when they asked. `id` is the
 * request id (used in the approve/reject routes), distinct from `userId`.
 */
export interface JoinRequest {
  id: string;
  userId: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  status: string;
  createdAt: number;
}

/** A group member with identity + role (mirrors the worker's MemberView). */
export interface Member {
  userId: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  // 'owner' | 'admin' | 'member' — the caller's own role gates the drawer actions.
  role: string;
  joinedAt: number;
}

/** A short quoted snippet of the message a reply points at (mirrors the DO). */
export interface ReplySnippet {
  id: string;
  senderId: string;
  body: string;
}

/**
 * An aggregated emoji reaction on a message (mirrors the DO's `ReactionAgg`):
 * the emoji, how many users reacted with it, and whether the *viewer* is one of
 * them (`mine`). History/search/message rows carry a `reactions` array; the UI
 * renders one pill per entry and highlights `mine` ones. (Slice 9.)
 */
export interface Reaction {
  emoji: string;
  count: number;
  mine: boolean;
}

/**
 * Apply a single reaction toggle to a message's aggregated `reactions` array
 * (Slice 9). `on:true` adds the (viewer/other, emoji) pair, `on:false` removes it;
 * the count moves by one and a pill that falls to zero is dropped. `isMine` flips
 * the pill's `mine` flag only when the toggling user is the viewer.
 *
 * This is the ONE reducer used by BOTH the optimistic own-toggle AND the incoming
 * `reaction` broadcast — so the server echo that merely confirms our own optimistic
 * toggle is a no-op. Dedupe is by userId+emoji: for the viewer we key on the pill's
 * current `mine` (already on → skip the add; already off → skip the remove). Pure —
 * returns a fresh array and never mutates the input.
 */
export function applyReaction(
  reactions: Reaction[] | undefined,
  emoji: string,
  on: boolean,
  isMine: boolean,
): Reaction[] {
  const list = reactions ?? [];
  const existing = list.find((r) => r.emoji === emoji);
  if (on) {
    if (existing) {
      if (isMine && existing.mine) return list; // our add already reflected — dedupe
      return list.map((r) =>
        r.emoji === emoji ? { ...r, count: r.count + 1, mine: r.mine || isMine } : r,
      );
    }
    return [...list, { emoji, count: 1, mine: isMine }];
  }
  if (!existing) return list;
  if (isMine && !existing.mine) return list; // our remove already reflected — dedupe
  const nextCount = existing.count - 1;
  if (nextCount <= 0) return list.filter((r) => r.emoji !== emoji);
  return list.map((r) =>
    r.emoji === emoji ? { ...r, count: nextCount, mine: isMine ? false : r.mine } : r,
  );
}

/** A message on the wire / out of history (mirrors the DO's Wire shape). */
export interface Message {
  id: string;
  chatId: string;
  senderId: string;
  body: string;
  createdAt: number;
  // Slice 4 — reply/edit/delete. `replyToId`+`replyTo` describe the quoted parent;
  // `editedAt` is set once a message was edited; `isDeleted` marks a soft-deleted
  // message (its `body` arrives as "" — the UI renders a "message deleted" placeholder).
  replyToId?: string | null;
  replyTo?: ReplySnippet | null;
  editedAt?: number | null;
  isDeleted?: boolean;
  // Slice 8 — set when this message was created by a forward (POST .../forward).
  // The UI renders a small "forwarded" tag; the body/quoted-reply are unaffected.
  isForwarded?: boolean;
  // Slice 9 — aggregated emoji reactions on this message (present on history/
  // search rows; omitted on the live send/forward wire, which carries none yet).
  // The UI renders reaction pills below the bubble; `reaction` frames mutate it.
  reactions?: Reaction[];
}

/** GET /api/chats — the caller's sidebar list. A failure is a typed error, NOT []. */
export function listChats(base: string, opts?: { quiet?: boolean }): Promise<RequestResult<ChatSummary[]>> {
  return read<{ chats?: ChatSummary[] }, ChatSummary[]>(`${base}/api/chats`, (d) => d.chats ?? [], opts?.quiet === true);
}

/** POST /api/chats { username } — open-or-create a DM. Returns the chatId or an error code. */
export async function openDirect(base: string, username: string): Promise<{ chatId?: string; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username }),
    });
    return (await r.json()) as { chatId?: string; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** GET /api/chats/:id/messages?before= — a history page (ascending), oldest first.
 *  A failure is a typed error (never an empty page). `unknown: true` on success means the
 *  `before` cursor is not a row of the room (purged): the empty page is NOT "start of chat"
 *  and must never be merged. `init.signal` aborts the request. */
export async function loadHistory(
  base: string,
  chatId: string,
  before?: string,
  init?: { signal?: AbortSignal },
): Promise<RequestResult<Message[]> & { unknown?: boolean }> {
  const q = before ? `?before=${encodeURIComponent(before)}` : "";
  let unknown = false;
  const r = await read<{ messages?: Message[]; found?: boolean }, Message[]>(
    `${base}/api/chats/${encodeURIComponent(chatId)}/messages${q}`,
    (d) => { unknown = d.found === false; return d.messages ?? []; },
    false,
    init,
  );
  return r.ok && unknown ? { ...r, unknown: true } : r;
}

/** GET ?around=<msgId> — a window centered on a message (deep-link jump), ascending,
 *  with hasOlder/hasNewer (more to page each side) + found (false ⇒ unknown id).
 *  REJECTS on a network error or a non-2xx answer (5xx/401/403 carry JSON bodies that would
 *  otherwise parse as `found:false`): only a SUCCESSFUL response may say "not found". */
export async function loadHistoryAround(
  base: string,
  chatId: string,
  msgId: string,
): Promise<{ messages: Message[]; hasOlder: boolean; hasNewer: boolean; found: boolean }> {
  const r = await fetch(
    `${base}/api/chats/${encodeURIComponent(chatId)}/messages?around=${encodeURIComponent(msgId)}`,
    { credentials: "include" },
  );
  if (!r.ok) throw new Error(`history around failed: ${r.status}`);
  const d = (await r.json()) as { messages?: Message[]; hasOlder?: boolean; hasNewer?: boolean; found?: boolean };
  return { messages: d.messages ?? [], hasOlder: !!d.hasOlder, hasNewer: !!d.hasNewer, found: !!d.found };
}

/** GET ?after=<msgId> — the next page of NEWER messages (forward paging in a
 *  detached window, and the reconnect catch-up), ascending. A failure is a typed
 *  error. `unknown: true` on success means the anchor id is not a row of the room
 *  (the server's `found:false`): the empty page is NOT "nothing newer". */
export async function loadHistoryAfter(
  base: string,
  chatId: string,
  afterId: string,
): Promise<RequestResult<Message[]> & { unknown?: boolean }> {
  let unknown = false;
  const r = await read<{ messages?: Message[]; found?: boolean }, Message[]>(
    `${base}/api/chats/${encodeURIComponent(chatId)}/messages?after=${encodeURIComponent(afterId)}`,
    (d) => { unknown = d.found === false; return d.messages ?? []; },
  );
  return r.ok && unknown ? { ...r, unknown: true } : r;
}

/** Fields a resolved chat carries for a shareable deep-link (mirrors the worker's
 *  resolveChat). `isMember` ⇒ open it directly; else it's a preview/join target. */
export interface ChatResolution {
  id: string;
  type: string;
  name: string | null;
  slug: string | null;
  visibility: string;
  isMember: boolean;
  role: string | null;
  memberCount: number;
  canRequest?: boolean;
  requestStatus?: RequestStatus;
  error?: string;
}

/** GET /api/chats/:idOrSlug/resolve — resolve a link target for the current user.
 *  On any failure returns { error } (never throws) so the caller can toast. */
export async function resolveChat(base: string, idOrSlug: string): Promise<ChatResolution> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(idOrSlug)}/resolve`, { credentials: "include" });
    const d = (await r.json()) as Partial<ChatResolution>;
    if (!r.ok || !d.id) return { error: d.error ?? "not_found" } as ChatResolution;
    return d as ChatResolution;
  } catch {
    return { error: "network" } as ChatResolution;
  }
}

/**
 * WebSocket URL for a chat on the SAME origin as the API. `base` is "" in prod
 * (UI + BFF are one worker), so fall back to `location.origin`. `http`→`ws` /
 * `https`→`wss` via a single prefix swap.
 */
export function wsUrl(base: string, chatId: string): string {
  const origin = base || (typeof location !== "undefined" ? location.origin : "");
  const wsOrigin = origin.replace(/^http/, "ws");
  return `${wsOrigin}/ws?chat=${encodeURIComponent(chatId)}`;
}

/** The user's persistent inbox socket (realtime sidebar deltas). One per user, not
 *  per chat — session-gated by the router to the caller's own UserInbox DO. */
export function inboxWsUrl(base: string): string {
  const origin = base || (typeof location !== "undefined" ? location.origin : "");
  return `${origin.replace(/^http/, "ws")}/inbox/ws`;
}

/** A realtime sidebar delta relayed by the UserInbox DO on a message in a chat the
 *  user doesn't have open (see workers inbox.ts). */
export interface InboxDelta {
  chatId: string;
  preview: string;
  at: number;
  senderId: string;
  forwarded?: boolean;
  /** Content-free signal (no preview/sender): "this chat changed, refetch the list".
   *  Sent to members beyond the server's inline fan-out cap. */
  invalidate?: boolean;
}

// ---- Slice 5: group creation + member management + metadata ----------------

/**
 * Client-side mirror of `@meowerse/ts-shared`'s `slugify` — the worker normalizes
 * server-side, but the modal/drawer normalize as the user types so the live
 * availability check and the submitted value match what the server will store.
 * Lowercases, collapses non-alphanumeric runs to "-", and trims edge dashes.
 */
export function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * POST /api/chats { type:"group", name, members, visibility?, slug? } — create a
 * named group with the caller as owner. Returns the new chatId or an error code
 * (e.g. name_required / user_not_found / bad_slug / slug_taken).
 */
export async function createGroup(
  base: string,
  input: { name: string; members: string[]; visibility?: string; slug?: string | null },
): Promise<{ chatId?: string; error?: string; username?: string }> {
  try {
    const r = await fetch(`${base}/api/chats`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "group", ...input }),
    });
    return (await r.json()) as { chatId?: string; error?: string; username?: string };
  } catch {
    return { error: "network" };
  }
}

/**
 * POST /api/chats { type:"channel", name, members?, visibility?, slug? } — create a
 * broadcast channel with the caller as owner. A channel is a group where only
 * owner/admin post (the DO enforces the read-only rule for `member`); it's created
 * exactly like a group otherwise. Returns the new chatId or an error code.
 */
export async function createChannel(
  base: string,
  input: { name: string; members?: string[]; visibility?: string; slug?: string | null },
): Promise<{ chatId?: string; error?: string; username?: string }> {
  try {
    const r = await fetch(`${base}/api/chats`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "channel", ...input }),
    });
    return (await r.json()) as { chatId?: string; error?: string; username?: string };
  } catch {
    return { error: "network" };
  }
}

/** GET /api/chats/:id/members — the group roster. A failure is a typed error. */
export function getMembers(base: string, chatId: string, init?: { signal?: AbortSignal }): Promise<RequestResult<Member[]>> {
  return read<{ members?: Member[] }, Member[]>(
    `${base}/api/chats/${encodeURIComponent(chatId)}/members`,
    (d) => d.members ?? [],
    false,
    init,
  );
}

/**
 * POST /api/chats/:id/members { username } — add a member (owner/admin). Slice 7:
 * if the target opted out of direct adds (`allow_auto_group_add=0`) they are NOT
 * added — the server returns `{ok:true, invited:true, inviteCode}` so the actor can
 * share the invite link instead. A normal add omits both fields.
 */
export async function addMember(
  base: string,
  chatId: string,
  username: string,
): Promise<{ ok?: boolean; userId?: string; invited?: boolean; inviteCode?: string; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/members`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: username.trim() }),
    });
    return (await r.json()) as { ok?: boolean; userId?: string; invited?: boolean; inviteCode?: string; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** DELETE /api/chats/:id/members/:userId — remove a member (per authz). */
export async function removeMember(
  base: string,
  chatId: string,
  userId: string,
): Promise<{ ok?: boolean; error?: string }> {
  try {
    const r = await fetch(
      `${base}/api/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE", credentials: "include" },
    );
    return (await r.json()) as { ok?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** POST /api/chats/:id/members/:userId/role { role } — promote/demote (owner). */
export async function setMemberRole(
  base: string,
  chatId: string,
  userId: string,
  role: "admin" | "member",
): Promise<{ ok?: boolean; error?: string }> {
  try {
    const r = await fetch(
      `${base}/api/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(userId)}/role`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      },
    );
    return (await r.json()) as { ok?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** POST /api/chats/:id/leave — the caller leaves (owner-transfer / delete server-side). */
export async function leaveChat(
  base: string,
  chatId: string,
): Promise<{ ok?: boolean; transferredTo?: string | null; deleted?: boolean; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/leave`, {
      method: "POST",
      credentials: "include",
    });
    return (await r.json()) as { ok?: boolean; transferredTo?: string | null; deleted?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** PATCH /api/chats/:id { name?, visibility?, slug? } — edit metadata (owner/admin). */
export async function updateChat(
  base: string,
  chatId: string,
  patch: { name?: string; visibility?: string; slug?: string | null },
): Promise<{ ok?: boolean; slug?: string | null; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    return (await r.json()) as { ok?: boolean; slug?: string | null; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** GET /api/slug-available?slug= — is a (normalized) slug free? False on any error. */
export async function slugAvailable(base: string, slug: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/api/slug-available?slug=${encodeURIComponent(slug)}`, { credentials: "include" });
    const d = (await r.json()) as { available?: boolean };
    return d.available === true;
  } catch {
    return false;
  }
}

/**
 * Resolve a single username → open-or-create a DM, reusing `openDirect`. There is
 * no fuzzy user-search endpoint in v1 (exact username only), so the member picker
 * and Direct tab both resolve exact usernames; this thin alias keeps call sites
 * intention-revealing and gives a single seam if a real search lands later.
 */
export async function searchUsers(base: string, username: string): Promise<{ chatId?: string; error?: string }> {
  return openDirect(base, username);
}

/**
 * Shared discovery read. A definitive refusal (403/404, or a 200 `{error}` body) is
 * returned as `{error: <code>|fallback}` (the "private or not found" card). A 401 is
 * `{error:"unauthorized"}`; a network error / timeout / 5xx / 429 / unparseable body
 * is `{error:"unreachable"}` — never mistaken for "private".
 */
async function lookup<T>(url: string, fallback: string): Promise<T | { error: string }> {
  let r: Response;
  try {
    r = await fetch(url, { credentials: "include" });
  } catch {
    return { error: "unreachable" };
  }
  if (r.status === 401) return { error: "unauthorized" };
  if (r.status >= 500 || r.status === 429 || r.status === 408) return { error: "unreachable" };
  let d: (T & { error?: string }) | { error?: string };
  try {
    d = (await r.json()) as T & { error?: string };
  } catch {
    return r.ok ? { error: "unreachable" } : { error: fallback };
  }
  if ("error" in d && d.error) return { error: d.error };
  if (!r.ok) return { error: fallback };
  return d as T;
}

// ---- Slice 6: public discovery + open-join ---------------------------------

/**
 * GET /api/chats/by-slug/:slug — resolve a chat for discovery. Returns a
 * `ChatPreview` for a public chat (to any signed-in caller) or any chat the caller
 * is a member of; `{error:"private"}` for a private-non-member or unknown slug
 * (the two are deliberately indistinguishable — no existence leak). A network error /
 * timeout / 5xx is `{error:"unreachable"}` and a 401 `{error:"unauthorized"}` (see
 * `lookup`) so an outage never reads as "private". The preview carries no messages.
 */
export async function getBySlug(base: string, slug: string): Promise<ChatPreview | { error: string }> {
  return lookup<ChatPreview>(`${base}/api/chats/by-slug/${encodeURIComponent(slug)}`, "private");
}

/**
 * POST /api/chats/:id/join — open-join a PUBLIC chat as a plain member. Idempotent
 * (an already-member returns ok). A private/unknown chat is refused with
 * `{error:"must_request"}` (403). The `/subscribe` alias (channels) is the same
 * server operation; the UI calls `/join` for both and just labels the button.
 */
export async function joinChat(
  base: string,
  chatId: string,
): Promise<{ ok?: boolean; joined?: boolean; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/join`, {
      method: "POST",
      credentials: "include",
    });
    return (await r.json()) as { ok?: boolean; joined?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}

// ---- Slice 7: invite links, join requests, privacy -------------------------

/**
 * POST /api/chats/:id/invite — owner/admin get-or-create the chat's invite code
 * (idempotent: an already-live code is returned unchanged). Returns `{code}` or an
 * error code (forbidden / not_member). Creating on demand seeds the invite section.
 */
export async function createInvite(
  base: string,
  chatId: string,
): Promise<{ ok?: boolean; code?: string; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/invite`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    return (await r.json()) as { ok?: boolean; code?: string; error?: string };
  } catch {
    return { error: "network" };
  }
}

/**
 * `getInvite` is `createInvite` — the server's get-or-create is idempotent, so
 * there's no separate read endpoint; the drawer calls this to surface the current
 * link (creating one on first open). A thin alias keeps call sites intention-revealing.
 */
export async function getInvite(
  base: string,
  chatId: string,
): Promise<{ ok?: boolean; code?: string; error?: string }> {
  return createInvite(base, chatId);
}

/**
 * POST /api/chats/:id/invite {refresh:true} — rotate the invite code (owner/admin).
 * The old link stops resolving; a fresh `{code}` is returned.
 */
export async function refreshInvite(
  base: string,
  chatId: string,
): Promise<{ ok?: boolean; code?: string; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/invite`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh: true }),
    });
    return (await r.json()) as { ok?: boolean; code?: string; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** DELETE /api/chats/:id/invite — revoke the invite code (owner/admin). */
export async function revokeInvite(
  base: string,
  chatId: string,
): Promise<{ ok?: boolean; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/invite`, {
      method: "DELETE",
      credentials: "include",
    });
    return (await r.json()) as { ok?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}

/**
 * GET /api/invite/:code — resolve a code to an `InvitePreview` (no bodies). An
 * unknown or revoked code → `{error:"bad_invite"}` (indistinguishable, so a dead
 * link leaks nothing). Any network failure degrades to `{error:"bad_invite"}`.
 */
export async function getInviteByCode(
  base: string,
  code: string,
): Promise<InvitePreview | { error: string }> {
  return lookup<InvitePreview>(`${base}/api/invite/${encodeURIComponent(code)}`, "bad_invite");
}

/**
 * POST /api/invite/:code/accept — join by invite (bypasses the visibility gate).
 * Idempotent (an already-member returns ok). Returns `{chatId}` to open, or an
 * error code (bad_invite) for a dead/unknown code.
 */
export async function acceptInvite(
  base: string,
  code: string,
): Promise<{ ok?: boolean; chatId?: string; joined?: boolean; error?: string }> {
  try {
    const r = await fetch(`${base}/api/invite/${encodeURIComponent(code)}/accept`, {
      method: "POST",
      credentials: "include",
    });
    return (await r.json()) as { ok?: boolean; chatId?: string; joined?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}

/**
 * POST /api/chats/:id/request — request to join a private+slug ("discoverable but
 * gated") chat. Idempotent — an existing pending row is reused. Returns
 * `{status:"pending"}` or an error code (already_member / open_join / not_requestable).
 */
export async function requestJoin(
  base: string,
  chatId: string,
): Promise<{ ok?: boolean; status?: string; error?: string }> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/request`, {
      method: "POST",
      credentials: "include",
    });
    return (await r.json()) as { ok?: boolean; status?: string; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** GET /api/chats/:id/requests — owner/admin list pending join requests. Empty on error. */
export async function getRequests(base: string, chatId: string): Promise<JoinRequest[]> {
  try {
    const r = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/requests`, { credentials: "include" });
    const d = (await r.json()) as { requests?: JoinRequest[] };
    return d.requests ?? [];
  } catch {
    return [];
  }
}

/** POST /api/chats/:id/requests/:rid/approve — owner/admin approve (adds the requester). */
export async function approveRequest(
  base: string,
  chatId: string,
  requestId: string,
): Promise<{ ok?: boolean; userId?: string; error?: string }> {
  try {
    const r = await fetch(
      `${base}/api/chats/${encodeURIComponent(chatId)}/requests/${encodeURIComponent(requestId)}/approve`,
      { method: "POST", credentials: "include" },
    );
    return (await r.json()) as { ok?: boolean; userId?: string; error?: string };
  } catch {
    return { error: "network" };
  }
}

/** POST /api/chats/:id/requests/:rid/reject — owner/admin reject a pending request. */
export async function rejectRequest(
  base: string,
  chatId: string,
  requestId: string,
): Promise<{ ok?: boolean; error?: string }> {
  try {
    const r = await fetch(
      `${base}/api/chats/${encodeURIComponent(chatId)}/requests/${encodeURIComponent(requestId)}/reject`,
      { method: "POST", credentials: "include" },
    );
    return (await r.json()) as { ok?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}

/**
 * GET /api/account/privacy — the caller's `allowAutoGroupAdd` preference (whether
 * others can add them to groups directly). Defaults to `true` on any failure — the
 * safe, non-surprising default (matches the server column default).
 */
export async function getPrivacy(base: string): Promise<{ allowAutoGroupAdd: boolean }> {
  try {
    const r = await fetch(`${base}/api/account/privacy`, { credentials: "include" });
    const d = (await r.json()) as { allowAutoGroupAdd?: boolean };
    return { allowAutoGroupAdd: d.allowAutoGroupAdd !== false };
  } catch {
    return { allowAutoGroupAdd: true };
  }
}

/** POST /api/account/privacy { allowAutoGroupAdd } — set the caller's preference. */
export async function setPrivacy(
  base: string,
  allow: boolean,
): Promise<{ ok?: boolean; allowAutoGroupAdd?: boolean; error?: string }> {
  try {
    const r = await fetch(`${base}/api/account/privacy`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowAutoGroupAdd: allow }),
    });
    return (await r.json()) as { ok?: boolean; allowAutoGroupAdd?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}

// ---- Slice 8: forward messages ---------------------------------------------

/** The worker's per-request forward cap (handleForward). */
const FORWARD_BATCH = 20;

/**
 * POST /api/chats/:id/forward { messages:[{body}] } — forward one or more message
 * bodies into a target chat. The caller must be a member of the target (a channel
 * additionally requires owner/admin — the server enforces both and answers 403).
 * Each forwarded message is appended with `is_forwarded=1` so it carries the
 * "forwarded" badge and broadcasts to live members. Returns `{forwarded:count}`
 * (an invalid batch -- blank/over-long body, more than 20 -- is refused whole with
 * bad_message / bad_messages), or an error code (bad_json / forbidden / read_only). Network failure
 * degrades to `{error:"network"}`.
 */
export async function forwardMessages(
  base: string,
  targetId: string,
  bodies: string[],
): Promise<{ forwarded?: number; error?: string }> {
  // The server refuses a batch over FORWARD_BATCH (nothing is silently truncated), so a longer
  // selection goes out in sequential chunks. One id per message, minted once per chunk and reused
  // by its retry: the server returns the original rows for a repeated id, so a lost response
  // never duplicates a chunk.
  let total = 0;
  for (let i = 0; i < bodies.length; i += FORWARD_BATCH) {
    const payload = JSON.stringify({ messages: bodies.slice(i, i + FORWARD_BATCH).map((body) => ({ body, id: `f-${crypto.randomUUID()}` })) });
    let out: { forwarded?: number; error?: string } | null = null;
    for (let attempt = 0; out === null; attempt++) {
      try {
        const r = await fetch(`${base}/api/chats/${encodeURIComponent(targetId)}/forward`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: payload,
        });
        out = (await r.json()) as { forwarded?: number; error?: string };
      } catch {
        if (attempt >= 1) out = { error: "network" };
      }
    }
    total += out.forwarded ?? 0;
    if (out.error) return total > 0 ? { forwarded: total, error: out.error } : { error: out.error };
  }
  return { forwarded: total };
}

// ---- Slice 9: within-chat search + account deletion ------------------------

/**
 * GET /api/chats/:id/search?q= — within-chat message search (member-gated,
 * server-side — plaintext bodies make it possible). Returns the matching
 * messages newest-first (each a full `Message` with `reactions`), or [] for a
 * blank query, a non-member (403), or any failure. `q` is trimmed here so a
 * whitespace-only search short-circuits to [] without a request.
 */
export async function searchChat(base: string, chatId: string, q: string): Promise<Message[]> {
  const query = q.trim();
  if (!query) return [];
  try {
    const r = await fetch(
      `${base}/api/chats/${encodeURIComponent(chatId)}/search?q=${encodeURIComponent(query)}`,
      { credentials: "include" },
    );
    const d = (await r.json()) as { messages?: Message[] };
    return d.messages ?? [];
  } catch {
    return [];
  }
}

/**
 * GET /api/search?q= — GLOBAL search across ALL the caller's chats. Returns matching
 * messages newest-first (each a full `Message` carrying its `chatId` for context), or
 * [] for a blank query / any failure. Trimmed here so a whitespace-only query is a no-op.
 */
export async function searchGlobal(base: string, q: string): Promise<Message[]> {
  const query = q.trim();
  if (!query) return [];
  try {
    const r = await fetch(`${base}/api/search?q=${encodeURIComponent(query)}`, { credentials: "include" });
    const d = (await r.json()) as { results?: Message[] };
    return d.results ?? [];
  } catch {
    return [];
  }
}

/**
 * POST /api/account/delete { confirm:true } — erase the caller's meowsenger data
 * (memberships/join-requests/sessions/user + owned-chat handling) and clear the
 * session cookie. This is meowsenger-side deletion only — the auth account is
 * separate. Returns `{ok:true}` on success or an error code (confirm_required /
 * bad_json). Network failure degrades to `{error:"network"}`.
 */
export async function deleteAccount(base: string): Promise<{ ok?: boolean; error?: string }> {
  try {
    const r = await fetch(`${base}/api/account/delete`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    return (await r.json()) as { ok?: boolean; error?: string };
  } catch {
    return { error: "network" };
  }
}
