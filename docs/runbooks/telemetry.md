# Telemetry and privacy inventory (Meowerse + MeowQuiz)

Audit date: 2026-12-17. Worktree `meowerse/.worktrees/audit/telemetry`, branch `audit/telemetry`,
base `origin/master` `c832a87`. MeowQuiz read-only at sibling repository `meowquiz/`
(`main` `0815aed`). This was a repository-only review: no production dashboard, database, Worker,
log stream or secret value was read or changed.

## Decision and scope

Keep the approved minimal, privacy-conscious stance:

- **Use what already exists first:** Cloudflare platform metrics, the existing service logs, and local
  performance instrumentation. Do not add an analytics SDK, a new analytics service, cookies,
  fingerprinting, session recording, advertising trackers or paid observability infrastructure.
- **No new analytics service:** the only live website page/performance analytics disclosed today is
  cookieless Cloudflare Web Analytics on the Meowerse sites (owner decision D7,
  `apps/auth-web/src/pages/privacy.astro:20`, `apps/auth-web/src/lib/legal.ts:22-30`). The
  `NEXT RELEASE` comment in `apps/auth-web/src/lib/legal.ts:24-26` is a future placeholder, not
  authorization to add Google Analytics or another provider.
- **Existing Cloudflare Web Analytics** remains cookieless and narrowly CSP-allowed on the Meowerse
  sites (`apps/auth-web/public/_headers:20`, `apps/meowsenger-web/public/_headers:9`,
  `apps/web/src/lib/csp.ts:37-42`, `workers/auth/src/security.ts:102-104`). MeowQuiz's strict
  same-origin CSP and `Cache-Control: no-transform` deliberately block remote scripts
  (`meowquiz/public/_headers:1-10`; `meowquiz/README.md:46-47`).
- **Any new metric needs an owner privacy review and policy update first.** Collect only fixed event
  names and aggregate integer counts, never content, identifiers or free text. No new cookies,
  fingerprints, cross-site identifiers or log export destinations.

### Exception: diagnostic logs from the owner's own desktop apps (owner decision 2026-12-23)

The owner decided to collect diagnostic log batches remotely from the owner's own desktop apps, **on
by default in the app**, through `workers/ingest`. First app: `presenter`.

This exception covers **the owner's own desktop apps only**. It does **not** cover website visitors,
Meowerse or MeowQuiz web users, or third-party software, and it does not change the rules above for
them. Another app needs its own entry in `workers/ingest/src/index.ts` and in this section.

| Item | Rule |
|---|---|
| Data | Gzip NDJSON log lines chosen by the app, a random install id, a batch id and the app version. The Worker stores the body as sent and does not filter it, so the app must keep secrets and personal data out of its log lines. |
| Not collected | IP address (never stored or logged by the Worker), cookies, account ids. |
| Storage | D1 `meowerse-ingest`; unreadable after 90 days and deleted by the next day's first upload, or earlier with `DELETE /v1/batches/:id`. |
| Access | Read token held by the owner only. The upload token ships inside the app, so it is treated as public and can only write. |
| Tests | `workers/ingest/test/index.test.ts`. |

Cloudflare product behavior below was checked against the current Workers Logs documentation on
2026-12-17 (`https://developers.cloudflare.com/workers/observability/logs/workers-logs/`). It can
change; verify account-level settings in the dashboard before relying on retention or redaction.

## Current inventory

