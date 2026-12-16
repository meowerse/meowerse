# Dependency and GitHub Actions security

Audit date: 2026-12-16. Scope: Bun workspace dependency policy, Knip dependency
hygiene, OSV-Scanner lockfile findings, gitleaks, and GitHub Actions hardening.

Scanners are **not** wired into CI: they need the network and changing advisory
databases would make PR checks flaky. Run them locally on a clean tree before
dependency or workflow changes and record exceptions here. CI keeps the offline
workflow guard (`bun scripts/ci-lint.ts`) and `bun install --frozen-lockfile`.

## Commands

```bash
bun install --frozen-lockfile
bun scripts/ci-lint.ts
bunx knip --no-progress
osv-scanner scan --lockfile bun.lock --format json --output /tmp/osv.json
gitleaks detect --no-git --redact --source . --report-format json --report-path /tmp/gitleaks.json
uvx --from actionlint-py actionlint .github/workflows/ci.yml .github/workflows/deploy.yml
uvx zizmor --persona=auditor --format plain .github/workflows
bun run typecheck
bun run build
bun run gate:test
```

Run `bun run test` as well after lockfile updates. A loaded host can push the
randomised `workers/meowsenger/src/lifecycle.test.ts` seeds past Vitest's 5 s
timeout; rerun the file alone before treating it as a regression.

## Supply-chain release-age policy

`bunfig.toml` sets `[install] minimumReleaseAge = 259200` (72 hours). Bun
refuses newly published versions during resolution; for example, resolving
Vite on 2026-12-16 picked `8.4.2` (published 2026-12-08) instead of `8.4.4`
(published 2026-12-15). `bun install --frozen-lockfile` succeeds, so the
current lockfile needs no exceptions.

Temporary exception, only after reviewing the release and with owner sign-off:
pass `--minimum-release-age-excludes=<package>` for that install, or add the
same list under `[install] minimumReleaseAgeExcludes` in `bunfig.toml`. Remove
the exception once the package ages past 72 hours. Do not add blanket
exceptions.

## Dependency hygiene (Knip)

Fixed in this audit:

- `apps/meowsenger-web`: added `jsdom` as a direct devDependency. One test
  (`src/lib/store/chatList.test.ts`) uses `@vitest-environment jsdom`; it had
  been resolving through workspace hoisting.
- Root `package.json`: added `bun-types` as a direct devDependency because
  `tsconfig.base.json` lists it in `compilerOptions.types`.

Knip still reports these, intentionally not changed here:

| Finding | Classification |
|---|---|
| `@gltf-transform/core`, `@gltf-transform/extensions`, `meshoptimizer`, `playwright` in `packages/ui` | Already direct devDependencies; used by `packages/ui/scripts/extract-cat.ts` and `cat-poster.ts`, which Knip lists as unused files because they are manual build scripts. No missing gltf-transform packages. |
| `@fontsource/jetbrains-mono`, `@fontsource/vt323` in `packages/ui` | Used via CSS `@import` and `?url`, which Knip does not follow. Keep. |
| `@tabler/icons` in `packages/ui` | Unused across the repo. Safe cleanup follow-up; left out of this security diff to avoid unrelated lockfile churn. |
| `@meowerse/auth-shared`, `@meowerse/auth-worker`, `@meowerse/meowsenger-worker` in `workers/lifecycle-int` | Source is imported through relative `../../auth/src` and `../../meowsenger/src` paths; keep the workspace edges for Turbo/gate invalidation. |
| `shellcheck` binary in `scripts/gate.ts` | Optional host tool, not an npm package. |
| `scripts/serve-dist.ts`, `scripts/ci-lint.ts` unresolved imports | Spawned by path, not imported modules. |
| Unused exports / `apps/meowsenger-web/public/sw.js` / `perf/*` scripts | Public or runtime-referenced surface; not removed. |

## OSV-Scanner findings

Before the audit: 9 vulnerable package versions across 775 lockfile packages.
A controlled `bun update` applied compatible patch/minor fixes within existing
ranges (all older than 72 hours, so the release-age policy was respected):

