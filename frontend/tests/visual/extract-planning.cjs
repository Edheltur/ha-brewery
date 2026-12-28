const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark) {
    const params = new URLSearchParams({ batch: "planned", lang: language, extractPlanning: "" });
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").first().click();
    await card.locator("#batch-tab-technology").click();
    const editor = card.locator(".process-settings");
    const mode = editor.locator("select");
    const save = editor.locator("ha-button");
    await mode.selectOption("heat");
    const duration = editor.getByLabel(language === "ru" ? "Длительность, с" : "Duration, s");
    const temperature = editor.getByLabel(
      language === "ru" ? "Температура, °C" : "Temperature, °C",
    );
    assert.equal(await save.getAttribute("disabled"), "");
    await duration.fill("900");
    await temperature.fill("72");
    await save.click();
    await editor.getByRole("status").waitFor({ state: "hidden" });
    await mode.selectOption("mix");
    await save.click();
    await duration.waitFor();
    assert.equal(await mode.inputValue(), "heat");
    await mode.selectOption("mix");
    await save.click();
    await page.waitForFunction(
      () =>
        window.calls.filter((call) => call.type === "brewery/batches/confirm_process").length === 3,
    );
    await editor.locator("ha-button[disabled]").waitFor({ state: "hidden" });
    await mode.selectOption("heat");
    await duration.fill("900");
    await temperature.fill("72");
    await save.click();
    await page.waitForFunction(() => {
      const writes = window.calls.filter((call) => call.type === "brewery/batches/confirm_process");
      return writes.length === 4 && writes[3].expected_revision === 8;
    });
    await editor.locator("ha-button[disabled]").waitFor({ state: "hidden" });
    await mode.selectOption("mix");
    await save.click();
    await page.waitForFunction(() => Boolean(window.fixture.reconnectExtract));
    const trace = () =>
      page.evaluate(() => ({
        reads: window.calls.filter((call) => call.type === "brewery/batches/get").length,
        writes: window.calls
          .filter((call) => call.type === "brewery/batches/confirm_process")
          .map((call) => call.expected_revision),
      }));
    const pending = await trace();
    assert.deepEqual(pending.writes, [5, 6, 7, 8, 9]);
    await page.evaluate(async () => {
      window.fixture.reconnectExtract();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await save.evaluate((node) => node.disabled), true);
    assert.equal(await mode.isDisabled(), true);
    assert.equal(await mode.inputValue(), "mix");
    assert.deepEqual(await trace(), pending);

    await page.evaluate(() => window.fixture.releaseExtract());
    await duration.waitFor();
    await editor.locator("ha-button[disabled]").waitFor({ state: "hidden" });
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    assert.deepEqual(await trace(), { reads: pending.reads + 1, writes: [5, 6, 7, 8, 9] });
    async function check() {
      assert.equal(await mode.inputValue(), "heat");
      assert.equal(await duration.inputValue(), "960");
      assert.equal(await temperature.inputValue(), "74");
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
