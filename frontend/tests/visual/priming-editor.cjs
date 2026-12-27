const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark) {
    const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").first().click();
    const editor = card.locator("fieldset.carbonation");
    const messages = await page.evaluate(() =>
      Object.fromEntries(
        ["new", "priming_source_at", "priming_effective_temperature"].map((key) => [
          key,
          fixture.message(`carbonation.${key}`),
        ]),
      ),
    );
    await editor.getByRole("button", { name: messages.new, exact: true }).click();
    await editor.locator("form").waitFor();
    assert.equal(
      await page.evaluate(() => Boolean(customElements.get("ha-selector-select"))),
      false,
    );
    await page.evaluate(() => registerPrimingControls());

    async function choose(name, value) {
      const selector = editor
        .locator(".fields > ha-selector")
        .nth(["method", "primer", "fermentation", "source"].indexOf(name));
      await selector.locator("ha-selector-select").waitFor();
      await selector.evaluate(
        (node, selected) =>
          node.dispatchEvent(
            new CustomEvent("value-changed", {
              detail: { value: selected },
              bubbles: true,
              composed: true,
            }),
          ),
        value,
      );
    }
    await choose("method", "priming");
    await choose("primer", "dextrose_monohydrate");
    await choose("source", "atmospheric");
    await editor.getByLabel(language === "ru" ? "Объём" : "Volume", { exact: true }).fill("15");
    await editor.getByLabel(language === "ru" ? "Цель" : "Target", { exact: true }).fill("2.4");
    await editor.getByLabel(messages.priming_source_at, { exact: true }).fill("2026-01-01T10:00");
    await editor.getByLabel(messages.priming_effective_temperature, { exact: true }).fill("20");
    await editor.getByText(language === "ru" ? /0,842211 vols/ : /0\.842211 vols/).waitFor();
    await editor.getByText(language === "ru" ? /104 г/ : /104 g/).waitFor();
    async function check() {
      assert.equal(await editor.locator("ha-selector").count(), 4);
      assert.equal(await editor.locator("select").count(), 0);
      assert.ok(
        await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
        JSON.stringify(
          await editor.evaluate((node) =>
            [...node.querySelectorAll("*")]
              .filter(
                (x) => x.getBoundingClientRect().right > node.getBoundingClientRect().right + 1,
              )
              .map((x) => [x.localName, x.className, x.getBoundingClientRect().width]),
          ),
        ),
      );
    }
    await check();
    return { card, check };
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