| Area | What is collected or logged | Where stored / retention | PII, secret and over-collection notes | Existing tests |
|---|---|---|---|---|
| Cloudflare platform metrics (Workers, D1, Durable Objects) | Automatic platform metrics such as Worker requests/errors/latency/CPU, D1 rows read/written, Durable Object requests/CPU/storage. | Cloudflare account dashboard; no application database copy. The repo configures no export, Logpush or destination. Retention/pricing is Cloudflare-account controlled. | Aggregate platform metrics are the lowest-risk starting point for capacity and error monitoring. Do not enable third-party export or paid overage without owner approval. | No repository tests (platform feature). |
| Cloudflare Workers Logs — Meowerse Workers | Application `console.log` / `console.error` lines from Auth, Meowsenger, API, auth-bot and edge. Every Worker's `wrangler.jsonc` now declares an explicit privacy-safe `observability` block: logs on, invocation logs off, query-string redaction on, traces off and no destinations (`workers/*/wrangler.jsonc`, verified by `scripts/observability-config.test.ts` / `scripts/observability-preflight.ts`). | Cloudflare Workers Logs. Current Cloudflare docs: maximum retention 7 days; newly created Workers enable observability by default, invocation logs default on, head sampling defaults to 100%, and query-string redaction defaults off. Live dashboard settings must still be checked per Worker after deploy; committed config does not prove live state. | The explicit block disables invocation logs, which could otherwise retain request URLs/query strings and headers including `cf-connecting-ip` (e.g. `/tg/status?ticket=…`, `/auth/callback?code=…&state=…`, Durable Object `user=`/`chat=` query and `X-MW-Sid`). Console logs themselves are counts/codes only (see rows below); root-level export sinks (`logpush`, `tail_consumers`, `streaming_tail_consumers`, `otlp`, `logfwdr`) are rejected by the preflight. | `scripts/observability-config.test.ts` and `scripts/observability-preflight.ts` cover committed config and env overrides; `workers/auth/test/wrangler-config.test.ts` and `workers/meowsenger/src/wrangler-config.test.ts` cover CORS/flags. |
| Cloudflare Workers Logs — MeowQuiz rooms | Fixed-name operational metrics are JSON `{ "m": <name>, ...integerFields }` from `meowquiz/rooms/metrics.ts:6-23`; console errors are class-only. | `meowquiz/rooms/wrangler.jsonc:13` explicitly sets `"observability": { "enabled": true }`. Logs are stored in Cloudflare Workers Logs (max 7 days per current Cloudflare docs); room metrics are also visible through live `wrangler tail`. | **Over-collection risk despite privacy-preserving app metrics:** `observability.enabled=true` uses Cloudflare's default invocation logs (URL/query and request headers, including IP, are not disabled). Durable Object request logs also carry platform metadata such as the persistent `$workers.durableObjectId` instance identifier for room/registry DO requests when observability is enabled. The custom `metric()` lines contain no IDs/IP/text, but platform invocation logs are a separate sink and are not configured with `invocation_logs: false` or `redact_query_string: true`. Rate-limit keys stored in the Registry DO are truncated SHA-256 hashes, not raw IP/account IDs (`meowquiz/rooms/registry-core.ts:37-40`), and `hits` rows are pruned hourly (1 h normal / 24 h daily bucket; `rooms/registry-core.ts:424-431`). | `meowquiz/rooms/registry-core.test.ts:118-124` proves raw IP/account is absent from rate-limit keys. `meowquiz/library/lifecycle.test.ts` covers log codes; no dedicated test covers `metrics.ts` schema or safe `observability` settings. |
| Cloudflare Workers Logs — MeowQuiz library | Fixed log codes/names only: `config_invalid <VAR_NAMES>`, unhandled class `library: unhandled error`, `lifecycle_jobs_failed`, `revocation_retry_failed`, `public_cron_failed`, `lifecycle_job_failed <phase>`, `lifecycle_job_escalated <phase>`, `lifecycle_status` counts/ages, receiver reject codes, `public_reconcile_failed` (`meowquiz/library/worker.ts:81-87,216-225,279-283,580-614`; `library/lifecycle/jobs.ts:54-60,106-112,382-390`; `library/lifecycle/receiver.ts:22,52-58,88-91,160-179`; `library/public/routes.ts:132-137`). | `meowquiz/library/wrangler.jsonc:28` explicitly sets `"observability": { "enabled": false }`. No Workers Logs persistence; live `wrangler tail` can still stream. The MeowQuiz root static-assets Worker (`meowquiz/wrangler.jsonc`) has no `observability` block; it is low risk because static-asset requests do not invoke the Worker, but it is explicitly noted rather than omitted from the Worker inventory. | Privacy-positive: no invocation logs stored and no quiz content in console lines. Gap: cron/lifecycle errors are not retained in Workers Logs while disabled. If enabled, do not just flip it to `true`; also disable invocation logs and redact query strings. | `meowquiz/library/lifecycle.test.ts:773,936-940,1059-1082` asserts no subject, secret or job id in logs. |
| Cloudflare Web Analytics (Meowerse sites, D7) | Zone-injected `beacon.min.js` sends cookieless page-view/performance counts; policy says page address, referrer, browser/OS/device type, country and load timings, no cookies or cross-site identifier (`apps/auth-web/src/lib/legal.ts:29-30`, `apps/auth-web/src/pages/privacy.astro:96-100`). | Cloudflare Web Analytics; retention is Cloudflare-account controlled and not configured in the repo. | Narrowly allowed by CSP on Meowerse pages. Do not add another analytics script, consent-less tracking or new cookies. MeowQuiz's CSP blocks remote scripts and its README says no analytics, so the shared policy wording "our websites use Cloudflare Web Analytics" is broader than MeowQuiz's implementation. That is a policy/implementation alignment issue for the owner, not a reason to add the beacon to MeowQuiz. | `apps/auth-web/src/lib/csp-headers.test.ts:13-20`; `apps/meowsenger-web/src/lib/csp-headers.test.ts:13-20`; `apps/web/src/lib/csp.test.ts:21-29`; `apps/auth-web/src/lib/legal.test.ts:162-166`. |
| Auth security audit trail (`audit_log`) | One row per security outcome: fixed event name, account/client id where relevant, truncated IP (`IPv4 /24`, `IPv6 /48`), 16-hex SHA-256 User-Agent prefix (`workers/auth/src/audit.ts:5-9,98-116,136-144`). Never passwords, tokens, auth codes, session/CSRF ids, attempted usernames, full IPs or raw User-Agents. | Turso `audit_log`; deleted after 365 days (`workers/auth/src/housekeeping.ts:12,72`); rows of accounts deleted more than 30 days ago lose IP and UA hash (`workers/auth/src/lifecycle.ts:448-465`). Account deletion records its own final audit row; deleted-account rows age out at 365 days, with IP/UA stripped after 30 days. | This is a security log, not analytics. It contains account/client IDs and pseudonymous network/browser data; never export it to an analytics provider or join it to product analytics. Failure logging records only `audit_write_failed <event>` (`workers/auth/src/audit.ts:142-153`). | `workers/auth/test/audit.test.ts:542-600` (no secrets in audit args), `:604-628` (failure log carries only event name); `workers/auth/test/housekeeping.test.ts:36-45` (365-day deletion). |
| Auth abuse counters and Telegram login context | `rate_limits` buckets use keyed HMAC of client IP/action or account id (`workers/auth/src/index.ts:627-628`); Telegram `login_ticket_ctx` stores coarse country/browser/OS plus ticket context (`workers/auth/src/telegram.ts:127-147`). | Turso; `rate_limits` idle rows deleted after 7 days (`housekeeping.ts:16,73`); `login_ticket_ctx` deleted with the ticket plus grace/margin (`housekeeping.ts:74-76`). | Pseudonymous abuse/security state, not analytics. Raw IP is passed to rate-limit HMAC and Turnstile only (`index.ts:362,388,394,628`); Telegram context is coarse and short-lived. | `workers/auth/test/audit.test.ts`, `housekeeping.test.ts`, `hardening.test.ts`, `index.test.ts` cover truncation, retention and rate-limit keys. |
| Encrypted security journal and lifecycle outbox | `journal_pending` in Turso copied to separate D1 `JOURNAL_DB` as AES-256-GCM records; ids, timestamps, kinds only. Lifecycle outbox/recipients store signed event metadata; alerts carry counts/kinds/recipient client id only. | Journal retention 30 days (`workers/auth/src/journal.ts:25` and `docs/runbooks/security-journal.md:43`); outbox delivered rows 30 days / resolved 37 days (`housekeeping.ts:105-117`); tombstones 400 days; revocation checkpoints 8 days. | No secrets/subjects in log lines; alert text and log lines omit `sub` (`lifecycle.ts:289-292,430-436`). `OPS_ALERT_CHAT_ID` is `""` in committed config (`workers/auth/wrangler.jsonc:66-67`), so Telegram delivery is off unless owner sets it; live read-only status confirms production is log-only (`docs/runbooks/operational-readonly-status.md:80-81`). | `workers/auth/test/lifecycle.outbox.test.ts`, `journal.test.ts`, `journal-restore.test.ts`, `workers/auth/test/preflight.test.ts`; `workers/lifecycle-int/test/events.test.ts`. |
| Auth/Meowsenger operational logs | Auth: counts/status/class only (`workers/auth/src/housekeeping.ts:164-172`, `lifecycle.ts:353-360`, `index.ts:1320-1324,1470-1484`, `refresh.ts:102`, `token.ts:100`). Meowsenger: push decisions/delivery counts and service family only (`workers/meowsenger/src/conversation.ts:195-199,1034-1037`); lifecycle health counts/categories (`workers/meowsenger/src/lifecycle.ts:500-506`), logout report status (`lifecycle.ts:526`), lifecycle count/category logs; unhandled fetch/callback errors log safe error tags (`workers/meowsenger/src/index.ts:316-322`, `oidc.ts:155-159`); failed socket drop on account delete logs the chat id only (`workers/meowsenger/src/chatapi.ts:938-944`). | Cloudflare Workers Logs with explicit privacy-safe `observability` config in every Worker (`workers/*/wrangler.jsonc`: logs on, invocation logs off, query redaction on); no repo retention configuration; Cloudflare max 7 days when stored. | **No quiz/chat message content, emails, passwords, tokens or nicknames found in logs.** Push logs are explicitly counts/status/service-family and tests reject IDs/endpoints. Residual risk: `chat=${chat_id}` (`workers/meowsenger/src/chatapi.ts:943`) is an opaque internal identifier retained on a deletion-failure log. Error paths use safe error tags only (`errorTag`, class/code), never raw driver messages/stacks. | `workers/meowsenger/src/conversation.push.workers.test.ts:205-215,698-704,1250-1258` (no chat/user/endpoint/secrets in push logs); `workers/meowsenger/src/lifecycle.test.ts:63-84` (no subject in receiver logs); `workers/meowsenger/src/chatapi.test.ts:1453-1463` (delete-account log has chat id only, no user id); `workers/meowsenger/src/index.test.ts:252-259` (session hash never in a loggable URL); `workers/meowsenger/src/lifecycle2.test.ts` covers counts/categories logs. |
| Meowsenger health endpoint and lifecycle ping | Public cross-origin (credentials omitted) `GET /health` returns `{ ok: true }`, no-store (`workers/meowsenger/src/index.ts:157-160`). Hourly lifecycle health ping sends counts, oldest age, parked/dead categories to Auth `/lifecycle/subject-status` (`workers/meowsenger/src/lifecycle.ts:488-506`). | `/health` is live-only; health report is processed by Auth into daily alerts/rate-limit buckets, not stored as analytics. Failure logs only status/network (`workers/meowsenger/src/lifecycle.ts:506`). | No identity or content. Auth cron/outbox alerts remain log-only while `OPS_ALERT_CHAT_ID` is empty. | `workers/meowsenger/src/index.test.ts:44-50` (`/health`); `workers/meowsenger/src/lifecycle.test.ts`, `workers/auth/test/lifecycle.status.test.ts`; production read-only evidence in `docs/runbooks/operational-readonly-status.md`. |
| Other Meowerse Workers (API, auth-bot, edge) | No custom `console.*` logging found in `workers/api/src`, `workers/auth-bot/src` or `workers/edge/src`. Auth-bot webhook URL contains `PATH_SECRET` by design (`workers/auth-bot/wrangler.jsonc:3-8`). | Cloudflare platform metrics; Workers Logs configured explicitly in each Worker with invocation logs off and query redaction on. | Keep Workers Logs invocation logs off/redacted for auth-bot especially because its webhook URL path carries a secret; never paste that URL into logs. | No log tests found. |
| MeowQuiz rooms metrics and Registry | 13 fixed metric names (`room_created`, `room_closed`, `room_expired`, `room_full`, `rate_limited`, `origin_denied`, `owner_recovery`, `operator_self`, `auth_unavailable`, `cleanup_sockets`, `push_priv_failed`, `unpin_failed`, `lifecycle_room_failed`) plus integer fields (`meowquiz/rooms/metrics.ts:6-23`). Calls at `rooms/worker.ts:144,179,214,274,295,368,390`, `rooms/room-do.ts:153,432,735,792`, `rooms/lifecycle-worker.ts:42`. Unhandled/misconfiguration errors log class/fixed reason only (`rooms/worker.ts:147-150,188-191`; `rooms/room-do.ts:694-699`). | Workers Logs via `rooms/wrangler.jsonc:13` (max 7 days per Cloudflare docs) and live `wrangler tail`. | App metrics contain no room/account/IP/device/code/label/quiz text. Platform invocation logs are the outstanding risk (see Workers Logs row). Registry rate-limit keys are 16-hex SHA-256 prefixes and prune hourly (`registry-core.ts:37-40,424-431`). | `meowquiz/rooms/registry-core.test.ts:118-124`; `meowquiz/rooms/leak.test.ts`, `rooms/worker.test.ts:779` (token never in outbound URL), `src/contracts/redaction.test.ts` (wire redaction). No metric-schema test. |
| MeowQuiz library and public library | Fixed-code logs only (see library row); public library anonymous counted play/copy stores keyed HMAC of IP or IPv4 / IPv6 /64 (`meowquiz/library/public/routes.ts:157-175,374-381`; policy details in `apps/auth-web/src/pages/privacy.astro:78`). Public `pub_usage` rows retained current + previous UTC day (`meowquiz/library/public/sweep.ts:165,204`). | D1 `meowquiz-library`; policy-listed retention for public listings, moderation, usage, backups; `observability.enabled=false` means console logs not persisted. | No quiz text/answers in logs; public listing data is user-published content, not analytics. Rate-limit in-memory map uses raw IPv4 or IPv6 /64 key only inside the isolate, not persisted; counted play uses HMAC. | `meowquiz/library/lifecycle.test.ts:773,936-940,1059-1082`; `library/public/routes.test.ts`, `library/public/core.test.ts`, `library/public/lifecycle.test.ts`. |
| Local performance instrumentation (Meowerse) | `apps/meowsenger-web/perf/instrument.ts:1-4` is injected by Playwright locally and is not bundled. Captures page-local WS timings, indicator state, layout-shift/long-task/event timings and CSP errors; `perf/run.ts:1-6,424-440` writes local `/var/tmp/mw-perf` results and only updates `docs/performance` with `--publish`. Local mock backend runs on `127.0.0.1` (`perf/mock-server.ts:160-163`). Lighthouse/budget/scripts and Playwright CLS checks are local only (`apps/web/scripts/lighthouse.ts:1-10`; `apps/auth-web/tests/e2e/stability.spec.ts:23-33`; `apps/web/tests/e2e/projects.spec.ts:58-70`). | Local files / repository docs; no server storage or upload. | No production user data; fixtures are synthetic. Useful privacy-preserving model for anonymous CWV work, but not production collection. | Local scripts themselves; `perf/*-check.ts`; `scripts/budget.test.ts`; e2e tests. |
| Local performance instrumentation (MeowQuiz) | `tools/bench.ts` (data-path microbench), `tools/bench-storage.ts` (IndexedDB/storage benchmark), `tools/arena-capacity.ts:1` (local rules capacity benchmark; no network/billing estimate), and Playwright/client reconnect tests (`rooms/client.test.ts:238-272,370,411-426`). | Local stdout and docs under `docs/PERFORMANCE.md`, `docs/DURABILITY.md`, `docs/ARENA-CAPACITY.md`; no production endpoint. | No user data or remote analytics. Reconnect tests verify backoff/stale behavior client-side, but do not aggregate production failure rates. | `src/services/arena-client.test.ts`, `rooms/client.test.ts`, `rooms/sockets.test.ts`, `rooms/room-do.test.ts`. |
| Status probes | Meowerse web probes auth OIDC discovery and Meowsenger `/health`; MeowQuiz status is static "online status unchecked" (`apps/web/src/content/projects/auth.json:34`, `meowsenger.json:33`, `meowquiz.json:51-54`). | Browser-side probe only (`apps/web/src/lib/probe.ts`), no analytics storage. | No identifiers beyond a normal public HTTPS request. | `apps/web/src/lib/probe.test.ts`, `apps/web/tests/e2e/probes.spec.ts`. |

