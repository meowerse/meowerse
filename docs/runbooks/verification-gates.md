# Verification gates

What each required check proves, and the audit of anything that can pass without running.

## Required in hosted CI (`.github/workflows/ci.yml`, `test` job)

| Step | Command | Proves |
|---|---|---|
| Lint | `just lint` | `astro check` for every app, `tsc --noEmit` for every package, `wrangler deploy --dry-run` for every worker |
| Typecheck | `just typecheck` | each worker's production code (`tsconfig.json`, no tests) and test code (`tsconfig.test.json`, `@types/node`) type-check with 0 errors; the self-test proves the gate fails on a type error |
| Test | `just test` | vitest/bun suites with 90% coverage thresholds |

`wrangler --dry-run` only bundles (esbuild strips types), so it is NOT a typecheck; that is why `typecheck` is a separate step.
Worker configs: `tsconfig.json` is prod-only (excludes `*.test.ts` and `test/`); `tsconfig.test.json` adds `node` types for the `node:fs`/`node:sqlite` realsql tests. Both extend `tsconfig.base.json` (strict, `noUncheckedIndexedAccess`). Do not add `@ts-ignore`/`@ts-expect-error`/`any` to get green; narrow, or use the `at()` test helper (`test/at.ts`) for indexed access.

Self-test: `scripts/typecheck-selftest.test.ts` writes deliberately bad fixtures next to each worker's real tsconfig and asserts non-zero exit, and that clean fixtures exit zero.

## Skip / vacuous-gate audit

| Where | Pattern | Class | Action |
|---|---|---|---|
| `workers/meowsenger/package.json` `test`, `test:do` | `--passWithNoTests` on the workers (workerd) pool | vacuous: a broken include glob would pass with zero Durable Object tests | removed; vitest now errors on "no test files" |
| `apps/web/tests/e2e/shell.spec.ts` (B16 build scan) | loop over `dist` html/js with no minimum count | vacuous when `dist` is empty | added `files.length > 0` assertion |
| `apps/web/tests/e2e/*.spec.ts` `test.skip(info.project.name !== ...)` | per-viewport/browser dedupe (the scan runs once, Chromium-only feature) | legit: the same assertion runs in one project | none |
| `apps/web/tests/e2e/screenshots.spec.ts` | `test.skip(!!process.env.CI)` | legit, documented: CI runner fonts differ; compared on the release machine | none; screenshots are NOT a CI gate |
| `packages/ui/scripts/tokens-drift.ts` | exits 0 with a notice when the private alxnko.dev checkout is absent and `CI` is set | legit, documented; hard failure locally. Not run by ci.yml | none (release checklist item) |
| `workers/auth/test/delete-acceptance.e2e.test.ts` | `REMOTE` opt-in against a real Turso | legit: local in-memory path always runs; remote is a manual acceptance run | none |
| `if (!res.ok) return;` in worker tests (auth `userinfo`/`accounts`, meowsenger `members`/`invites`/`chats`) | type narrowing right after `expect(res.ok).toBe(true)` | legit: the expect fails first | none |
| `workers/meowsenger/vitest.config.ts` coverage excludes `conversation.ts`, `inbox.ts` | covered only by the workers pool, which has no coverage threshold | weak (not vacuous): DO logic has no numeric gate | documented; follow-up if a coverage provider for workerd is adopted |
| `apps/meowsenger-web/vitest.config.ts` | branch threshold 87 (others 90) | legit, justified in the config | none |
| `workers/*/vitest.config.ts` `exclude: ["src/types.ts"]`, `packages/ui` `renderer.ts` | type-only file / WebGL not in jsdom (verified by `cat-poster.ts` in Chromium) | legit | none |
| `infra/turso/bootstrap.sh` `\|\| true` | idempotent "already exists" creates | legit: not a gate | none |
| `.github/workflows/*.yml` | `continue-on-error`, `\|\| true` | none present | none |
| `.skip`/`.only`/`.todo`/`skipIf`/`runIf` in vitest/bun tests | none present | n/a | none |

