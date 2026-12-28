const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark) {
    const params = new URLSearchParams({ batch: "planned", lang: language, meadPlanning: "" });
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").first().click();
    await card.locator("#batch-tab-technology").click();
    const editor = card.locator(".process-settings");
    const mode = editor.locator("select");
    const juice = editor.getByText(
      language === "ru" ? "Подтвердить сок как жидкую основу" : "Confirm juice as the liquid base",
      { exact: true },
    );
    await juice.waitFor();
    assert.equal(await mode.inputValue(), "mix");
    assert.ok(
      await juice.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && bounds.height > 0;
      }),
    );
    await mode.selectOption("heat");
    assert.equal(await juice.evaluate((node) => node.closest("ha-button").disabled), true);
    const duration = editor.getByLabel(language === "ru" ? "Длительность, с" : "Duration, s");
    const temperature = editor.getByLabel(
      language === "ru" ? "Температура, °C" : "Temperature, °C",
    );
    await duration.fill("900");
    await temperature.fill("72");
    await juice.click();
    await juice.waitFor({ state: "hidden" });
    assert.deepEqual(
      await page.evaluate(() =>
        window.calls.filter((call) => call.type === "brewery/batches/confirm_process"),
      ),
      [
        {
          type: "brewery/batches/confirm_process",
          batch_id: "batch-1",
          expected_revision: 5,
          expected_recipe_revision: 1,
          mode: "heat",
          duration_seconds: 900,
          temperature_c: 72,
          liquid_base_confirmed: true,
        },
      ],
    );
    async function check() {
      assert.equal(await mode.inputValue(), "heat");
      assert.equal(await duration.inputValue(), "900");
      assert.equal(await temperature.inputValue(), "72");
      assert.ok(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      for (const control of [mode, duration, temperature]) {
        assert.ok((await control.boundingBox()).height >= 44);
        assert.ok(
          await control.evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 14),
        );
      }
    }
    await check();
    return { card, check };
  },
  targets: { editor: { selector: ".process-settings", properties: ["width"] } },
};
