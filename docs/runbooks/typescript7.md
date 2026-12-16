# TypeScript 7 pilot (workers and ordinary packages)

Audit date: 2026-12-16.

## Decision

The repository runs TypeScript 7 for workers and ordinary TypeScript packages
while Astro apps stay on TypeScript 6. This works without additional pins for
workers/packages; the Astro apps' existing direct TS 6 pins remain required so
Bun workspace resolution keeps a nested copy of each declared major:

- Root `package.json` declares `typescript: "^7.0.2"`. Workers
  (`workers/*`) and packages (`packages/*`) resolve `tsc` from the hoisted
  root copy (`7.0.2`).
- Each Astro app (`apps/web`, `apps/auth-web`, `apps/meowsenger-web`) keeps
  `typescript: "^6.0.3"` as a direct devDependency. Bun installs `6.0.3`
  under `node_modules/.bun/typescript@6.0.3` and symlinks it into each app's
  `node_modules/typescript`, so `astro check` and `apps/web`'s programmatic
  `import ts from "typescript"` stay on the TS 6 API.

Do not remove the TS 6 devDependency from the Astro apps or raise it to
TypeScript 7 until `@astrojs/check` supports the TypeScript 7 programmatic
API. TypeScript 7 ships the native `tsc` binary without the JS compiler API
that Astro check and `apps/web/src/lib/ui-api.ts` use.

## Version selection

Checked against npm on 2026-12-16 with `bunfig.toml`
`minimumReleaseAge = 259200` (72 hours):

| Version | Published (UTC) | Status |
|---|---|---|
| `7.0.2` | 2026-07-08T15:55:18.431Z | Stable; selected by `^7.0.2` |
| `7.1.1-rc` | 2026-12-04T18:25:58.635Z | Prerelease; not selected, not eligible for the stable range |

## Verification

Run after dependency or config changes:

```bash
bun install --frozen-lockfile
bun run typecheck
bun run typecheck:selftest
bun run test
bun run build
bun run lint
bun run gate
```

Checked on 2026-12-16 with the split above:

- `bun run typecheck` and `bun run typecheck:selftest` pass with root TS 7.
- `bun run lint` passes; all three Astro `astro check` runs resolve TS 6.
- `bun run test`, `bun run build`, and the full `bun run gate` pass.

## Benchmarks

Measured on the same host, sequential runs (`n = 5`), with
`bunx turbo run typecheck --force` for cold and a cached run for warm.
Host load average was about 14 during the TS 6 run; the TS 7 run's load average
was not recorded, so cold TS 6 wall times were noisy and multipliers are
directional. Medians are shown with ranges in milliseconds. Per-package rows ran
the package's own typecheck/build/lint script in that workspace directory (or
the equivalent turbo filtered task).

| Command | TS 6.0.3 median (range) | TS 7.0.2 median (range) | Speedup |
|---|---|---|---|
| `turbo run typecheck --force` (cold) | 8277 (6258-24307) | 863 (823-911) | 9.6x |
| `turbo run typecheck` (warm cache) | 67 (65-84) | 61 (59-62) | 1.1x |
| `workers/api` typecheck | 1371 (1321-1461) | 189 (164-265) | 7.3x |
| `workers/auth` typecheck | 3174 (3027-3633) | 327 (301-370) | 9.7x |
| `workers/auth-bot` typecheck | 1073 (1052-1226) | 148 (146-157) | 7.3x |
| `workers/edge` typecheck | 403 (366-417) | 76 (74-76) | 5.3x |
| `workers/lifecycle-int` typecheck | 2115 (1620-3546) | 147 (142-157) | 14.4x |
| `workers/meowsenger` typecheck | 3363 (2857-5977) | 295 (288-300) | 11.4x |
| `packages/auth-sdk` build | 720 (609-825) | 92 (90-100) | 7.8x |
| `packages/auth-shared` build | 640 (611-688) | 99 (96-132) | 6.5x |
| `packages/ts-shared` build | 587 (521-617) | 109 (96-148) | 5.4x |
| `packages/auth-sdk` lint | 657 (628-708) | 161 (125-281) | 4.1x |
| `packages/auth-shared` lint | 618 (555-1136) | 104 (100-179) | 5.9x |
| `packages/ts-shared` lint | 1076 (659-1404) | 99 (96-105) | 10.9x |
| `packages/ui` lint | 1948 (1684-2094) | 265 (227-319) | 7.4x |

CI impact: the `test` job's typecheck step benefits from the cold turbo
reduction. The `web` job still runs Astro checks on TS 6, but the frozen
workspace install includes both compilers. `bun install --frozen-lockfile`
succeeds with both versions present: TS 6.0.3 is about 24 MB; TS 7.0.2 needs its
mandatory platform binary, so installed Linux x64 footprint is about 30.6 MB
(3.6 MB `typescript` + ~27 MB `@typescript/typescript-linux-x64`); both together
are about 54.6 MB. Both remain installed to keep Astro checks working.
