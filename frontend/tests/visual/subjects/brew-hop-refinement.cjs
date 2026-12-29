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
    const openAction = card.getByText(language === "ru" ? "Открыть варку" : "Open brew", {
      exact: true,
    });
    await openAction.waitFor({ state: "attached" });
    if (!(await openAction.isVisible())) await card.locator("#batch-tab-technology").click();
    await openAction.click();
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
      async checkWrites() {
        const heading = panel.locator("h3");
        const reset = await button("brew.hop_refinement.reset");
        async function write(control, conflict = false) {
          await control.focus();
          const before = await page.evaluate(() => window.scrollY);
          await control.press("Enter");
          await page.waitForFunction(() => typeof fixture.finishHopWrite === "function");
          assert.equal(await active(heading), true);
          assert.equal(await transition.isEnabled(), true);
          await page.evaluate((conflict) => fixture.finishHopWrite(conflict), conflict);
          const after = await page.evaluate(() => ({
            top: window.scrollY,
            max: document.scrollingElement.scrollHeight - window.innerHeight,
          }));
          assert.ok(Math.abs(after.top - Math.min(before, after.max)) <= 35);
          assert.equal(await active(heading), true);
        }
        await write(apply);
        await reset.waitFor();
        await write(reset, true);
        assert.equal(await panel.locator("tbody td").first().innerText(), "35");
        await write(reset);
        await reset.waitFor({ state: "detached" });
        assert.match(await panel.locator("tbody td").first().innerText(), /^31[,.]5$/);
      },
      async check() {
        assert.equal(await panel.count(), 1);
        assert.equal(await transition.count(), 1);
        assert.equal(await transition.isEnabled(), true);
        assert.deepEqual(
          (await panel.locator("tbody td").allTextContents()).map((value) =>
            value.replace(",", "."),
          ),
          ["31.5", "35", "12.34", "12.34"],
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