## Allow / deny table (review decision)

| Data / capability | Decision | Guardrail |
|---|---|---|
| Cloudflare platform aggregate metrics: Worker errors, latency, CPU; D1 rows read/written; Durable Object CPU/storage/request counts | **Allow (existing platform, preferred first)** | Use Cloudflare dashboard/account metrics; no app database or analytics SDK. Keep within existing/free allowance; no paid add-on or third-party export without owner approval. |
| Existing fixed-name operational counters and counts-only logs (Meowsenger push/lifecycle, MeowQuiz rooms `metric()`, Auth housekeeping/lifecycle) | **Allow (existing)** | Fixed event name plus integers/status/category codes only. No IDs, IPs, room/chat/account IDs, tokens, device keys, text or free-text labels. Do not turn into user-level analytics. |
| Auth security audit log (`audit_log`), keyed rate limits, login ticket context | **Allow as security records only; deny for analytics** | Existing retention/minimisation. Truncated IP and hashed UA only in audit; never export/join with analytics. Keep 365-day deletion and 30-day deleted-account minimisation. |
| Existing Cloudflare Web Analytics (Meowerse sites, D7) | **Allow as cookieless page/performance counts only** | No new script/provider/cookie/fingerprint; keep narrow CSP. Confirm policy wording and MeowQuiz's non-use with owner before changing anything. |
| Anonymous Core Web Vitals (LCP/INP/CLS) aggregates | **Allow via existing Cloudflare Web Analytics where already live, or local instrumentation; no new service** | No new beacon script/service, no per-user timelines, no cross-page identifiers. For MeowQuiz, local measurements only until owner accepts policy/CSP/offline tradeoff. |
| Local perf/bench harness output | **Allow** | Local files or manually committed synthetic aggregate baselines only; never upload user identifiers. Do not ship Python/Node instrumentation into production bundles. |
| Optional aggregate feature usage (fixed counters, e.g. room lifecycle already present; future feature totals) | **Allow only after owner privacy review** | New event names must be enumerated, integer-only, no identifiers/content; privacy policy updated in the same release before activation; tests assert fields/schema. |
| Arena connection/reconnection failure rates (aggregate counts/success ratio) | **Allow only after owner privacy review; not currently collected** | Add to existing `rooms/metrics.ts` pattern or existing Workers Logs only: fixed names + integer counts, no room/participant tokens, nicknames, IP, quiz content, or free-text close reason. Prefer server-side counters; sample/summarize without per-user state. |
| Quiz titles, question text/options/answers, host notes, images, media, quiz content metadata | **Deny (never analytics)** | Do not log or send in metric events; existing rooms/library worker errors deliberately log class only because error text could echo quiz content (`rooms/worker.ts:147-150`, `rooms/room-do.ts:694-699`, `library/worker.ts:279-283`). |
| Participant answers, per-person correctness/timing, nicknames, scores linked to a person, results snapshots | **Deny (never analytics)** | Existing Arena result/recovery data is operational and policy-scoped (`apps/auth-web/src/pages/privacy.astro:79-80`), not analytics; logs contain none. |
| Meowsenger message bodies, edits, reactions, search terms, previews, chat list, subscribers/endpoint URLs/keys, user IDs | **Deny** | Existing push/lifecycle logs are counts/status/service-family only (`conversation.ts:195-199,1034-1037`). Keep tests that reject IDs/endpoints/secrets. |
| Usernames, emails, passwords, recovery codes, session/CSRF ids, OAuth/auth codes, tokens, secrets, JWTs, public-library report details | **Deny** | Except existing purpose-bound security/account records under their documented retention; never in logs or analytics. |
| Raw IP addresses, raw User-Agent, precise location, device fingerprints, cross-site identifiers | **Deny for analytics**; security truncation/hash only where already documented | Auth audit stores only truncated IP + 16-hex UA prefix; rate limits use keyed HMAC; public counted play uses keyed HMAC. Do not record raw headers via platform invocation logs. |
| Platform invocation logs retaining URLs/query strings/headers by default | **Deny as currently configured where it can retain query/header values; require explicit safe config or disable** | Set `redact_query_string: true` and `logs.invocation_logs: false` (or `observability.enabled: false`) in each Worker; no `destinations`/Logpush/OpenTelemetry unless separately reviewed. |
| New analytics SDK/service (Google Analytics, Plausible, PostHog, Sentry, ad pixels, etc.), consent-less tracking | **Deny** | No new service, no cookie, no fingerprint, no paid infra. Revisit only with explicit owner decision, privacy-policy change and tests in the same release. |
| Session recording/replay, screen recording, keystroke/heatmap capture, advertising audiences, cross-site visitor IDs | **Deny (never)** | Explicit policy/context exclusion. |
| New log export/retention destination, Logpush, Tail Worker or third-party processor | **Deny without separate privacy/security review** | Keep logs inside the existing Cloudflare account; verify retention in dashboard. |

