const assert = require("node:assert/strict");

async function open(page, url, language, dark) {
  const params = new URLSearchParams({ batch: "planned", hopRange: "", lang: language });
  if (dark) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  const ru = language === "ru";
  const edit = card.getByRole("button", { name: ru ? "Настроить охмеление" : "Edit hop plan" });
  await edit.click();
  const range = card.getByRole("button", {
    name: ru ? "Рассчитать диапазон IBU" : "Calculate IBU range",
  });
  const result = card
    .getByText(ru ? /По сценариям сырья:.*3\/27/ : /Raw material scenarios:.*3\/27/)
    .filter({ visible: true });
  const expandedCalls = () =>
    page.evaluate(
      () => window.calls.filter((call) => call.type.endsWith("/range_hop_calculation")).length,
    );
  assert.equal(await expandedCalls(), 0);
  await range.click();
  await card
    .getByText(ru ? "Расчёт диапазона сценариев…" : "Calculating scenario range…")
    .waitFor();
  assert.equal(await range.isDisabled(), true);
  await page.evaluate(() => window.fixture.finishRange());
  await result.waitFor();
  assert.equal(await expandedCalls(), 1);
  const fore = card.locator(".forecasts");
  assert.ok(await fore.evaluate((node) => node.scrollWidth <= node.clientWidth));

  async function save() {
    await card.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true }).click();
    await edit.waitFor();
    await edit.and(card.locator(":focus-within")).waitFor();
    await card.locator("#batch-tab-overview").click();
    await result.waitFor();
    assert.match(await result.innerText(), ru ? /Неполный охват/ : /Partial coverage/);
    assert.equal(await expandedCalls(), 1);
  }

  return { card, check: () => result.waitFor(), save };
}

module.exports = {
  open,
  targets: {
    calculation: { selector: ".calculation", properties: ["width", "font-size"] },
    forecasts: { selector: ".forecasts", properties: ["width", "grid-template-columns"] },
  },
};
