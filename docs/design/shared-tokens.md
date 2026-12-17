# Shared design tokens: audit and v1 proposal

Status: proposal for review, 2026-12-17. This is an audit branch change: no production or UI files are changed. The companion machine-readable proposal is [`shared-tokens.proposal.json`](shared-tokens.proposal.json).

Repository references use `alxnko.dev/` and `meowquiz/` for the two read-only sibling checkouts; unprefixed paths belong to this Meowerse worktree.

## Summary

Adopt a lightweight token contract, not a shared component framework:

- A small v1 JSON Schema defines only common semantic roles: surfaces, text, lines, accent/action, status, focus/scrim, typography scale/weights, spacing, and radius. Local identity and platform tokens stay outside it.
- Each repo keeps its existing `design/tokens.json` as the local source of truth and its existing build-time generator. Generators add canonical `--meow-*` CSS custom properties as aliases in every theme/scoping block. Existing custom properties remain authoritative during migration, so the first step changes no rendered values and adds no runtime dependency.
- Meowerse and alxnko.dev continue to share the Graphite values. MeowQuiz keeps its Quiet identity values. Canonical names make roles comparable; they do not force the two identities to have equal colours, radii, or type.
- Shared verification consists of the schema/local mapping check, existing exact-CSS drift checks, Graphite cross-repo value parity, and a common set of contrast assertions. Intentional Quiet differences are allowed. Current contrast gaps are recorded below, not hidden by the schema.

## 1. Token-system inventory

### 1.1 alxnko.dev (Graphite)

Source and shape:

- `alxnko.dev/design/tokens.json` is a single JSON object. `primitive` (`:2-39`) holds graphite/day ramps, green/amber/red/purple primitives, and scene materials; `semantic` (`:40-87`) holds `dark` and `light` roles; `ansi` (`:88-101`) holds a dark-only terminal palette; the scale groups are `space: [0,4,8,12,16,24,32,48,64]` (`:102`), `radius: {s:2,m:4,l:8}` (`:103`), `type.scale: [12,13,14,16,20,28,40]` (`:104`), `motion` (`:105`), and `z` (`:106`).
- Values are unitless pixels for space/radius/type scale, milliseconds and a cubic-bezier for motion, and CSS colour strings for colours. There are no font-family or font-weight tokens in JSON. Fonts are hard-coded in the generator; body/UI font faces and the `alxnko_` VT323 subset live in `alxnko.dev/src/styles/base.css`, with body typography at `:56-66`.

Generator and runtime:

- `alxnko.dev/scripts/gen-tokens.ts` converts the JSON to `alxnko.dev/src/styles/tokens.css`. It emits `--c-*` semantic colours, `--ansi-*`, `--sp-1..8` (dropping the leading `space[0]` at `:45`), `--r-s/m/l`, `--fs-1..7` as rem (`:47`), `--z-*`, `--ease`, `--d-fast/base/slow`, and hard-coded `--font-mono`/`--font-mark` (`:49-52`). `primitive` is not emitted to CSS; `alxnko.dev/src/lib/tokens.ts` imports the JSON directly for semantic helpers and the ANSI terminal palette.
- Dark is the default `:root`; light is `:root[data-theme="light"]` plus a `prefers-color-scheme: light` fallback (`scripts/gen-tokens.ts:55-67`, rendered at `src/styles/tokens.css:69-118`). Unlike Meowerse, the accent/focus/fill properties in CSS are runtime-overridable through `var(--rgb-*, fallback)` (`scripts/gen-tokens.ts:24-55`). The page sets `--rgb-*` from `alxnko.dev/src/ui/accent.ts:28-37` and the head script in `alxnko.dev/src/layouts/Base.astro:31-49`. This dynamic accent path must survive canonical aliasing.
- `--check` compares committed CSS byte-for-byte to generator output (`scripts/gen-tokens.ts:71-87`), is wired into `package.json:13-14` and CI at `.github/workflows/ci.yml:23`.

