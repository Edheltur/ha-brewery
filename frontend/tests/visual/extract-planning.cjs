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
    const mode = editor.locator("ha-radio-group");
    const chooseMode = (value) => mode.locator(`ha-radio-option[value="${value}"]`).click();
    const modeValue = () => mode.evaluate((node) => node.value);
    const save = editor.locator("fieldset > ha-button").first();
    await chooseMode("heat");
    const duration = editor.locator("ha-input input").nth(0);
    const temperature = editor.locator("ha-input input").nth(1);
    const processWrites = () =>
      page.evaluate(() =>
        window.calls.filter((call) => call.type === "brewery/batches/confirm_process"),
      );
    for (const invalid of ["", "0", "900,5", "invalid"]) {
      await duration.fill(invalid);
      await temperature.fill("72,5");
      assert.equal(await save.evaluate((node) => node.disabled), true);
    }
    assert.deepEqual(await processWrites(), []);
    await editor
      .getByRole("button", {
        name: language === "ru" ? "Отмена" : "Cancel",
        exact: true,
      })
      .press("Enter");
    assert.equal(await modeValue(), "mix");
    await duration.waitFor({ state: "hidden" });
    assert.deepEqual(await processWrites(), []);
    await chooseMode("heat");
    await duration.fill("900");
    await temperature.fill("invalid");
    assert.equal(await save.evaluate((node) => node.disabled), true);
    await temperature.fill("72,5");
    await save.click();
    await editor.getByRole("status").waitFor({ state: "hidden" });
    assert.deepEqual(await processWrites(), [
      {
        type: "brewery/batches/confirm_process",
        batch_id: "batch-1",
        expected_revision: 5,
        expected_recipe_revision: 1,
        mode: "heat",
        duration_seconds: 900,
        temperature_c: 72.5,
      },
    ]);
    await chooseMode("mix");
    await save.click();
    await duration.waitFor();
    assert.equal(await modeValue(), "heat");
    assert.equal(await temperature.inputValue(), language === "ru" ? "72,5" : "72.5");
    await chooseMode("boil");
    await duration.fill("601");
    await save.click();
    await page.waitForFunction(
      () =>
        window.calls.filter((call) => call.type === "brewery/batches/confirm_process").length === 3,
    );
    await save.and(editor.locator("ha-button[disabled]")).waitFor({ state: "hidden" });
    const boil = (await processWrites()).at(-1);
    assert.deepEqual(
      [boil.mode, boil.duration_seconds, boil.temperature_c],
      ["boil", 601, undefined],
    );
    await chooseMode("heat");
    await duration.fill("900");
    await temperature.fill("72");
    await save.click();
    await page.waitForFunction(() => {
      const writes = window.calls.filter((call) => call.type === "brewery/batches/confirm_process");
      return writes.length === 4 && writes[3].expected_revision === 8;
    });
    await save.and(editor.locator("ha-button[disabled]")).waitFor({ state: "hidden" });
    await chooseMode("mix");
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
    assert.equal(await mode.evaluate((node) => node.disabled), true);
    assert.equal(await modeValue(), "mix");
    assert.deepEqual(await trace(), pending);

    await page.evaluate(() => window.fixture.releaseExtract());
    await duration.waitFor();
    await save.and(editor.locator("ha-button[disabled]")).waitFor({ state: "hidden" });
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    assert.deepEqual(await trace(), { reads: pending.reads + 1, writes: [5, 6, 7, 8, 9] });
    async function check() {
      assert.equal(await modeValue(), "heat");
      assert.equal(await duration.inputValue(), "960");
      assert.equal(await temperature.inputValue(), "74");
      assert.ok(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      for (const control of [mode, ...(await editor.locator("ha-input").all())]) {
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
