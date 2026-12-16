# Account deletion requests

> **Note (removed 2026-11-26):** recovery codes were removed from meowerse auth (phase 1: no codes are issued or shown, the regenerate endpoint answers 410, the `RecoveryCodes` UI component is gone). The `recovery_codes` table and its erase-on-account-deletion statement remain until the owner-approved phase 2.

**Status: self-service deletion is LIVE.** `ACCOUNT_DELETE_ENABLED` is `"1"` in `workers/auth/wrangler.jsonc`
(a config test fails CI if it drifts) and the `account_delete_confirmations` table exists in production.
Users delete their own account from account settings (`POST /api/account/delete`) after server-verified fresh
authentication (a login within 5 minutes, or the current password / Telegram) and a single-use, account- and
session-bound, 5-minute confirmation consumed atomically in the delete batch. The privacy policy and terms
(currently `v8, 2026-12-16`) describe this.

**Downstream cleanup (lifecycle):** Auth queues a signed `account-purged` event to verified lifecycle recipients
in the same write transaction as the deletion (`LIFECYCLE_EVENTS="1"` shipped; Meowsenger `LIFECYCLE_RECEIVER="1"`
shipped). Meowsenger erases the user's profile, sessions, memberships, join requests and push subscriptions, erases
the sender in surviving chats (per-chat random label, reactions and send-dedupe rows removed), and wipes rooms with
no remaining members (including the Durable Object log). Delivery retries for up to 7 days while a receiver is
offline (per-chat Meowsenger failures retry for about 2 days, then park the job with a daily ops alert until an
operator requeues it per [lifecycle-events.md](lifecycle-events.md)); reconciliation and the restore gate cover
backfills and restores. Live production acceptance evidence is
tracked in [ecosystem-identity-status.md](ecosystem-identity-status.md); do not treat a local test as proof that the
production cleanup finished for a specific account.

**This page is the manual path for people who cannot sign in.** No irreversible deletion is performed from an email
request, and there is no approved manual deletion procedure: do not run deletion SQL by hand against production. The earlier
manual runbook was withdrawn because its ownership check was not bound to a specific request and did not require fresh
authentication.

## When a request arrives at privacy@alxnko.dev
**Outbound mail is not configured.** privacy@ (like contact@ and security@) is receive-only Cloudflare Email
Routing to the owner's mailbox; there is no sending path that shows privacy@ as the sender, and replying from the
personal mailbox would reveal that address. Until a free, domain-authenticated sending option is set up (not
chosen yet, nothing purchased), the owner decides per request whether to reply from the personal mailbox; the
acknowledgment below is drafted either way.

1. Acknowledge within 7 days (an internal acknowledgment target, not a promise of completed erasure):
   - we received the request;
   - deletion is self-service: from inside their account settings, after they sign in again and confirm (if they cannot
     sign in, we cannot restore access or delete anything from an email: there is no recovery path);
   - they should delete their data in each service they signed in to with meowerse first and keep local copies they
     need. Account deletion now requests cleanup in Meowsenger and other registered recipients, but cleanup can
     take time while a service is offline, and messages already sent, device copies, downloads and data held by
     independent apps can remain;
   - never send recovery codes, passwords or Telegram login codes by email; we will never ask for them.
2. Record the request in the private tracker: date received, the username they gave (if any), the services they
   mention, and status `received`. Do not look up or copy any other account data into the tracker.
3. Do not change the account, revoke sessions, or touch Meowsenger data on their behalf.
4. Tell each requester how to use the in-account flow, and mark the entry `notified`.

If someone reports an account compromise instead, treat it as a security report (security@alxnko.dev), not a
deletion request.

## What deletion covers (reference, not a procedure)
Auth deletion (`deleteAccount` in `workers/auth/src/accounts.ts`, one write transaction) refuses while the account
owns any **active** OAuth app (409 `owns_active_clients`); those apps must be deleted in the developer dashboard
first, they are never silently removed. Once allowed, it removes the meowerse account: login methods, sessions, legacy
recovery-code rows, consents, tokens and codes, management tokens, login tickets, and apps the account had already
deleted (with every user's codes, tokens and consents for them). It also writes the tombstone, revocation checkpoint
and encrypted security journal record in the same batch.

Meowsenger data is cleaned by its own settings → danger zone (local path) or by the downstream purge event (account
deletion path). Both paths remove the profile, sessions, memberships, join requests and push subscriptions.

- **Local danger-zone path:** removes D1 rows only (`handleDeleteAccount` calls `leave()` per membership). `leave()`
  deletes a non-direct room's D1 row when its last member leaves, but never wipes the Conversation Durable Object, and
  direct chats are not deleted. Sent messages stay in DO storage under the raw user ID, including rooms left earlier.
- **Downstream purge path:** sweeps only chats still listed in `chat_members` for the user. In surviving rooms it removes
  reactions and send-dedupe rows and replaces the sender ID with a per-room random label. If no other member remains it
  deletes the D1 room rows and queues a DO wipe (including the DO log). Full details:
  [lifecycle-events.md](lifecycle-events.md).

What remains after account deletion and successful downstream cleanup:
- Bodies of messages already sent in surviving swept chats, under the per-room erased-sender label; `chats.created_by`
  becomes `deleted`. Rooms with no remaining members are wiped by the downstream purge path (D1 rows and Durable Object
  logs); the local danger-zone path leaves DO storage intact, including deleted-room history under the raw user ID.
- Messages in rooms the user left earlier: the purge path does not sweep those, so they keep the raw user ID until orphan
  cleanup is approved and enabled. `LIFECYCLE_ORPHAN_CLEANUP` shipped `"0"`, which queues no orphan job after a purge;
  `"dry"` only counts, and only `"1"` tombstones them.
- Local copies, exports and independent apps can keep their own copies.
- Security audit entries for the account (`account.delete`, `account.delete_stepup_fail`, others), removed after 365 days
  (IP and User-Agent hash minimised after 30 days); the re-confirmation rate-limit counter (about 7 days).
- Access tokens already issued (up to 15 minutes at offline-checking services) and, while cleanup is pending or a
  session survives a restore, Meowsenger sessions up to 7 days; the Meowsenger username may be released to a new owner.
- Database backups until their retention window expires (Turso 1 day; MeowQuiz D1 Time Travel 7 days on the Free plan or
  30 days paid; Meowsenger D1 Time Travel 7 days; Durable Objects up to 30 days).
- Auth tombstones for 400 days, revocation checkpoints for 8 days, and encrypted journal records for 30 days (erasure
  and restore-protection records, identifiers only); Meowsenger `erased_subjects` for 90 days; MeowQuiz keeps permanent
  keyed `erased_subjects` markers (HMAC of the account ID, no raw account ID; never pruned) to prevent re-association.
  Deleted MeowQuiz rows can still be restored from its D1 backups within the 7- or 30-day window above.
- MeowQuiz public library: the account-keyed anti-abuse/reporting row (`pub_publishers`), reports the account filed,
  and play/copy usage keyed to the account are deleted at once; moderation-log actor IDs for the account become
  `erased`. Listings are unlinked and unserved at once; their text is deleted by the hourly cleanup (a held moderation
  case stays unlinked and keeps its text as evidence until its hold expires, or longer while an appeal is pending, then
  purges to a `gone` tombstone). A purged listing's `gone` tombstone (no text, credit or account ID) is kept for 90
  days and then deleted by the hourly cleanup (or later if cleanup is backlogged). A hash-only takedown fingerprint (no
  text or account ID) can remain for 2 years; moderator denylist fingerprints do not expire automatically.

Do not describe a deletion as complete erasure while these remain.