Tests and guards:

- `alxnko.dev/tests/unit/tokens.test.ts` checks dark/light theme emission, AA contrast for `fg`, `fgMuted`, `fgSubtle`, `accent`, `warn`, and `danger` on `bg` and `surface`; `onAccent`/`accentFill`; strong-line visibility; ANSI contrast on terminal bg; committed CSS equality (`:38-41`); and the contrast formula.
- Identity/local material: graphite/day primitives, ANSI terminal palette, scene materials, JetBrains Mono/VT323 mark subset, dynamic RGB custom accent, font families, motion, z-index, and the scene pipeline. None of these need to become shared colour values.

### 1.2 Meowerse `@meowerse/ui` (Graphite shared by Meowsenger, Auth, web)

Source and shape:

- `packages/ui/design/tokens.json` is a copy of the Graphite source plus two Meowerse-only groups: `type.leading` (`tight: 1.2`, `normal: 1.5`) and `control` (`height: 44`, `disabledOpacity: 0.5`) at `:74-75`. Primitive/semantic/ANSI/space/radius/type scale/motion/z mirror alxnko.dev; `semantic` is at `:54-70`.
- `packages/ui/scripts/tokens-drift.ts` compares the JSON trees and excludes exactly `control` and `type.leading` (and descendants) from required parity (`:19-24`), with a look-alike key test in `tokens-drift.test.ts:15-21`. Running `bun run --filter @meowerse/ui tokens:drift` in this worktree reports `tokens in sync with alxnko.dev`. The GitHub CI workflow does not invoke `tokens:drift` or `just tokens-drift`; `just lint` runs `tokens:check` + `tsc` only, so cross-repo parity is local/release-only today. The script contains an unused `process.env.CI` warning branch for a missing private sibling checkout (`tokens-drift.ts:55-59`); locally, a missing checkout is a hard failure (`:60-63`). `just tokens-drift` is the release-checklist entry (`justfile:40-42`).
- `packages/ui/scripts/gen-tokens.ts` emits `packages/ui/src/styles/tokens.gen.css`. It shares the Graphite naming/units but adds `--leading-tight/normal`, `--control-height`, `--disabled-opacity`, scoped `.mw-theme--dark`/`.mw-theme--light` preview classes (`:44-51`), `--cat-color`/`--cat-edge` from `primitive.scene` (`:28`), and a longer mono fallback stack plus `"VT323 Mark"` (`:26-27`). It does not have alxnko.dev's `--rgb-*` dynamic colour wrapper; accent/focus are static token values (`tokens.gen.css:13-22,85-94`).
- `packages/ui/src/styles/tokens.css` is the import entry (`fonts → generated → aliases → global → base → layout → components`). Apps import it from `apps/auth-web/src/layouts/Layout.astro`, `apps/meowsenger-web/src/layouts/Layout.astro`, and `apps/web/src/styles/site.css:4` / `apps/web/src/pages/ui/index.astro:13`. `@meowerse/ui` exports both `tokens.css` and `tokens.json` at `packages/ui/package.json:8-20`.
- Font identity is in `packages/ui/src/styles/fonts.css` (JetBrains Mono 400/700 + metric-matched fallback + VT323 Mark), not token JSON. Legacy names are mapped in `packages/ui/src/styles/aliases.css`, which acts as a compatibility layer while apps migrate.

Tests and guards:

- `packages/ui/src/lib/contrast.ts` is the shared contrast calculator and pair list. `packages/ui/scripts/gen-tokens.test.ts` checks the expanded pairs in both themes plus theme/scoped output, control values, font fallback second position, and cat-colour emission. `tokens:check` runs in lint (`packages/ui/package.json:21-27`), and `tokens-drift.test.ts:1-49` tests drift helpers, not a CI cross-checkout.
- `apps/auth-web/src/lib/legal.test.ts` parses the committed `tokens.gen.css` text with regexes for `--c-fg-muted` and `--c-surface` hex values. Any generator/format change must preserve those lines and values.
- Identity/local: fonts and wordmark, cat material colours, scoped preview themes, legacy aliases, motion/z/control/leading, aliases used by existing app CSS and tests. The package's shared Graphite values are already the de facto source of truth for the alxnko.dev copy.