- `fast-uri` 3.1.8 -> 3.1.9
- `semver` 6.3.1 -> 6.3.2 and 7.8.5 -> 7.8.6
- `source-map-js` 1.2.1 -> 1.3.0 (including deduped nested copies)
- `undici` 8.10.2 -> 8.14.1 (and top-level 8.12.4 -> 8.14.1)
- `vite` 8.3.0 nested/8.3.8 root -> 8.4.2 (deduped, with matching `rolldown`/`postcss`)

Remaining OSV findings after the update (all deferred; no blind major bumps):

| Package | Advisories | Why not fixed here | Reachability |
|---|---|---|---|
| `css-what` 7.0.0 | 3 moderate (GHSA-2xp8-p559-r942, GHSA-4x64-245j-54h4, GHSA-9j36-46c5-8qff) | Only fixed in 8.1.0 (major); `svgo` -> `css-select@6` requires `^7.0.0`. | Build-time only (`astro` -> `svgo`); no untrusted selector input. Revisit with a `svgo`/`css-select` upgrade. |
| `sharp` 0.35.2 | 2 high (GHSA-rgj7-g3m4-5g8c, GHSA-wq5f-xc86-pv6w) | Exact pin inside `wrangler@4.116.0` -> `miniflare@4.20260730.0`; top-level `sharp` is already 0.35.5. | Dev/CLI only (Wrangler/Miniflare image processing); not shipped in Workers. Fix by upgrading the exact `wrangler` pin in a separate dependency PR. |
| `undici` 7.28.0 | 23 advisories (high through low) | Exact pin inside the same `miniflare@4.20260730.0`; fixed 7.30.1 is already used by `@cloudflare/workers-utils`. | Dev/CLI only (Miniflare); production Workers use the platform `fetch`/undici runtime. Fix with the same Wrangler upgrade. |
| `ws` 8.21.3 / nested 8.21.0 | 1 high (GHSA-37g9-w4hg-h9qr) | `miniflare` pins exact `ws@8.21.0` and `happy-dom` needs `^8.21.0`; fixed 8.23.0 needs an override or Wrangler upgrade. | Dev/test only in the bundled Worker: `@libsql/client/web` selects the `workerd`/web condition of `@libsql/isomorphic-ws`, which uses the global `WebSocket`; `ws` is used by Node tests/scripts, Miniflare and happy-dom. |

Database driver note: workers import `@libsql/client/web` via `@libsql/client`
`^0.17.4` (latest is 0.18.0, a breaking 0.x minor). `@tursodatabase/serverless`
1.4.1 is the newer fetch-only Turso serverless driver, but migrating auth/api
DB access is a separate change and was not attempted here.

## GitHub Actions hardening

- All `uses:` entries in `ci.yml` and `deploy.yml` are pinned to full 40-char
  commit SHAs with version comments; `scripts/ci-lint.ts` enforces this offline.
- `ci.yml`: top-level `permissions: contents: read`; pull-request only; no
  secrets referenced. Checkout now sets `persist-credentials: false`.
  `extractions/setup-just` now pins `just-version: "1.59.0"`.
- `deploy.yml`: manual `workflow_dispatch` only; removed unused top-level
  `packages: write` (now `contents: read` only); checkout sets
  `persist-credentials: false`; `github.event.before` / `github.sha` moved to
  step env vars and `github.run_id` replaced with `$GITHUB_RUN_ID` to avoid
  expression injection in `run:` scripts. Deployment commands and branch logic
  are unchanged.
- Cache safety: only `~/.bun/install/cache` is cached (never `node_modules`),
  keyed by `hashFiles('bun.lock')`; `bun install --frozen-lockfile` still runs
  and lockfile integrity hashes are verified.
- `actionlint` and `scripts/ci-lint.ts` are clean. `zizmor` default persona is
  clean. Auditor mode retains 15 `secrets-outside-env` warnings because deploy
  steps read repository/org secrets directly; adding a protected `environment:`
  is optional follow-up hardening and was left out to preserve deployment
  semantics.

## gitleaks

18 findings, all `generic-api-key` in worker test fixtures (`accounts`,
`audit`, `index.account`, `link-fresh-auth`, `password-revocation` tests):
synthetic password strings used to exercise password-policy and reauth paths.
No production credential or real secret was found; no files changed.