## Privacy safeguards already in the code

- **Class-only/fixed-code worker errors** in MeowQuiz rooms and library: `rooms/worker.ts:147-150`,
  `rooms/room-do.ts:694-699`, `library/worker.ts:279-283`; config logs print variable names only
  (`library/worker.ts:81-87,216-225`; tested at `library/lifecycle.test.ts:936-940`).
- **MeowQuiz rooms metric schema** is a closed TypeScript union of fixed names plus integer fields
  (`rooms/metrics.ts:1-23`), with no room/account/IP/device/code/label/quiz text in the emitted custom
  metric. Registry rate-limit keys are truncated SHA-256 and never raw IP/account
  (`rooms/registry-core.ts:37-40`; tested at `rooms/registry-core.test.ts:118-124`).
- **Auth audit minimisation and retention** truncates IP to `/24` or `/48`, hashes UA to 16 hex,
  never stores credential material, deletes audit rows after 365 days, and strips IP/UA from deleted
  accounts' audit rows after 30 days (`workers/auth/src/audit.ts:5-9,98-116`; `housekeeping.ts:12`;
  `lifecycle.ts:448-465`).
- **Meowsenger push/lifecycle logs avoid identifiers, endpoints and content**: push logs only counts,
  HTTP status and push-host family (`conversation.ts:195-199,1034-1037`), tested against chat/user/
  endpoint/secret leaks (`conversation.push.workers.test.ts:205-215,698-704,1250-1258`); lifecycle
  receiver logs never contain `sub` (`lifecycle.test.ts:63-84`); the session hash never rides in a
  loggable internal URL (`index.test.ts:252-259`).