### 1.3 MeowQuiz (Quiet)

Source and shape:

- `meowquiz/design/tokens.json` has a different top-level layout: `scrimFloor: 0.5` and `legacy: {accent, background}` (`:2-3`); `radius: {sm:8,md:10,lg:12,xl:16}` (`:4`); `space: {xs:4,sm:8,md:12,lg:16,xl:24,xxl:32,xxxl:48,huge:64}` (`:5-14`); `motion` durations/easings (`:15-22`); `teamInk` + 12 `teams` (`:23-37`); and one `presets.quiet` with `dark`/`light` role objects (`:38-87`). There is no `primitive`, `ansi`, `type.scale`, leading, weight, or font-family group. A preset role object contains 21 roles including `brand`, `control`, `faint`, `sunken`, `elevation`, and scrim as 8-digit hex.
- Quiet's values are intentionally a different identity: dark bg `#0b0c0f` vs Graphite `#0a0a0b`, light bg `#f7f3ec` vs `#e9e8e4`, accent fill `#3ddc97` both modes vs Graphite `#00ff82`, and light/dark accent semantics are arranged differently. In Graphite, source `accent` is the accent text/focus colour and `accentFill` is the solid fill; in Quiet, `accent` is the solid fill, `accentText` is the text colour, and `accentInk` is the ink on the fill. A shared contract must name those roles explicitly and must not copy Quiet's `accent` into Graphite's `accent` role.
- `meowquiz/scripts/gen-tokens.mjs` emits `meowquiz/src/styles/tokens.gen.css`: unprefixed colour vars for dark at `:root` and light at `[data-theme="light"]` (`:22-23`), then root `--radius-*`, `--space-*`, `--motion-*`, `--team-1..12`, `--team-ink`, `--scrim-floor`, and hard-coded `--font-body: "Golos Text", system-ui, sans-serif` / `--font-mono: ui-monospace, monospace` (`:24-36`). `GolosText-Variable.woff2` is declared in `meowquiz/src/styles/base.css`; body text is `16px`/`1.45` literals at `:36-45` (line-height at `:42`). There is no system-light media block; theme selection is driven through `data-theme` by the app.
- The generator has no `--check` mode. `bun run tokens` overwrites the committed CSS (`meowquiz/package.json:11`); `check` runs `bun run tokens` first (`meowquiz/package.json:17`), and CI enforces the diff with `git diff --exit-code -- src/styles/tokens.gen.css` as documented in `meowquiz/docs/DEPENDENCY-SECURITY.md:73`. CI's exact line is `meowquiz/.github/workflows/ci.yml:119`.
- Runtime custom colours are implemented in `meowquiz/src/core/palette.ts` and applied inline on `document.documentElement` by `meowquiz/src/services/appearance.ts`. Those overrides set `--bg`, `--surface`, `--accent`, `--accent-text`, `--focus`, etc.; canonical aliases must live in the same root/theme blocks so these overrides still resolve.

Tests and guards:

- `meowquiz/src/styles/tokens.test.ts` checks for each preset/mode: body text on bg/surface AA, muted on bg/surface AA, accentInk on accent, accentText on bg/surface, control on bg/surface at 3:1 (`:46-74`); `scrimFloor >= 0.5` (`:76-78`); required role presence (`:80-112`); web-manifest dark bg sync (`:114-122`); and distinct team colours/teamInk contrast (`:124-129`). It does not check status/focus/raised roles, and `warning` is not in the contrast loop.
- `meowquiz/tools/check-colours.ts` bans raw colour literals/functions under `src/` except in `tokens.gen.css` (skip-file at `:13`, enforcement at `:27-53`). Quiet's brand/logo/wordmark, Golos Text/mono font identity, team palette, `scrimFloor`, `legacy` values, `elevation`, local motion and radius values, and layout/runtime scales are app identity or local tokens and must remain local for v1.

