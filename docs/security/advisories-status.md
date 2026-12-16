# Security advisories status

Last verified: 2026-12-16. Scope: the Bun workspace at the repository root
(`package.json`, `bun.lock`, `apps/*`, `packages/*`, `workers/*`) and a
read-only check of the separate `alxnko.dev` and `alxnko.dev/video` lockfiles.
No production database or deployment secret was accessed.

## Scan commands and results

```bash
bun install --frozen-lockfile
bun audit --json
osv-scanner scan --lockfile bun.lock --format json --output-file /tmp/osv.json
```

After the changes below, `bun audit` and OSV-Scanner agree on one remaining
package: `css-what@7.0.0` with three moderate advisories. There are no
high or critical findings in the meowerse workspace. Both scanners exit 1
while any advisory remains.

Read-only external scans used the same OSV-Scanner command on
`alxnko.dev/bun.lock` and `alxnko.dev/video/bun.lock`.

## Meowerse advisory disposition

| Package | Found | Disposition | Result / exposure |
|---|---|---|---|
| `sharp` | `0.35.2`, 2 high: GHSA-rgj7-g3m4-5g8c, GHSA-wq5f-xc86-pv6w | **Fixed** | Upgraded Wrangler from `4.116.0` to `4.173.1`; Miniflare `5.20261208.1` pins `sharp@0.35.5`. The package was only reachable through Wrangler/Miniflare CLI and test tooling, not shipped in Workers. |
| `undici` | `7.28.0`, 23 high/moderate/low: GHSA-2gqq-gqf2-x968, GHSA-2jfj-6hjv-fm6j, GHSA-2m5v-pch6-74hx, GHSA-3wwx-pv8p-q78v, GHSA-3xpg-4rpp-hhhm, GHSA-4cwx-7wf7-3272, GHSA-4qv8-2p9j-2685, GHSA-4w7w-5xrc-9h26, GHSA-55wc-3pg8-jfw6, GHSA-8436-99hf-9mmv, GHSA-8xcm-r25x-g524, GHSA-9fm3-97px-rjf6, GHSA-f72v-6w45-q472, GHSA-jr45-8vmc-qm54, GHSA-m8rv-5g2x-5cg5, GHSA-pmjh-fq2x-6v4x, GHSA-qrxm-fqhp-jwvm, GHSA-r53p-7pc4-xj5r, GHSA-rfgv-xxqx-mfg5, GHSA-rx4f-c7p8-82vq, GHSA-v3r7-h72x-cjcm, GHSA-w293-vg96-wgc3, GHSA-xjj6-f33q-929c | **Fixed** | The old exact pin in `wrangler@4.116.0 -> miniflare@4.20260730.0` is gone. Top-level `undici` moved down from `8.14.1` to `8.13.1` (used by Wrangler/Miniflare and `@cloudflare/workers-utils`), while `8.14.1` remains nested under `jsdom` and `unifont`. OSV query returns zero advisories for both `8.13.1` and `8.14.1`; no `7.x` copy remains. Dev/CLI only; production Workers use platform `fetch`/undici. |
| `ws` | `8.21.0` in old Miniflare and `8.21.3` via `happy-dom`/`@libsql/isomorphic-ws`; 1 high: GHSA-37g9-w4hg-h9qr | **Fixed** | Updated `@cloudflare/vitest-plugin` to `1.11.3`, Wrangler to `4.173.1`, and refreshed `ws`; the lockfile now uses a single `ws@8.23.1` (fixed at `8.23.0`). The Workers web path uses the global `WebSocket`; `ws` was Node test/script and Miniflare tooling. |
| `css-what` | `7.0.0`, 3 moderate: GHSA-2xp8-p559-r942, GHSA-4x64-245j-54h4, GHSA-9j36-46c5-8qff | **Deferred, documented** | Build-time only through `astro -> svgo@4.1.0 -> css-select@6.0.0 -> css-what` (and `svgo`'s direct dependency). No untrusted selector input is processed. The advisories are fixed only in `8.1.0`, a major release that is ESM-only and outside the `^7.0.0` ranges in `svgo` and `css-select`. Forcing an override would bypass upstream compatibility tests. Reassess when `svgo`/`css-select` supports `css-what >= 8.1.0`; until then, keep SVG selector input repository-controlled. |

Direct workspace dependency upgrades (all published more than 72 hours before
this audit):

- `wrangler` `4.116.0 -> 4.173.1` in `workers/api`, `workers/auth`,
  `workers/auth-bot`, `workers/edge`, `workers/meowsenger`.
- `@cloudflare/vitest-plugin` `^1.8.5 -> ^1.11.3` in `workers/meowsenger`.
- `@libsql/client` `^0.17.4 -> ^0.18.0` in `workers/api`, `workers/auth`,
  `workers/lifecycle-int`.
- `ws` refreshed within its existing ranges to `8.23.1`.

Exact transitive lockfile delta (`git diff origin/master..HEAD -- bun.lock`):

- `miniflare` `4.20260730.0 -> 5.20261208.1`; old nested copies
  (`5.20261118.0-beta` under `@cloudflare/vitest-plugin` and
  `wrangler@4.165.0`) are removed.
- `workerd` and all five `@cloudflare/workerd-*` platform packages
  `1.20260730.1 -> 1.20261208.1`.
- `esbuild` and its 26 `@esbuild/*` optional platform packages
  `0.28.1 -> 0.28.2`.
- `@cloudflare/workers-utils` `0.55.0 -> 0.64.0`,
  `@cloudflare/kv-asset-handler` `0.5.0 -> 0.5.1`, and
  `@cloudflare/unenv-preset` `2.16.1 -> 2.16.2`.
- `@libsql/core` `0.17.4 -> 0.18.0` (transitive via `@libsql/client`); the
  remote web/Hrana path is unchanged (see the driver assessment below).
- `undici`: top-level moved down `8.14.1 -> 8.13.1`. The `8.14.1` entry is now
  nested only under `jsdom` and `unifont`. Old nested `7.28.0` (Miniflare) and
  `7.30.1` copies are removed. OSV reports zero advisories for both `8.13.1`
  and `8.14.1`.
- `ws` `8.21.3 -> 8.23.1`; nested `8.21.0` copies under old Miniflare entries
  are removed.
- Miniflare now uses `sharp@0.35.5` (old nested `0.35.2` removed; top-level
  `sharp@0.35.5` unchanged) and adds nested
  `@cloudflare/workers-types@5.20261208.1`, `@types/ws@8.5.10`, and
  `zod@4.6.6`.
- `blake3-wasm@2.1.5` is removed.

## Supply-chain cooldown exception policy

The normal rule in `bunfig.toml` remains
`minimumReleaseAge = 259200` (72 hours). Urgent verified security fixes are
allowed to bypass the wait without adding a permanent exception:

1. Confirm the advisory applies to the installed version and that the patched
   version is a real registry release.
2. Review the release diff/changelog and the affected dependency path.
3. Use a one-off CLI exclusion (`--minimum-release-age-excludes=<package>`)
   for the single package, or a temporary `minimumReleaseAgeExcludes` entry.
   Do not add a blanket exclusion.
4. Run `bun install --frozen-lockfile`, the relevant tests/typecheck, and
   record the advisory IDs, versions, verification, and removal condition in
   this file. Owner review is required before merge, but the fix is not held
   for 72 hours.
5. Remove the temporary configuration as soon as the release ages past 72
   hours, or immediately if the exception was only a CLI flag.

No cooldown exception was needed for the changes in this audit because every
selected version was already older than 72 hours.

## libSQL / Turso driver assessment

`@libsql/client` was upgraded from `0.17.4` to `0.18.0`. Registry metadata
shows `0.18.0` published on 2026-09-02. A package diff shows:

- The `@libsql/client/web` entry point and its HTTP/WebSocket/Hrana code are
  unchanged.
- `@libsql/core` `0.18.0` differs from `0.17.4` only in its package version.
- The local `sqlite3` client in `0.18.0` adds a small connection pool for file
  databases, with transaction-owned connections and in-memory/sync databases
  capped at one connection. Public `execute`/`batch` contracts are unchanged.
- Workers use `@libsql/client/web` with the `libsql://` URL and existing
  `execute`/`batch` calls. Local Node tests and maintenance scripts exercise
  the sqlite3 path; typecheck and workspace tests passed after the upgrade.

No production database was touched. The remote driver protocol, retry/batching
behavior, and query budgets are unchanged; the performance effect is limited
to local Node sqlite3 concurrency (better isolation between transactions, with
the existing `concurrency` option honored).

`@tursodatabase/serverless@1.4.1` was also reviewed as the newer fetch-only
driver. It has a libSQL compatibility layer (`/compat`) with `createClient`,
`execute`, and `batch`, and its direct batch API accepts transaction modes.
Migration is **not** a drop-in package swap to make in a security audit: it
replaces the Hrana/WebSocket protocol path, needs staging verification of auth
`batch(..., "write")` semantics, retry/error behavior, query limits, and
server/performance measurements. It remains a separate, owner-approved
migration. No production DB change or driver migration was attempted here.

## Varlock assessment

No Varlock dependency, schema, or configuration exists in meowerse today.
Local deployment values are loaded by shell scripts from a gitignored `.env`,
while Worker runtime secrets are installed through `wrangler secret put` and
`wrangler secret list` (and Terraform). A bounded pilot is not clearly
self-contained yet: adding Varlock would cross the local `.env`/deploy-secret
boundary and need a decision on schema naming, CI behavior, and whether any
secret values are read locally.

Deferred rather than adding a dependency in this audit. A future low-risk
pilot should start with a non-blocking schema for `.env.example` names only
(no values), run as a standalone script, and leave deploy scripts untouched
until reviewed. No Varlock changes were made.

## Separate video lockfile and alxnko.dev (read-only)

Both external checks were inspection-only; `alxnko.dev` was not modified.

### `alxnko.dev/video/bun.lock` — residual advisories **not closed**

OSV-Scanner reports 11 vulnerable package versions across 9 package names:

| Package | Installed | Advisories | First fixed versions |
|---|---:|---:|---|
| `@eslint/plugin-kit` | `0.2.8` | 1 low | `0.3.4` |
| `cross-spawn` | `7.0.6` | 3 high/critical | `6.0.7`, `6.0.8`, `7.1.0`, `7.1.1` |
| `fast-uri` | `3.1.8` | 4 | `2.4.8`, `3.1.9`, `4.2.3` |
| `minimatch` | `9.0.9` | 2 | `11.0.1`, `11.0.8` |
| `semver` | `6.3.1`, `7.5.3`, `7.8.5` | 1 each | `5.7.3`, `6.3.2`, `7.8.6` |
| `source-map-js` | `1.2.1` | 1 high | `1.2.2` |
| `terser` | `5.51.2` | 1 | `4.8.2`, `5.51.3` |
| `ws` | `8.21.0` | 1 high | `5.2.8`, `6.2.7`, `7.5.14`, `8.23.0` |
| `zod` | `4.5.4` | 1 high | `4.6.6` |

This is the local Remotion/Playwright/ESLint video toolchain. The findings are
not shipped in a production runtime, but the separate lockfile still needs
its own dependency refresh in `alxnko.dev` (including verifying the Remotion
toolchain after updates). No closure was verified.

### `alxnko.dev/bun.lock` — reachability report only

- `astro@7.3.3`: GHSA-mh32-jxcr-mh9f (XSS via dynamic tag names, fixed
  `7.4.5`) and GHSA-r3h5-4585-7x3w (`@astrojs/node` image endpoint path
  confusion, fixed `7.4.7`). This site is `output: "static"` with no
  `@astrojs/node` adapter; no dynamic untrusted tag is used in the inspected
  source. Build-time content is repository-controlled.
- `vite@8.3.0`: 6 advisories, fixed `8.3.3`/related lines. These affect the
  Vite dev server, middleware, `server.fs` checks, and `launch-editor`
  (including Windows command handling). Production output is static; the site
  is not a Vite server runtime. Development exposure would require an exposed
  dev server or untrusted local editor invocation.
- `css-what@7.0.0`: same 3 moderate build-time advisories as meowerse;
  repository-controlled SVG processing only.

Follow-up: refresh the `alxnko.dev` lockfile in its own repository/PR and
rerun OSV-Scanner. The checked `chore/tooling-security` worktree still carried
the old lockfile versions at inspection time.