- **Local performance instrumentation is not production collection**:
  `apps/meowsenger-web/perf/instrument.ts:1-2` is injected with Playwright locally; outputs go to
  local `/var/tmp/mw-perf` or docs only with `--publish` (`perf/run.ts:1-6,424-440`); mock backend is
  `127.0.0.1` only (`perf/mock-server.ts:160-163`). MeowQuiz bench/capacity tools make no production
  analytics request (`tools/arena-capacity.ts:1`; `docs/ARENA-CAPACITY.md`).
- **No third-party analytics/tracking SDKs, cookies-for-analytics, session recording or paid
  observability infrastructure found** in either repository. Existing cookies are Auth/Meowsenger/
  MeowQuiz session/transaction/CSRF cookies and whatever Cloudflare Turnstile requires; Cloudflare Web
  Analytics is cookieless. localStorage/sessionStorage hold app preferences or local seats, not
  analytics visitor IDs.

## Findings and gaps

1. **High — Worker invocation-log over-collection risk (config).** Cloudflare Workers Logs invocation
   logs default to recording request URL/query and selected headers, including `cf-connecting-ip`, with
   query-string redaction off and only heuristic redaction of keyword-named values (7-day maximum
   retention per current Cloudflare docs). MeowQuiz rooms
   enables observability with defaults (`meowquiz/rooms/wrangler.jsonc:13`), so platform logs can retain
   IP headers and URL query data even though `meowquiz/rooms/metrics.ts:1-4` promises app metrics never include
   IP. **Update 2026-12-18:** every Meowerse Worker now commits the explicit privacy-safe block
   (`workers/*/wrangler.jsonc`; `scripts/observability-preflight.ts` rejects invocation logs, query
   redaction off, traces, destinations and root-level export sinks at root and env level; tests run in
   hosted CI and local gate). `/tg/status?ticket=…` (`workers/auth/src/index.ts:917,1613`) and
   `/auth/callback?code=…&state=…` (`workers/meowsenger/src/index.ts:162`) therefore no longer retain
   platform invocation logs from this config. MeowQuiz rooms still needs its own safe observability
   config follow-up; live dashboard/account-level log sinks still require owner verification.