### 1.4 Overlap and divergence

| Group | Graphite (`@meowerse/ui` + alxnko.dev) | Quiet (MeowQuiz) | Finding |
| --- | --- | --- | --- |
| Semantic colours | Values identical in both copies; drift check passes. | Different palette values and names. | Share role names and schema, not values. Preserve both identities. |
| Accent naming | `accent` = text/focus; `accentFill` = fill; `onAccent` = ink. | `accent` = fill; `accentText` = text; `accentInk` = ink; `brand` is separate. | Canonical `accent` means fill, `accent-text` means text, `on-accent` means ink; map explicitly. |
| Surfaces/text/status | `bg, bgElev, surface, surfaceRaised`, `fg, fgMuted, fgSubtle`, `warn, ok, danger, info`; includes `lineStrong`, `lineInput`, `dangerTint`. | `bg, surface, raised, sunken`, `text, muted, faint`, `success, danger, warning, info`, `brand, control`. | Shared core takes roles both have; `bgElev`, `sunken`, `fgSubtle`, `faint`, `line*` extras, tints, brand/control stay local. |
| Scrim/colour format | rgba strings; 6-digit hex elsewhere. | 8-digit hex scrim; 6-digit hex elsewhere. | Schema accepts CSS colour strings; do not compare formats as strings across profiles. |
| Spacing | `space[1..8]` → `--sp-1..8`, values `4,8,12,16,24,32,48,64`; `space[0]=0` not emitted. | `space.xs..huge` → `--space-*`, same 8 values. | Exact value overlap; share canonical `space-1..8` names and map both existing naming schemes. |
| Radius | `--r-s/m/l` = `2/4/8px`. | `--radius-sm/md/lg/xl` = `8/10/12/16px`. | Role names differ and values diverge. Share canonical role names (`sm/md/lg`, optional `xl`) but keep per-profile values; do not force equality. |
| Typography scale | `type.scale[0..6]` = `12,13,14,16,20,28,40px` → `--fs-1..7` rem; Meowerse also has leading tokens. | No scale tokens; many CSS literal px/rem sizes; body is 16px/1.45 literal. | Graphite maps existing scale; Quiet scale is deferred, not invented. Leading stays local in v1. |
| Font weights | No JSON token; CSS literals 400/500/600/700 across apps. | No JSON token; CSS literals include 400/500/600/700/800. | Add common canonical weight vars as a new additive layer; do not change existing selectors in phase 1. |
| Fonts | JetBrains Mono (+ metric fallback), VT323/VT323 Mark. | Golos Text, ui-monospace. | Distinct identity; keep local, not in shared schema. |
| Motion/z/controls | Graphite identical across alxnko/meowerse; motion 120/240/600 + one ease; `z` scale; control height 44/opacity .5 (Meowerse only). | Different durations/easings; no z scale; local control radius etc. | Out of the initial shared contract; stay local. |
| Tests/drift | Both have exact CSS checks (different mechanisms); alxnko/meowerse contrast pair coverage differs and Meowerse has more pairs; tokens-drift is local/release-only (CI workflow does not run it; script has an unused CI warning branch). | CI diffs generated CSS after running generator; test coverage omits status/focus/raised; no shared drift. | Phase 1 adds a standalone check and common pair list without replacing stricter local tests. |

Contrast evidence for the shared guard:

- Graphite's existing pairs are in `packages/ui/src/lib/contrast.ts:22-30`; alxnko.dev has a smaller list in `tests/unit/tokens.test.ts:16-35`. The common core pairs proposed below pass in both Graphite themes.
- Quiet's `faint` on `bg`/`surface` measures about `3.65/3.43` in dark and `3.02/3.34` in light, below 4.5. It is a lower-contrast local role and must not be mapped to Graphite's `fgSubtle` (which is guarded at 4.5).
- Quiet light `warning` (`#f2b544`) measured against `bg` (`#f7f3ec`) is `1.66:1` and against `surface` (`#ffffff`) is `1.83:1`, below 4.5. Current MeowQuiz tests do not exercise `warning`; do not use it as text on those surfaces without a darkened light value or a dedicated warning-ink token.

## 2. What stays local

The shared schema deliberately excludes visual identity and implementation concerns:

- **Graphite identity:** primitives, ANSI terminal palette, scene/cat materials, JetBrains Mono/VT323 fonts and wordmark, dynamic user RGB accent (`--rgb-*` and head script), motion, z-index, control height/opacity, typography leading (v1), legacy aliases, scoped preview theme classes. Graphite remains shared between alxnko.dev and `@meowerse/ui` through their existing copy/drift relationship, not through a new runtime package.
- **Quiet/MeowQuiz identity:** all Quiet palette values (warm paper, mint accent, brand/control/focus, scrim format/floor), Golos Text/mono fonts, 12 team colours and `teamInk`, logo/wordmark, local motion/radius values, layout and runtime scales, `legacy` migration values, elevation, panel/background behaviour, custom appearance contrast-nudging logic (`ensureContrast`/`resolveAppearance`). Future sharing of motion/radius is possible but is not part of this additive v1.

## 3. Proposed shared contract

The companion JSON contains the full JSON Schema (`sourceSchema`), concrete `graphite` and `quiet` profiles, per-repo mappings, generation notes, drift rules, contrast rules, and phased migration data.

### 3.1 Schema shape

`schemaVersion: 1`, plus a profile identifier. A shared profile has:

- `colors.dark` and `colors.light`, each with required semantic roles:
  `bg`, `surface`, `surface-raised`, `fg`, `fg-muted`, `line`, `accent`, `on-accent`, `accent-text`, `success`, `warning`, `danger`, `info`, `focus`, `scrim`.
  Roles are fixed and `additionalProperties: false`; local extra roles (`bgElev`, `sunken`, `fgSubtle`, `faint`, `brand`, `control`, `lineStrong`, `lineInput`, tints, etc.) stay in the local source, not the shared profile.
- `typography.weights` required with `regular`, `medium`, `semibold`, `bold`; `typography.scale` optional with `xs`, `sm`, `md`, `base`, `lg`, `xl`, `2xl`. All sizes are whole pixels in the source; generators convert scale to rem (`px / 16`) as today.
- `spacing` required `1..8`, whole pixels.
- `radius` required `sm`, `md`, `lg`, optional `xl`, whole pixels.
- `scrim` is a CSS colour string; contrast rules do not treat it as an opaque foreground colour. Font families and leading are intentionally outside v1.

Canonical CSS properties are namespaced under `--meow-` because no existing measured CSS uses that prefix (`--mw-` is already used by legacy Meowerse aliases). Naming is mechanical:

| Group | Canonical CSS properties |
| --- | --- |
| Colours | `--meow-color-bg`, `--meow-color-surface`, `--meow-color-surface-raised`, `--meow-color-fg`, `--meow-color-fg-muted`, `--meow-color-line`, `--meow-color-accent`, `--meow-color-on-accent`, `--meow-color-accent-text`, `--meow-color-success`, `--meow-color-warning`, `--meow-color-danger`, `--meow-color-info`, `--meow-color-focus`, `--meow-color-scrim` |
| Type scale | `--meow-font-size-xs`, `--meow-font-size-sm`, `--meow-font-size-md`, `--meow-font-size-base`, `--meow-font-size-lg`, `--meow-font-size-xl`, `--meow-font-size-2xl` |
| Weights | `--meow-font-weight-regular`, `--meow-font-weight-medium`, `--meow-font-weight-semibold`, `--meow-font-weight-bold` |
| Spacing | `--meow-space-1` through `--meow-space-8` |
| Radius | `--meow-radius-sm`, `--meow-radius-md`, `--meow-radius-lg`, optional `--meow-radius-xl` |

