const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark) {
    const timeout = language === "ru";
    let releaseImport;
    const holdImport = new Promise((resolve) => {
      releaseImport = resolve;
    });
    let startedImport;
    const importStarted = new Promise((resolve) => {
      startedImport = resolve;
    });
    await page.route(/\/ha\/85840\.[a-f0-9]+\.js$/, async (route) => {
      startedImport();
      await holdImport;
      await route.continue();
    });

    const params = new URLSearchParams({
      batch: "completed",
      lang: language,
      primingVisual: "",
      coldCarbonation: "",
    });
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    await card.waitFor();
    await page.waitForFunction(() => Boolean(customElements.get("ha-selector")));
    const absent = ["ha-select", "ha-textarea", "ha-selector-text", "ha-selector-select"];
    const mark = await page.evaluate((tags) => {
      assertCold();
      window.carbonationNavigationMarker = crypto.randomUUID();
      return window.carbonationNavigationMarker;
      function assertCold() {
        if (!customElements.get("ha-selector") || tags.some((tag) => customElements.get(tag)))
          throw new Error(
            "Unexpected warm HA definitions: " +
              tags.filter((tag) => customElements.get(tag)).join(", "),
          );
      }
    }, absent);
    const message = (key) => page.evaluate((key) => fixture.message(key), key);
    const loading = await message("ui.states.loading");
    const unavailable = await message("ui.states.component_unavailable");
    const loaders = card.locator("ha-selector[inert]");
    const pending = card.locator('.section-pending[aria-busy="true"]');
    const editor = card.locator("fieldset.carbonation");
    try {
      await card.locator(".batches ha-list-item-button").first().click();
      await card.locator("#batch-tab-carbonation").click();
      await pending.waitFor();
      assert.equal(await card.getByText(loading, { exact: true }).count(), 0);
      await Promise.race([
        importStarted,
        card
          .getByRole("alert")
          .getByText(unavailable, { exact: true })
          .waitFor()
          .then(() => {
            throw new Error("HA text module import did not start");
          }),
      ]);
      await pending.waitFor();
      assert.equal(await card.getByText(loading, { exact: true }).count(), 0);
      assert.equal(await editor.count(), 0);
      assert.ok(
        await loaders.evaluateAll((nodes) =>
          nodes.some(
            (node) =>
              node.isConnected &&
              node.inert &&
              node.disabled &&
              node.hass &&
              node.selector.text?.multiline &&
              node.getRootNode().host?.localName === "brewery-card",
          ),
        ),
      );
      assert.equal(await page.evaluate(() => Boolean(customElements.get("ha-textarea"))), false);
      if (timeout) {
        await card.getByRole("alert").getByText(unavailable, { exact: true }).waitFor();
        await loaders.first().waitFor({ state: "detached" });
        assert.equal(await editor.count(), 0);
      }
    } finally {
      releaseImport();
    }

    await editor.waitFor();
    await loaders.first().waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => window.carbonationNavigationMarker), mark);
    assert.ok(await page.evaluate((tags) => tags.every((tag) => customElements.get(tag)), absent));
    await editor
      .getByRole("button", { name: await message("brew.messages.more_actions"), exact: true })
      .click();
    await editor.getByText(await message("carbonation.historical"), { exact: true }).click();
    const destination = editor.locator("ha-input").getByRole("textbox", {
      name: await message("carbonation.destination"),
      exact: true,
    });
    await destination.fill("Cornelius B");
    const note = editor.locator("ha-textarea").getByRole("textbox");
    await note.fill("first line\nsecond line");
    assert.equal(await destination.inputValue(), "Cornelius B");
    assert.equal(await note.inputValue(), "first line\nsecond line");

    async function check() {
      assert.equal(await loaders.count(), 0);
      assert.equal(await card.getByText(unavailable, { exact: true }).count(), 0);
      assert.deepEqual(
        await page.evaluate(() =>
          calls.filter(({ type }) => /^brewery\/carbonation\/(save|pressure)$/.test(type)),
        ),
        [],
      );
    }
    await editor
      .getByRole("button", { name: await message("carbonation.cancel"), exact: true })
      .click();
    await check();
    return { card, check };
  },
  targets: { editor: { selector: "fieldset.carbonation", properties: ["width"] } },
};