2. **Medium — MeowQuiz library observability is off while rooms is on.** `meowquiz/library/wrangler.jsonc:28`
   sets `enabled: false`, so fixed-code lifecycle/cron errors are not retained in Workers Logs. Do not
   simply flip it to true: if error visibility is wanted, enable with invocation logs off and query
   strings redacted, and add a config test. Privacy-positive today: no library invocation logs.

3. **Resolved 2026-12-18 — Error tags replace raw stack/driver text.** Meowsenger fetch/callback
   (`workers/meowsenger/src/index.ts:322`, `oidc.ts:159`) and Auth journal (`workers/auth/src/journal.ts:71-81`)
   now log safe error tags (class/code) only, matching the pattern elsewhere, with no raw Error.stack or
   driver message. Keep the synthetic secret-bearing error tests in the workers suites.

4. **Low — Opaque chat id on delete-account failure.** `workers/meowsenger/src/chatapi.ts:943` logs
   `delete_account socket_drop_failed chat=<chat_id>`. No message/user content; the test pins that no
   user id is present (`chatapi.test.ts:1453-1463`). If strict minimisation is desired, drop the chat id
   in a follow-up; keep an aggregate failure counter instead.

5. **Gap — Arena connection/reconnection failure rates.** Client reconnect backoff/stale handling
   exists (`meowquiz/src/services/arena-client.ts:191-220`; `src/sync/connected/socket.ts:52-58,150-165`),
   but `rooms/arena-do.ts` has no metric/log calls and `rooms/metrics.ts` has no reconnect/close-failure
   event. No server-side aggregate rate can be computed today. Add fixed-name integer counters only
   after privacy review (no room/participant tokens, nicknames, IPs, answers or free-text reasons).

