const assert = require("node:assert/strict");

async function checkBatchMetrics(browser, base) {
  for (const [width, language, size] of [
    [320, "ru", "normal"],
    [360, "ru", "normal"],
    [360, "en", "normal"],
    [768, "en", "normal"],
    [360, "ru", "28"],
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
      await page.goto(new URL(`?${query}`, base).href);
      const card = page.locator("brewery-card");
      const overview = card.locator("#batch-tab-overview");
      const fermentation = card.locator("#batch-tab-fermentation");
      await overview.click();
      const metrics = card.locator(".batch-metrics");
      const group = metrics.locator("ha-button-toggle-group");
      const buttons = group.getByRole("button");
      await buttons.last().waitFor();
      await card.locator(".recipe-diagnostics").waitFor();
      assert.equal(await buttons.count(), 6);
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
      const value = async (index) =>
        (await visible.nth(index).innerText()).replace(/\s+/g, " ").trim();
      const state = ru ? "Брожение продолжается" : "Fermentation in progress";
      await status.getByText(state, { exact: true }).waitFor();
      assert.equal(await value(2), "0 %");
      assert.match(await value(3), /^26[,.]4 IBU$/);
      assert.match(
        await metrics.locator(".metric-secondary > :not(.reserved)").nth(1).innerText(),
        /1[,.]037/,
      );
      assert.match(
        await metrics.locator(".metric-secondary > :not(.reserved)").last().innerText(),
        ru ? /Принятый прогноз/ : /Accepted forecast/,
      );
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
      const lookups = () =>
        card.evaluate(() => calls.filter(({ type }) => type === "fermentation/batches").length);
      assert.equal(await lookups(), 1);
      const pick = async (index) => {
        await buttons.nth(index).click();
        assert.deepEqual(await snapshot(), original);
      };
      await pick(2);
      assert.match(await value(1), /^(4[,.]5|4[,.]6) °P$/);
      assert.equal(await value(2), "—");
      assert.match(await value(3), /^26[,.]4 IBU$/);
      await pick(3);
      assert.equal(await value(0), "—");
      await pick(4);
      assert.equal(await value(1), "—");
      assert.equal(await group.getByRole("button", { name: /\(3\)$/ }).count(), 1);
      assert.equal(await group.getByRole("button", { name: /\(4\)$/ }).count(), 1);
      assert.match(await group.getAttribute("aria-label"), /\(4\)$/);
      const recipe = buttons.first();
      await recipe.focus();
      await recipe.press("Enter");
      assert.equal(await value(3), "31 IBU");
      assert.match(
        await metrics.locator(".metric-secondary > :not(.reserved)").last().innerText(),
        ru ? /Рецепт/ : /Recipe/,
      );
      assert.deepEqual(await page.evaluate(() => [history.length, location.href]), history);
      assert.deepEqual(await snapshot(), original);
      await pick(2);
      await fermentation.click();
      await overview.click();
      assert.equal(await value(2), "—");
      assert.equal(await lookups(), 1);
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
        JSON.stringify({ batchMetrics: true, width, language, size, geometry: original }),
      );
    } finally {
      await page.close();
    }
  }
}

module.exports = { checkBatchMetrics };
