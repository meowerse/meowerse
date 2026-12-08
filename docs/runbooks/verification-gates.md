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

- `--cold` sets `TURBO_FORCE=true` (ignore the turbo cache); `--only a,b` runs named stages (never recorded as a full run, never deduped); `--force` reruns a tree that is already green; `--list` prints the stages.
- Each run appends one JSON line to `<git-common-dir>/meowerse-gate-ledger.jsonl` (shared by all worktrees): sha, tree hash, bun version, dirty flag, load, per-stage seconds and exit code, `attempt` (n-th run of this tree), result. The last line printed says "first-attempt PASS" or "PASS on attempt n".
- Exit codes: `0` pass (or `DUPLICATE`), `1` a stage or the preflight failed, `2` usage error, `3` INVALID. INVALID means the tree was dirty at start or changed during the run: even green stages prove nothing about a commit, so the ledger records `result: "invalid"`, which is never reusable. A failing stage on a dirty tree is still `1`.
- A clean tree whose tree hash, gate version (`GATE_VERSION` in `gate-lib.ts`, bump on semantic changes), bun version and node version already have a green full entry is refused (exit 0, `DUPLICATE`), and the message prints the reused ledger entry's sha and time. A toolchain change therefore invalidates reuse. A dirty tree is never deduped.
- The HEAD, status, tree hash and a hash over the content of all tracked and untracked-not-ignored files are re-read after the stages; any difference makes the run INVALID (exit 3). They see tracked and untracked-not-ignored files only: gitignored files (`.env`, a stale `dist/`) are invisible, so a clean-tree dedupe does not prove those were equal.
- Each e2e stage gets a free `E2E_PORT` and `E2E_NO_REUSE=1` (disables `reuseExistingServer` in `apps/web`, without `CI=1`, which would also set `retries: 1` and hide a flaky first attempt; auth-web never reuses): `apps/web` uses `reuseExistingServer` outside CI, so a fixed port would test another worktree's `dist/`.
- Turbo cache: `globalDependencies` lists `tsconfig.base.json` and `bunfig.toml` (a change to either used to leave every cached lint/typecheck/test hash unchanged). `wrangler --dry-run` outdirs are now under gitignored `workers/*/tmp` instead of shared `/tmp`.

### Measured (12 cores, load 3 to 17 from a concurrent agent and own parallel runs, single sample, so +-30%)

| Stage | Cold s | Warm (turbo hit) s | Cacheable | Redundant |
|---|---|---|---|---|
| install (`--frozen-lockfile`, bun cache warm) | 1.7 | 0.0 | no (is the lockfile check) | no |
| lint (12 tasks, wrangler dry-run, astro check) | 6.7 to 7.8 | 0.07 | yes | `auth`/`meowsenger` lint rebuilds auth-web/meowsenger-web that `build` rebuilds later |
| typecheck | 2.2 to 2.9 | 0.04 | yes | no |
| typecheck self-test | 6.2 | n/a (bun test) | no | no |
| test (14 tasks, coverage) | 34 to 37 | 0.05 | yes | no; slowest: meowsenger-worker 31, meowsenger-web 22, ui 15, web 15, auth-worker 14 |
| build (turbo) | 2.2 | 0.05 | yes | web/meowsenger-web built again by the web-job `--filter` builds (0.8 to 1.7) |
| build-web, build-meowsenger-web, budget | 1.6, 0.8, 0.2 | n/a | not via turbo | no |
| e2e web (Playwright, 123 tests) | 68 | n/a | no (browser) | no |
| e2e auth-web (14 tests) | 12 | n/a | no | no |
| full gate | 130 | about 90 (test/lint/typecheck cached, e2e not) | | |

Dropped, because the data does not justify them: affected-package filtering (turbo already skips unchanged cached tasks; e2e at 80 s of 130 s is not package-filterable and a wrong filter weakens the gate), dynamic Playwright worker count (no measured gain under variable load), a second preflight lint pass (install already enforces the lockfile).