### 3.2 Mapping to existing tokens

Graphite (`@meowerse/ui` and alxnko.dev) maps from `semantic.<mode>.*` and current CSS properties:

| Semantic role | Source key | Existing CSS | Canonical CSS |
| --- | --- | --- | --- |
| bg | `bg` | `--c-bg` | `--meow-color-bg` |
| surface | `surface` | `--c-surface` | `--meow-color-surface` |
| surface-raised | `surfaceRaised` | `--c-surface-raised` | `--meow-color-surface-raised` |
| fg | `fg` | `--c-fg` | `--meow-color-fg` |
| fg-muted | `fgMuted` | `--c-fg-muted` | `--meow-color-fg-muted` |
| line | `line` | `--c-line` | `--meow-color-line` |
| accent (fill) | `accentFill` | `--c-accent-fill` | `--meow-color-accent` |
| on-accent | `onAccent` | `--c-on-accent` | `--meow-color-on-accent` |
| accent-text | `accent` | `--c-accent` | `--meow-color-accent-text` |
| success | `ok` | `--c-ok` | `--meow-color-success` |
| warning | `warn` | `--c-warn` | `--meow-color-warning` |
| danger | `danger` | `--c-danger` | `--meow-color-danger` |
| info | `info` | `--c-info` | `--meow-color-info` |
| focus | `focus` | `--c-focus` | `--meow-color-focus` |
| scrim | `scrim` | `--c-scrim` | `--meow-color-scrim` |

Graphite also maps `type.scale[0..6]` → `--fs-1..7` → `--meow-font-size-xs..2xl` (`12,13,14,16,20,28,40px`, emitted as rem); `space[1..8]` → `--sp-1..8` → `--meow-space-1..8`; and `radius.{s,m,l}` → `--r-s/m/l` → `--meow-radius-{sm,md,lg}` (`2,4,8px`; `xl` is absent and stays unset). `space[0] = 0` stays a literal. Font weights are new canonical variables only; existing CSS literals remain untouched until a selector is migrated.

Quiet (MeowQuiz) maps from `presets.quiet.<mode>.*`:

| Semantic role | Source key | Existing CSS | Canonical CSS |
| --- | --- | --- | --- |
| bg | `bg` | `--bg` | `--meow-color-bg` |
| surface | `surface` | `--surface` | `--meow-color-surface` |
| surface-raised | `raised` | `--raised` | `--meow-color-surface-raised` |
| fg | `text` | `--text` | `--meow-color-fg` |
| fg-muted | `muted` | `--muted` | `--meow-color-fg-muted` |
| line | `line` | `--line` | `--meow-color-line` |
| accent (fill) | `accent` | `--accent` | `--meow-color-accent` |
| on-accent | `accentInk` | `--accent-ink` | `--meow-color-on-accent` |
| accent-text | `accentText` | `--accent-text` | `--meow-color-accent-text` |
| success | `success` | `--success` | `--meow-color-success` |
| warning | `warning` | `--warning` | `--meow-color-warning` |
| danger | `danger` | `--danger` | `--meow-color-danger` |
| info | `info` | `--info` | `--meow-color-info` |
| focus | `focus` | `--focus` | `--meow-color-focus` |
| scrim | `scrim` | `--scrim` | `--meow-color-scrim` |

Quiet maps `space.xs..huge` → `--space-xs..huge` → `--meow-space-1..8` (same eight pixel values); `radius.sm/md/lg/xl` → `--radius-*` → `--meow-radius-sm/md/lg/xl` (`8/10/12/16px`); and its weights use the same new canonical weight variables. Quiet has no existing type-scale tokens: its scale remains a deferred mapping rather than importing Graphite's sizes. `brand`, `control`, `faint`, `sunken`, `elevation`, team and legacy roles remain local.