6. **Gap — Anonymous real-user Core Web Vitals.** No first-party CWV collector exists in production
   code. Meowerse relies on cookieless Cloudflare Web Analytics page/performance counts on allowed sites;
   local harnesses/tests cover synthetic CLS/INP/WS timings (`apps/meowsenger-web/perf/instrument.ts:1-4`;
   `apps/auth-web/tests/e2e/stability.spec.ts:23-33`; `apps/web/tests/e2e/projects.spec.ts:58-70`;
   MeowQuiz `tools/bench.ts`, `arena-capacity.ts`). MeowQuiz has no production CWV because its strict CSP
   and offline design block remote scripts. Use existing Cloudflare reporting where already allowed;
   do not add a new RUM script/service.

7. **Gap/policy alignment — Cloudflare Web Analytics wording vs MeowQuiz.** Shared policy says "our
   websites use Cloudflare Web Analytics" (`apps/auth-web/src/pages/privacy.astro:100`) and the partner
   table says "on every page of our websites" (`apps/auth-web/src/lib/legal.ts:30`), while MeowQuiz's
   CSP is same-origin only (`meowquiz/public/_headers:4,10`) and README says no analytics/remote
   requests (`meowquiz/README.md:46-47`). Owner/legal review should either qualify the policy (e.g.
   Meowerse-hosted sites only) or explicitly accept/enable a beacon on MeowQuiz with policy, CSP and
   offline tests. Do not silently add remote scripts to MeowQuiz.

8. **Gap — health/alerting coverage.** Meowsenger has public `/health` (`workers/meowsenger/src/index.ts:157-160`);
   Meowerse web probes auth discovery and Meowsenger `/health`; MeowQuiz status is intentionally
   unchecked (`apps/web/src/content/projects/meowquiz.json:51-54`). Lifecycle alerts are log-only in
   committed config because `OPS_ALERT_CHAT_ID` is empty (`workers/auth/wrangler.jsonc:66-67`; live
   read-only status in `docs/runbooks/operational-readonly-status.md:80-81,122-124`). If alert delivery is
   wanted, that is an owner config/runbook decision, not an analytics change.

9. **Retention and export clarity.** Application retention is documented in code/policy (Auth audit,
   rate limits, ticket context, lifecycle/journal; MeowQuiz lifecycle/public usage/room expiry). Cloudflare
   Workers Logs max retention is 7 days per current Cloudflare docs. Every Meowerse Worker now declares
   explicit persist/sampling/destination settings (`logs.persist: true`, head sampling 1, no destinations,
   invocation logs off, query redaction on) verified in repo by `scripts/observability-preflight.ts`;
   live dashboard/account-level settings (including Logpush/Tail Workers) must still be verified by the
   owner after deploy. No Logpush/OpenTelemetry/third-party destination is configured in either repo. Cloudflare Web Analytics
   retention is account-controlled and should be recorded from the dashboard before relying on it.

