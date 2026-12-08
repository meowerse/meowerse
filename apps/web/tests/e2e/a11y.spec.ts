import AxeBuilder from "@axe-core/playwright";
import { test, expect, sitePaths, smallTargets } from "./fixtures";

// Partition every built page across N deterministic shards so all Playwright workers run axe +
// landmark + target-size checks concurrently. Each page is loaded once per viewport and checked
// under both dark and light prefers-color-scheme (same pattern as ui-gallery.spec.ts; no localStorage
// key is set, and theme-button.ts listens to matchMedia changes), avoiding 98 redundant navigations.
const SHARDS = 8;
const shardOf = (paths: string[], i: number) => paths.filter((_, idx) => idx % SHARDS === i);

for (let shard = 0; shard < SHARDS; shard++) {
  test(`every page [${shard + 1}/${SHARDS}]: axe WCAG 2.2 AA clean, one h1, one main, 44 px targets (dark + light)`, async ({ page }, info) => {
    test.setTimeout(120_000);
    const all = sitePaths();
    expect(all.length, "sitemap has pages to scan").toBeGreaterThan(0);
    const slice = shardOf(all, shard);
    expect(slice.length, `shard ${shard + 1}/${SHARDS} has pages`).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const path of slice) {
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(path);
      if ((await page.locator("h1").count()) !== 1) problems.push(`${path}: expected exactly one h1`);
      if ((await page.locator("main").count()) !== 1) problems.push(`${path}: expected exactly one main`);
      let darkBg = "";
      for (const theme of ["dark", "light"] as const) {
        if (theme === "light") await page.emulateMedia({ colorScheme: "light" });
        const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
        if (theme === "dark") darkBg = bg;
        else if (bg === darkBg) problems.push(`${path}: emulateMedia(light) did not switch body background (${bg})`);
        const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
        for (const v of axe.violations)
          problems.push(`${path} (${theme}) axe ${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        for (const t of await smallTargets(page)) problems.push(`${path} (${info.project.name}/${theme}) small target: ${t}`);
      }
    }
    expect(problems).toEqual([]);
  });
}