### 3.3 Generation without runtime dependencies

- Keep the existing generator in each repo; add canonical alias lines inside the generator's emitted theme blocks. No new package, no runtime import between deployed apps, and no new build dependency. `@meowerse/ui` may continue to export its own CSS for its own apps, while alxnko.dev and MeowQuiz keep their own outputs.
- Define theme-dependent colour aliases in **every theme/scoping block**, not only `:root`; emit theme-independent spacing, radius, typography scale (when present), and font-weight variables once at `:root`. Existing theme overrides include `:root[data-theme="light"]`, the system-light `@media` block, Meowerse's `.mw-theme--dark`/`.mw-theme--light` preview classes (`packages/ui/scripts/gen-tokens.ts:44-51`), and MeowQuiz's `[data-theme="light"]` block (`meowquiz/scripts/gen-tokens.mjs:20-23`). Repeating aliases in each block ensures a scoped theme or runtime override resolves to that scope's local values.
- During phase 1 keep existing local custom properties authoritative and have canonical properties reference them in the same block: for example Graphite `--meow-color-accent: var(--c-accent-fill)`, Quiet `--meow-color-bg: var(--bg)`. This preserves alxnko.dev's dynamic `--rgb-*` accent path (because `--c-accent-fill`, `--c-accent`, `--c-on-accent`, and `--c-focus` carry the dynamic wrapper) and MeowQuiz's inline root appearance overrides (`--bg`, `--accent`, etc.) without changing visual values.
- Typography weights have no current token source in either profile; emit the four canonical weight variables once at `:root` as new, unused variables in phase 1 (mapping source is CSS literals 400/500/600/700, recorded as `path: null` in the proposal). Do not rewrite existing `font-weight` declarations during additive adoption. Typography scale is emitted at `:root` only when a profile defines all seven scale roles; Quiet defers scale entirely.
- `meowquiz/src/styles/tokens.gen.css` currently has no standalone `--check`: `bun run check` runs the generator in place (`meowquiz/package.json:17`) and CI detects the diff (`meowquiz/.github/workflows/ci.yml:119`, documented at `meowquiz/docs/DEPENDENCY-SECURITY.md:73`). Add a `--check` mode to `meowquiz/scripts/gen-tokens.mjs` in phase 1 so CI fails before rewriting a dirty tracked file, matching the other two repos.
- Preserve existing generated variable names and formatting because tests consume them (notably `apps/auth-web/src/lib/legal.test.ts:175-186`). Add canonical aliases rather than reorganizing legacy output.

### 3.4 Drift checks

1. **Local exactness:** existing `tokens:check` / CI diff checks continue to prove committed generated CSS matches each local source. Add the same check to MeowQuiz.
2. **Local contract:** a small test/script per repo parses generated CSS and checks that every required theme-dependent colour alias is present in every required theme block, and that root-only spacing/radius/weight (and optional typography scale when the profile defines all seven roles) properties are present once at `:root`, with no profile-specific property missing. This test does not require a shared package; it validates the local mapping against the v1 schema copied into the repo or implemented by the same fixture.
3. **Cross-repo Graphite parity:** retain `tokens-drift.ts` JSON parity between `@meowerse/ui` and alxnko.dev and extend its canonical comparison so Graphite properties/values stay equal after aliasing. Keep the existing explicit exclusion behavior for Meowerse-only `control`/`type.leading`; all new shared roles are in scope. The GitHub CI workflow does not run tokens-drift today, so local/release `just tokens-drift` is the hard parity gate; if CI parity is added, check out both token files explicitly rather than relying on the script's CI warning branch.
4. **Quiet is not value-drifted:** validate Quiet against the schema and required roles, but never compare its values to Graphite for equality. Intentional divergence is the identity boundary.
5. **Versioning:** `schemaVersion` is an integer. Adding optional roles or a new profile is additive and stays in v1; renaming/removing a required role or changing a property's meaning requires v2 and a compatibility period. Normal token value changes are reviewed changes to the profile, not a schema bump.

