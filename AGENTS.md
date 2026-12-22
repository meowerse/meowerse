# meowerse

Bun/Turbo monorepo: Astro/React frontends (`apps/*`), Cloudflare Workers (`workers/*`), shared packages (`packages/*`), Terraform and Turso infra (`infra/*`). Free-tier first.

## Commands

Needs bun 1.5.0 and node 26 (`package.json` engines, `.nvmrc`). `just` wraps these; `just --list` shows every recipe.

- `bun install --frozen-lockfile`
- `just lint`: `astro check`, `tsc --noEmit`, `wrangler deploy --dry-run` per workspace.
- `just typecheck`: type-checks each worker (prod and test configs) and runs the self-test. `wrangler --dry-run` is not a typecheck.
- `bun run test:root`: root gate, observability and deploy-reliability tests.
- `just test`: vitest/bun suites with a 90% coverage threshold (`bunfig.toml`).
- `just build`: `turbo run build`.
- `bun scripts/ci-lint.ts`: workflow guard (YAML parse, SHA-pinned actions, timeouts, concurrency).
- `just tokens` regenerates `packages/ui` tokens; do not edit `tokens.gen.css`.

## Gate

CI (`.github/workflows/ci.yml`) runs on pull requests only: job `test` (workflow guard, lint, typecheck, root tests, tests) and job `web` (builds, byte budgets, Playwright e2e). `bun run gate` runs the same commands locally, with a ledger that reuses unchanged green stages; `scripts/gate.test.ts` fails if `ci.yml` gains a command the gate lacks. Run the gate before you push. Details: `docs/runbooks/verification-gates.md`.

## Branch, merge, deploy

- Default branch is `master`. Open a PR; branch protection is not configured, so no check is enforced by GitHub.
- A merge to `master` deploys nothing and starts no CI. Deploys are manual: `just deploy <service>` locally, or the `deploy` workflow (`workflow_dispatch`, explicit `base_sha`).
- `infra/services.json` is the only place for service paths, deploy order and required env. Deploy scripts refuse a stale `EXPECTED_SHA` or a dirty source tree. Check state with `just deploy-status`.
- `just deploy-all` runs `terraform apply -var deploy_apps=true` and redeploys every service. Prefer a single `just deploy <service>`.
- Deploy auth before auth-bot. Order and rollback: `docs/runbooks/deployment-reliability.md`.

## Constraints and traps

- Secrets live only in the gitignored `.env` and `wrangler secret put`. Never commit them. See `infra/README.md`.
- Do not add `@ts-ignore`, `@ts-expect-error` or `any` to get a typecheck green; narrow the type.
- Scanners (osv, gitleaks, knip, zizmor) are not in CI. Run them locally before dependency or workflow changes: `docs/runbooks/dependency-security.md`.
- `bunfig.toml` refuses packages published less than 72 hours ago. Do not bypass it.
- `apps/auth-web` and `apps/meowsenger-web` are bundled into `workers/auth` and `workers/meowsenger` at deploy.

## Read when

- Auth, accounts, lifecycle or telemetry changes: the matching file in `docs/runbooks/` and `docs/security/`.
- Deploy or infra work: `infra/README.md` and `infra/cloudflare/README.md`.
- Layout, workspaces and the full command list: `README.md`.