10. **Positive — no concrete app-side leak of denied content found.** Repository inspection found no
    quiz titles/question text/answers/nicknames, participant answers, chat messages, emails, passwords,
    tokens/secrets or session IDs in application log statements. Existing MeowQuiz/Auth/Meowsenger tests
    reject subjects, job ids, secrets, chat/user IDs and push endpoint URLs in logs/wire output. The
    main risk is platform log metadata (finding 1), not `console.*` payloads.

## Concrete low-risk next steps

1. **Owner: lock down Worker log config (no new service).** Meowerse Worker configs are now committed
   and preflighted; inspect the live Cloudflare Observability setting after deploy, and finish MeowQuiz
   rooms/root Worker explicit observability config.
   Recommended privacy-safe settings when logs are desired:
   ```jsonc
   "observability": {
     "redact_query_string": true,
     "logs": {
       "enabled": true,
       "head_sampling_rate": 1,
       "invocation_logs": false,
       "persist": true
     }
   }
   ```
   Keep `traces.enabled` off, add no `destinations`, and consider `enabled: false` where error logs are
   not needed. Do this for MeowQuiz `rooms/wrangler.jsonc` first; then decide MeowQuiz library and the
   Meowerse Workers (especially auth-bot, whose webhook path carries `PATH_SECRET`). Add small config
   tests asserting safe observability fields in both repos.

2. **Use existing Cloudflare metrics first.** Add dashboard/alert review for Worker errors and latency,
   D1 rows read/written, and Durable Object CPU/storage/request counts. Set owner thresholds in the
   Cloudflare dashboard instead of building a new service. Keep sampling/ingestion within the existing
   plan and re-check billing after any change.

3. **Anonymous CWV without new infrastructure.** On Meowerse sites, confirm the existing cookieless
   Cloudflare Web Analytics dashboard already reports Core Web Vitals from the allowed beacon; use it
   read-only. For MeowQuiz, keep local Playwright/bench evidence. If real-user CWV is later wanted for
   MeowQuiz, owner must first approve the policy/CSP/offline tradeoff; do not add a third-party RUM SDK.

4. **Add Arena reconnect aggregates only through existing metrics, after approval.** Extend
   `rooms/metrics.ts` with a small closed set of fixed event names and integer counts (e.g. connect,
   reconnect attempt/success/failure bucket, close category; no IDs/tokens/nicknames/IPs/answers), test
   the emitted JSON keys/types, and update the allow/deny table and privacy policy before enabling. Use
   existing Workers Logs; no new analytics service.

5. **Optional feature-usage totals.** If needed later, add fixed-name integer counters to the existing
   `metric()`/counts-only pattern for features whose totals are useful (e.g. library publish vs local
   play), never per-user or per-quiz dimensions. Require owner review and policy update in the same
   release.

6. **Hardening follow-up (small, separate PR).** Error logs are already class/code safe tags instead
   of raw stack/driver text; only decide whether to drop the opaque chat id from `chatapi.ts:943`.

7. **Health/alerting decision.** Owner decides whether `OPS_ALERT_CHAT_ID` should be non-empty so
   lifecycle alerts go to Telegram instead of log-only, and whether MeowQuiz needs a public health probe.
   No new analytics service is involved.

## Owner activation and privacy review checklist

Before enabling any new collection or changing Worker log settings:

1. Review the allow/deny table above and confirm the no-new-analytics-service stance.
2. Verify each Worker's live Cloudflare Observability configuration, retention, sampling and any
   destinations in the dashboard; do not assume repo defaults. Add explicit safe config in the owning
   repo (`redact_query_string: true`, `logs.invocation_logs: false` or disabled; no export destinations).
3. Confirm existing Cloudflare Web Analytics (Meowerse sites, cookieless) is still the only analytics
   script; align the shared privacy policy/partner table and MeowQuiz README/CSP stance if needed.
4. For any new metric (Arena reconnect, feature totals, CWV), specify event names, integer fields,
   retention, purpose and non-collection list; implement in the owning repo using existing Workers
   metrics/logs/local harness; add tests asserting schema and privacy negatives.
5. Update the privacy policy/legal tests and any CSP/README copy in the same release **before** switching
   the metric on; record owner approval and the Cloudflare retention/observability settings verified.
6. Do not add cookies, fingerprints, session recording, advertising/third-party analytics, paid
   infrastructure, Logpush/OTel destinations or new services. If a future proposal requires any of
   those, stop and require a separate explicit privacy/product decision.
