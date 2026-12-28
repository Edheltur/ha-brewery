const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark) {
    const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").first().click();
    const editor = card.locator("fieldset.carbonation");
    const start = await page.evaluate(() => fixture.message("carbonation.new"));
    await editor.getByRole("button", { name: start, exact: true }).click();
    await editor.locator("form").waitFor();
    await page.evaluate(() => registerPrimingControls());

    const method = editor.locator(".fields > ha-selector").first();
    await method.locator("ha-selector-select").waitFor();
    await method.evaluate((node) =>
      node.dispatchEvent(
        new CustomEvent("value-changed", {
          detail: { value: "spunding" },
          bubbles: true,
          composed: true,
        }),
      ),
    );
    await editor.getByLabel(language === "ru" ? "Цель" : "Target", { exact: true }).fill("2.4");
    const temperature = editor.getByLabel(
      language === "ru" ? "Температура пива" : "Beer temperature",
      { exact: true },
    );
    await temperature.fill("20");

    async function check() {
      await editor.getByText(language === "ru" ? /1,87 bar/ : /1\.87 bar/).waitFor();
      assert.equal(await temperature.inputValue(), "20");
      assert.equal(await editor.getByText(/FG|SG/).count(), 0);
      assert.ok(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    }
    await check();
    return { card, check };
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
