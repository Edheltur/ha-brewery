const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark) {
    const params = new URLSearchParams({ brew: "", brewHopRefinement: "", lang: language });
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    const translate = (key) => page.evaluate((name) => fixture.message(name), key);
    const button = async (key) =>
      card.getByRole("button", { name: await translate(key), exact: true });
    await card.locator(".batches ha-list-item-button").click();
    await card
      .getByText(language === "ru" ? "Открыть варку" : "Open brew", { exact: true })
      .click();
    const panel = card.locator(".refinement");
    await panel.waitFor();
    const search = await button("brew.hop_refinement.search");
    const leave = await button("brew.hop_refinement.leave");
    const apply = await button("brew.hop_refinement.apply");
    const transition = card.locator(".transition").getByRole("button");
    const active = (locator) =>
      locator.evaluate((node) => node.getRootNode().activeElement === node);
    await search.focus();
    await search.press("Enter");
    await apply.waitFor();
    await page.waitForFunction(() => {
      const root = document.querySelector("brewery-card").shadowRoot;
      return root.activeElement === root.querySelector(".refinement .actions ha-button");
    });
    const scroll = await page.evaluate(() => window.scrollY);
    await leave.focus();
    await leave.press("Enter");
    await search.waitFor();
    assert.equal(await active(search), true, "Leaving must return focus to Search");
    assert.ok(Math.abs((await page.evaluate(() => window.scrollY)) - scroll) <= 35);
    await search.press("Enter");
    await apply.waitFor();
    return {
      card,
      async check() {
        assert.equal(await panel.count(), 1);
        assert.equal(await transition.count(), 1);
        assert.equal(await transition.isEnabled(), true);
        assert.deepEqual(
          (await panel.locator("tbody td").allTextContents()).map((value) =>
            value.replace(",", "."),
          ),
          ["31.5", "35", "12", "12"],
        );
        assert.ok(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      },
    };
  },
  targets: {
    section: { selector: ".refinement", properties: ["width", "font-size"] },
    doses: { selector: ".refinement table", properties: ["width", "font-size"] },
  },
};
