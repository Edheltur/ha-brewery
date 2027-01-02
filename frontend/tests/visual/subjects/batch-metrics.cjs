const assert = require("node:assert/strict");

async function checkBatchMetrics(browser, base) {
  for (const [width, language, size, single] of [
    [320, "ru", "normal"],
    [360, "ru", "normal"],
    [360, "en", "normal"],
    [768, "en", "normal"],
    [360, "ru", "28"],
    [360, "en", "normal", true],
  ]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      const ru = language === "ru";
      const query = new URLSearchParams({
        scene: "fermentation",
        lang: language,
        size,
        theme: ru ? "dark" : "light",
      });
      if (single) query.set("singleFermenter", "");
      await page.goto(new URL(`?${query}`, base).href);
      const card = page.locator("brewery-card");
      const overview = card.locator("#batch-tab-overview");
      await overview.click();
      const metrics = card.locator(".batch-metrics");
      const group = metrics.locator("ha-button-toggle-group");
      const buttons = group.getByRole("button");
      await buttons.last().waitFor();
      await card.locator(".recipe-diagnostics").waitFor();
      assert.equal(await buttons.count(), single ? 2 : 6);
      const visible = metrics.locator(".metric-value:not(.reserved)");
      const status = metrics.locator(".metrics-status > :not(.reserved)");
      const snapshot = () =>
        metrics.evaluate((section) => {
          const panel = section.parentElement;
          const nodes = [
            section,
            ...section.querySelectorAll(".metric-cell"),
            section.nextElementSibling,
          ].filter(Boolean);
          return nodes.map((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return [x, y - panel.getBoundingClientRect().y, width, height];
          });
        });
      const state = ru ? "Брожение продолжается" : "Fermentation in progress";
      await status.getByText(state, { exact: true }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (size === "28") {
        assert.ok(
          await visible
            .first()
            .evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 28),
        );
      }
      const original = await snapshot();
      const history = await page.evaluate(() => [history.length, location.href]);
      for (const index of single ? [0] : [2, 3, 4, 1, 0]) {
        await buttons.nth(index).click();
        assert.deepEqual(await snapshot(), original);
      }
      const last = group.getByRole("button", { name: /(?:in reserve|в резерве)$/ });
      await last.focus();
      await last.press("Enter");
      assert.equal(await last.evaluate((button) => button.matches(":focus")), true);
      assert.equal(
        await group.evaluate((node) => node.active),
        single ? "portion:fixture-portion-0" : "portion:fixture-portion-4",
      );
      assert.match(await group.getAttribute("aria-label"), /(?:in reserve|в резерве)$/);
      assert.equal(await last.evaluate((button) => button.scrollWidth <= button.clientWidth), true);
      const selector = metrics.locator(".metrics-selector");
      const scrollport = await selector.boundingBox();
      const target = await last.boundingBox();
      assert.ok(target && scrollport);
      const offset = await selector.evaluate((node) => node.scrollLeft);
      await selector.evaluate(
        (node, left) => {
          node.scrollLeft = left;
        },
        offset + target.x - scrollport.x,
      );
      const leading = await last.boundingBox();
      assert.ok(leading.x >= scrollport.x - 1 && leading.x < scrollport.x + scrollport.width);
      await selector.evaluate((node) => {
        node.scrollLeft = node.scrollWidth;
      });
      const trailing = await last.boundingBox();
      assert.ok(
        trailing.x + trailing.width > scrollport.x &&
          trailing.x + trailing.width <= scrollport.x + scrollport.width + 1,
      );
      assert.deepEqual(await page.evaluate(() => [history.length, location.href]), history);
      assert.deepEqual(await snapshot(), original);
      assert.equal(await metrics.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      assert.equal(
        await card.evaluate(() =>
          calls.some(
            ({ type, action }) => /\/(execute|update|set)$/.test(type) || action === "open",
          ),
        ),
        false,
      );
      console.log(
        JSON.stringify({
          batchMetrics: true,
          width,
          language,
          size,
          single: Boolean(single),
          geometry: original,
        }),
      );
    } finally {
      await page.close();
    }
  }
}

module.exports = { checkBatchMetrics };
