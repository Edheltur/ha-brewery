const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark) {
    const params = new URLSearchParams({
      batch: "planned",
      lang: language,
      meadPlanning: "",
      nativeControlFont: "",
    });
    if (dark) params.set("dark", "");
    async function openBatch(target, query) {
      await target.goto(new URL("?" + query, url).href);
      const card = target.locator("brewery-card");
      await card.locator(".batches ha-list-item-button").first().click();
      await card.locator("#batch-tab-technology").click();
      return card;
    }
    const startButton = (card) =>
      card.getByRole("button", {
        name: language === "ru" ? "Начать варку" : "Start brew",
        exact: true,
      });
    async function verifyBlocked(card, code, reason) {
      const message = card.locator(`[data-code="ui.planning.juice_base_${code}"]`);
      await message.waitFor();
      assert.equal(
        (await message.locator(":scope > span[aria-hidden=true]").innerText()).trim(),
        reason,
      );
      assert.equal(
        await startButton(card).evaluate((button) => button.disabled),
        true,
        `Start must be disabled when juice base is ${code}`,
      );
    }
    // Both fixture loads must go to the server for the HTTP evidence.
    await page.route("**/*", (route) => route.continue());
    const missing = new URLSearchParams(params);
    missing.set("missingJuice", "");
    await verifyBlocked(
      await openBatch(page, missing),
      "missing",
      language === "ru"
        ? "Укажите положительный объём сока в рецепте или запланируйте основную воду"
        : "Specify a positive juice volume in the recipe or plan main water",
    );
    const card = await openBatch(page, params);
    const start = startButton(card);
    await verifyBlocked(
      card,
      "confirmation_required",
      language === "ru"
        ? "Подтвердите сок как жидкую основу перед стартом"
        : "Confirm juice as the liquid base before starting",
    );
    await card.locator("#batch-tab-technology").click();
    const editor = card.locator(".process-settings");
    const mode = editor.locator("ha-radio-group");
    const chooseMode = (value) => mode.locator(`ha-radio-option[value="${value}"]`).click();
    const modeValue = () => mode.evaluate((node) => node.value);
    const juice = editor.getByText(
      language === "ru" ? "Подтвердить сок как жидкую основу" : "Confirm juice as the liquid base",
      { exact: true },
    );
    await juice.waitFor();
    assert.equal(await modeValue(), "mix");
    assert.ok(
      await juice.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && bounds.height > 0;
      }),
    );
    await chooseMode("heat");
    assert.equal(await juice.evaluate((node) => node.closest("ha-button").disabled), true);
    const duration = editor.locator("ha-input input").nth(0);
    const temperature = editor.locator("ha-input input").nth(1);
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
    await start.waitFor();
    assert.equal(await start.evaluate((button) => button.disabled), false);
    await card
      .locator('[data-code="ui.planning.juice_base_confirmation_required"]')
      .waitFor({ state: "hidden" });
    await card.locator("#batch-tab-technology").click();
    async function check() {
      assert.equal(await modeValue(), "heat");
      assert.equal(await duration.inputValue(), "900");
      assert.equal(await temperature.inputValue(), "72");
      assert.ok(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      for (const control of [mode, ...(await editor.locator("ha-input").all())]) {
        assert.ok((await control.boundingBox()).height >= 44);
        assert.ok(
          await control.evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 20),
        );
      }
    }
    for (const field of [duration, temperature]) {
      assert.ok(await field.evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 20));
    }
    await check();
    return { card, check };
  },
  targets: { editor: { selector: ".process-settings", properties: ["width"] } },
};