### 3.5 Accessibility/contrast guard implications

The common guard should check semantic roles, not raw property names, against each local profile/mode:

- Required core pairs: `fg`, `fg-muted`, and `accent-text` on `bg`, `surface`, and `surface-raised` ≥ 4.5; `on-accent` on `accent` ≥ 4.5; `focus` on `bg`, `surface`, and `surface-raised` ≥ 3. These pairs pass for both current profiles/modes when mapped as above.
- Status colours are semantic colours, not automatically safe text colours. Record concrete text/icon pairs where used; fill/border/decorative usage must be checked against its adjacent surface or documented as non-text. Quiet light `warning` currently fails 4.5 as text (`1.66` on `bg`, `1.83` on `surface`), and current MeowQuiz tests do not check it. Either add a dedicated warning ink value in a separately reviewed MeowQuiz change or constrain warning to non-text usage before the shared guard requires warning text.
- `faint` is a Quiet local role (about `3.02–3.65:1`) and is not equivalent to Graphite `fgSubtle` (guarded at 4.5); do not promote `faint` to the shared text-muted role.
- Keep local guards stricter than the shared floor: alxnko.dev ANSI/line/scene/dynamic-accent checks, Meowerse input/focus boundary and geometry guards, and MeowQuiz scrim floor/team ink/manifest/custom-appearance contrast-nudging tests.
- Add the shared pair list to the existing test suites rather than building a new contrast runtime. For runtime custom appearances, keep recomputing/validating resolved values through the existing local palette resolvers (`meowquiz/src/core/palette.ts` and alxnko.dev `--rgb` path).

## 4. Phased adoption plan

1. **Phase 0 — audit and contract (this branch).** Add this document and `shared-tokens.proposal.json`; no production/UI changes, no dependency, no value changes.
2. **Phase 1 — additive canonical aliases.** In each repo's existing generator, add `--meow-*` aliases inside all existing theme/scoping blocks, with old properties unchanged. Add MeowQuiz `--check` parity. Verify rendered CSS values, existing tests, legacy aliases, alxnko.dev custom accent, and MeowQuiz custom appearance are unchanged. Exit proof: generated CSS diff shows only new canonical aliases (colour aliases per theme block; spacing/radius/optional scale/weights at `:root`) and unused weight vars; existing exact-CSS checks pass.
3. **Phase 2 — contract and guard gates.** Add local canonical-property/mapping tests and shared contrast pairs to each repo's test suite; extend Graphite drift comparison and make the release gate honest about missing checkouts. Decide whether the Quiet light warning gap is fixed with a reviewed token change or constrained to non-text use.
4. **Phase 3 — adopt canonical references.** New UI/styles use canonical `--meow-*` first; migrate callsites incrementally. Update runtime override code (alxnko.dev RGB accent and MeowQuiz appearance) only alongside migrated callsites, setting both canonical and legacy inputs where needed. Quiet typography scale remains deferred until a separate typography pass tokenizes actual CSS literal sizes; do not import Graphite's scale silently.
5. **Phase 4 — retire legacy aliases.** Remove old custom-property layers only after references reach zero and all gates pass; breaking contract changes then require `schemaVersion: 2`.

### Open items before adoption

- Choose the canonical home for the schema file outside audit docs and how each repo receives/syncs the v1 schema (copy + drift, or local fixture). This proposal keeps it in `docs/design` only.
- Define Quiet's typography scale (if any) from actual UI needs before mapping `--meow-font-size-*` there; keep font families local.
- Resolve or explicitly scope Quiet light warning text usage; make the shared contract's status role text/non-text expectation explicit.
- Decide whether cross-repo drift runs in CI with explicit checkout or remains a release/local hard gate; the current workflow does not run it, and the script's unused CI warning branch is not parity proof.
