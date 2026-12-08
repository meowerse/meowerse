import AxeBuilder from "@axe-core/playwright";
import { test, expect, sitePaths, smallTargets } from "./fixtures";

// Partition every built page across N deterministic shards so all Playwright workers run axe +
// landmark + target-size checks concurrently. Each page is loaded fresh per colour scheme (no localStorage
// key is set, so the scheme drives the theme); emulating the scheme on an already-loaded page would run
// axe mid-CSS-transition and be non-deterministic.
const SHARDS = 8;
const shardOf = (paths: string[], i: number) => paths.filter((_, idx) => idx % SHARDS === i);

for (let shard = 0; shard < SHARDS; shard++) {
  test(`every page [${shard + 1}/${SHARDS}]: axe WCAG 2.2 AA clean, one h1, one main, 44 px targets (dark + light)`, async ({ page }, info) => {
    test.setTimeout(300_000);
    const all = sitePaths();
    expect(all.length, "sitemap has pages to scan").toBeGreaterThan(0);
    const slice = shardOf(all, shard);
    expect(slice.length, `shard ${shard + 1}/${SHARDS} has pages`).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const path of slice) {
      const seen: Record<string, string> = {};
      for (const theme of ["dark", "light"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(path);
        if (theme === "dark") {
          if ((await page.locator("h1").count()) !== 1) problems.push(`${path}: expected exactly one h1`);
          if ((await page.locator("main").count()) !== 1) problems.push(`${path}: expected exactly one main`);
        }
        seen[theme] = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
        const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
        for (const v of axe.violations)
          problems.push(`${path} (${theme}) axe ${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        for (const t of await smallTargets(page)) problems.push(`${path} (${info.project.name}/${theme}) small target: ${t}`);
      }
      // non-vacuity: the scheme must really have switched the rendered theme
      if (seen.dark === seen.light) problems.push(`${path}: light scheme did not change body background (${seen.light})`);
    }
    expect(problems).toEqual([]);
  });
}
