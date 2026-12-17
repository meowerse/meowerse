import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import tokens from "../design/tokens.json";
import { CONTRAST_PAIRS as PAIRS } from "../src/lib/contrast";
import { contrast, gen } from "./gen-tokens";

const colorAliases: Record<string, string> = {
  bg: "--c-bg",
  surface: "--c-surface",
  "surface-raised": "--c-surface-raised",
  fg: "--c-fg",
  "fg-muted": "--c-fg-muted",
  line: "--c-line",
  accent: "--c-accent-fill",
  "on-accent": "--c-on-accent",
  "accent-text": "--c-accent",
  success: "--c-ok",
  warning: "--c-warn",
  danger: "--c-danger",
  info: "--c-info",
  focus: "--c-focus",
  scrim: "--c-scrim",
};

const colorScopes = [
  ":root {",
  ':root[data-theme="light"] {',
  "@media (prefers-color-scheme: light) {",
  ".mw-theme--dark {",
  ".mw-theme--light {",
];

function scopeBody(css: string, marker: string): string {
  const at = css.indexOf(marker);
  expect(at, marker).toBeGreaterThanOrEqual(0);
  const start = css.indexOf("{", at);
  let depth = 0;
  for (let i = start; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(start + 1, i);
  }
  throw new Error(`unclosed scope ${marker}`);
}

function declarations(body: string): Map<string, string> {
  return new Map([...body.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map((m) => [m[1]!, m[2]!.trim()]));
}

describe("tokens", () => {
  for (const theme of ["dark", "light"] as const) {
    for (const [fg, bg, min] of PAIRS) {
      it(`${theme}: ${fg} on ${bg} ≥ ${min}`, () => {
        const t = tokens.semantic[theme];
        expect(contrast(t[fg], t[bg])).toBeGreaterThanOrEqual(min);
      });
    }
  }
  it("dark is the default and light is opt-in or system-light", () => {
    const css = gen(tokens);
    expect(css).toMatch(/:root \{[^}]*--c-bg: #0a0a0b;[^}]*color-scheme: dark;/s);
    expect(css).toContain(':root[data-theme="light"]');
    expect(css).toContain('@media (prefers-color-scheme: light)');
  });
  it("emits the B17 control tokens", () => {
    const css = gen(tokens);
    for (const v of ["--control-height: 44px", "--disabled-opacity: 0.5", "--z-toast: 40", "--leading-normal: 1.5"])
      expect(css).toContain(v);
  });
  it("offers scoped theme classes so one page can show both themes side by side", () => {
    const css = gen(tokens);
    expect(css).toMatch(/\.mw-theme--dark \{[^}]*--c-bg: #0a0a0b;[^}]*color-scheme: dark;/s);
    expect(css).toMatch(/\.mw-theme--light \{[^}]*--c-bg: #e9e8e4;[^}]*color-scheme: light;/s);
  });
  it("puts the metric-matched fallback face second in --font-mono (no layout shift on swap)", () =>
    expect(gen(tokens)).toContain('--font-mono: "JetBrains Mono", "JetBrains Mono Fallback", ui-monospace'));
  it("emits the cat's material colours from primitive.scene (Cat3D reads them)", () => {
    const css = gen(tokens);
    expect(css).toContain(`--cat-color: ${tokens.primitive.scene.cat};`);
    expect(css).toContain(`--cat-edge: ${tokens.primitive.scene.catEdge};`);
  });
});

describe("canonical --meow-* aliases", () => {
  it("emits every colour alias in every theme scope, referencing that scope's local variable", () => {
    const css = gen(tokens);
    for (const marker of colorScopes) {
      const decls = declarations(scopeBody(css, marker));
      for (const [role, local] of Object.entries(colorAliases)) {
        const alias = `--meow-color-${role}`;
        expect(decls.get(alias), `${marker} ${alias}`).toBe(`var(${local})`);
        expect(decls.has(local), `${marker} ${local}`).toBe(true);
      }
      expect([...decls.keys()].filter((k) => k.startsWith("--meow-color-"))).toHaveLength(Object.keys(colorAliases).length);
    }
  });

  it("emits root-only spacing, radius, type scale and weights once at :root", () => {
    const css = gen(tokens);
    const root = declarations(scopeBody(css, ":root {"));
    const expected: Record<string, string> = {
      "--meow-radius-sm": "var(--r-s)",
      "--meow-radius-md": "var(--r-m)",
      "--meow-radius-lg": "var(--r-l)",
      "--meow-font-size-xs": "var(--fs-1)",
      "--meow-font-size-sm": "var(--fs-2)",
      "--meow-font-size-md": "var(--fs-3)",
      "--meow-font-size-base": "var(--fs-4)",
      "--meow-font-size-lg": "var(--fs-5)",
      "--meow-font-size-xl": "var(--fs-6)",
      "--meow-font-size-2xl": "var(--fs-7)",
      "--meow-font-weight-regular": "400",
      "--meow-font-weight-medium": "500",
      "--meow-font-weight-semibold": "600",
      "--meow-font-weight-bold": "700",
    };
    for (let n = 1; n <= 8; n++) expected[`--meow-space-${n}`] = `var(--sp-${n})`;
    for (const [prop, value] of Object.entries(expected)) {
      expect(root.get(prop), prop).toBe(value);
      expect(css.match(new RegExp(`^\\s*${prop}:`, "gm")), prop).toHaveLength(1);
      const target = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
      if (target) expect(root.has(target), `${prop} target ${target}`).toBe(true);
    }
    expect(css).not.toContain("--meow-radius-xl");
  });

  it("keeps every pre-existing generated declaration unchanged", () => {
    const legacy = gen(tokens).replace(/^\s*--meow-[\w-]+:[^\n]*\n/gm, "");
    expect(createHash("sha256").update(legacy).digest("hex")).toBe(
      "482ebbdbf1d808dd9e3c877a83654740cd77c90d5b6c2c749bbbe90d0d837a0f",
    );
  });
});