## Local full gate (`bun run gate`)

GitHub Actions minutes are exhausted for private repos, so `bun scripts/gate.ts` runs the exact `ci.yml` commands (jobs `test` + `web`) locally, fail-fast, after a sub-second preflight (conflict markers, `scripts/ci-lint.ts`, shellcheck on `scripts/*.sh`). `scripts/gate.test.ts` fails if `ci.yml` gains a command the gate lacks.

- `--cold` sets `TURBO_FORCE=true` and disables all ledger reuse (both full-tree dedupe and per-stage reuse); `--only a,b` runs named stages (never recorded as a full run; `--only` runs neither use nor supply stage reuse, because they may pass against a stale gitignored `dist`); `--force` reruns a tree without ledger reuse (still using Turbo cache unless `--cold` is also passed); `--list` prints the stages.
- Each run appends one JSON line to `<git-common-dir>/meowerse-gate-ledger.jsonl` (shared by all worktrees): sha, tree hash, gate version, bun, node, Playwright/Chromium fingerprint, dirty flag, load, per-stage seconds/exit code/content hash/`reusedFrom`, `attempt` (n-th run of this tree), result. The last line printed says "first-attempt PASS" or "PASS on attempt n" and names any stages reused by content hash.
- Exit codes: `0` pass (or `DUPLICATE`), `1` a stage or the preflight failed, `2` usage error, `3` INVALID. INVALID means the tree was dirty at start or changed during the run: even green stages prove nothing about a commit, so the ledger records `result: "invalid"`, which is never reusable. A failing stage on a dirty tree is still `1`.
- A clean tree whose tree hash, gate version (`GATE_VERSION` in `gate-lib.ts`, bump on semantic changes), bun version, node version, and Playwright/Chromium fingerprint already have a green full entry is refused (exit 0, `DUPLICATE`), and the message prints the reused ledger entry's sha and time. A toolchain change therefore invalidates reuse. A dirty tree is never deduped.
- Content-addressed stage reuse (v4; v3 ledger entries are never reused): on clean runs without `--cold`/`--force`/`--only`, unaffected reusable stages (`typecheck-selftest`, `budget`, `e2e-web`, `e2e-auth-web`) compute a SHA-256 hash over their complete input closure (package + transitive `workspace:*` deps + root configs `tsconfig.base.json`/`bunfig.toml`/`package.json`/`bun.lock`/`turbo.json` + optional `.env` files + `PUBLIC_*`/`CI`/`NODE_ENV` env vars + exact toolchain, including Playwright/Chromium binary size/mtime/revision for browser stages). A stage is reused ONLY if an earlier clean (`!dirty`), passing (`result === "pass"`) ledger entry actually executed (`!reusedFrom`) that stage in a FULL run (`full: true`) with the exact same hash and toolchain; every reused stage prints its hash and source SHA. Both e2e suites are hermetic (local `dist`/`dist-e2e` on `127.0.0.1`, all external probes/Turnstile/API routes stubbed via `page.route()`).
- DAG scheduling & CPU admission control: `scripts/gate.ts` runs independent stages concurrently within a CPU-slot budget (`os.availableParallelism()`) while serializing stages that share write directories (`.astro/`, `dist/`, `^build`), bounding Turbo `--concurrency`, `VITEST_MAX_WORKERS`, and `E2E_WORKERS` to prevent CPU thrashing and timeouts, and aborting in-flight siblings immediately on failure.
- Stage processes: each stage runs in its own process group. Fail-fast abort and a gate SIGINT/SIGTERM/SIGHUP stop scheduling, SIGTERM the stage groups (SIGKILL after 3 s) and wait (at most 10 s after SIGKILL, logging a stuck group), so stage grandchildren (turbo tasks, vitest workers, and normally playwright/chromium/serve-dist) do not outlive the gate; this is best effort, a process that changes its own process group or session escapes it. An interrupted run exits non-zero (130/129/143) and appends NO ledger entry, because killed stages can exit 0. A gate killed with SIGKILL cannot clean up, so while stages run it keeps `<git-common-dir>/meowerse-gate-<pid>.pids` (stage group ids with `/proc` start times, removed when no stage runs); the next gate start reaps groups still alive from a pidfile whose gate pid is dead (start time checked against pid reuse) before building, so an orphan cannot write into `dist`. `test` depends on `build-meowsenger-web` because the workerd tests load that `dist` through wrangler assets. `build-web`/`build-meowsenger-web` delete their `dist/` right before the turbo command, because a turbo cache hit restores outputs without removing files another tree's build left (a deleted page's stale `index.html` could otherwise satisfy `links.spec`). An unresolved Playwright fingerprint never matches any other entry.
- The HEAD, status, tree hash and a hash over the content of all tracked and untracked-not-ignored files are re-read after the stages; any difference makes the run INVALID (exit 3).
- Each e2e stage gets a free `E2E_PORT` and `E2E_NO_REUSE=1` (disables `reuseExistingServer` in `apps/web`, without `CI=1`, which would also set `retries: 1` and hide a flaky first attempt; auth-web never reuses): `apps/web` uses `reuseExistingServer` outside CI, so a fixed port would test another worktree's `dist/`.
- Turbo cache (`turbo.json`): `globalDependencies` lists `tsconfig.base.json`, `bunfig.toml`, `package.json`, `bun.lock`; `globalEnv` includes `MEOWERSE_TOOLCHAIN`, `PUBLIC_*`, `CI`, `NODE_ENV`; `globalPassThroughEnv` passes `VITEST_MAX_WORKERS` without altering hashes. `lint` and `typecheck` depend on `^build`; `auth-worker#lint` and `meowsenger-worker#lint` depend on their Astro web builds so wrangler dry-run never triggers redundant uncached Astro rebuilds under Turbo; cross-package test inputs (`legal.test.ts`, `deploy-config.test.ts`, `preflight.test.ts`, `auth-sdk` imports) are explicitly declared; `e2e` has `cache: false` (never cached in Turbo). `wrangler --dry-run` outdirs are under gitignored `workers/*/tmp`.
- Vitest & Playwright parallelism: all 8 Vitest packages use `pool: "threads"` (keeping `isolate: true` and all 90%/87% coverage thresholds intact); `scripts/typecheck-selftest.test.ts` runs its 18 real `tsc` checks with bounded async concurrency; Playwright suites enable `fullyParallel: true`, shard the 49-page `a11y`/`csp`/`links` scans and 6-page `auth-web` prefetch scan across workers, load every page fresh per colour scheme in `a11y.spec.ts` (no mid-transition axe; asserting the computed body background differs between schemes; the primary `.mw-btn` is brand green in both schemes, so it is not asserted), and cache static/gzipped buffers in `serve-dist.ts`.

### Measured (12 cores, loaded host with concurrent agent activity)

| Scenario | Before (v2) | After (v3) | Notes |
|---|---|---|---|
| Cold full (`--cold --force`) | 181–197 s (or timeout under load 49.8) | ~125–142 s | Zero cache/reuse; DAG overlaps `test` + `e2e-web`; bounded workers prevent contention timeouts |
| Warm unchanged (`bun scripts/gate.ts`) | ~0.2 s (`DUPLICATE`) | ~0.2 s (`DUPLICATE`) | Clean full-tree ledger dedupe (invalidated by tree or toolchain change) |
| Warm 1-package change (e.g. `workers/api`) | ~115–130 s (re-ran selftest, builds, both e2e) | ~3.0 s | Only affected package runs in Turbo; 4 unaffected stages reused by exact SHA-256 content hash |
| Planted defect (type error in `workers/api`) | ~13 s | ~1.7 s (exit 1) | Fail-fast red without `--cold`/`--force`; never reuses stale green |
