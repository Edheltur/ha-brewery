const assert = require("node:assert/strict");

async function open(page, url, language, dark) {
  const params = new URLSearchParams({
    batch: "planned",
    hopRange: "",
    nativeControlFont: "",
    lang: language,
  });
  if (dark) params.set("dark", "");
  params.set("refreshHopBasis", "");
  const unknown = (await page.evaluate(() => innerWidth)) < 400;
  if (unknown) params.set("unknownRangeF", "");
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
  const countPreviews = () =>
    page.evaluate(
      () => window.calls.filter(({ type }) => type.endsWith("/preview_hop_calculation")).length,
    );
  const initialPreviews = await countPreviews();
  async function updateSensors() {
    await page.evaluate(async () => {
      for (let index = 0; index < 3; index++) {
        window.fixture.updateHopHass(index);
        await new Promise((resolve) => setTimeout(resolve, 210));
      }
    });
  }
  await updateSensors();
  assert.equal(await range.isDisabled(), true);
  await page.evaluate(() => window.fixture.finishRange());
  await result.waitFor();
  const conditional = card.getByText(
    ru ? /Условный диапазон:.*9\/9.*F=1/ : /Conditional range:.*9\/9.*F=1/,
  );
  const labelColumn = conditional.locator("..");
  await conditional.waitFor();
  const lines = await labelColumn.locator("p").allTextContents();
  assert.ok(
    lines.findIndex((line) => line.includes("36")) <
      lines.findIndex((line) => line.includes("F=1")),
  );
  assert.ok(
    lines.findIndex((line) => line.includes("F=1")) <
      lines.findIndex((line) =>
        line.includes(ru ? "Прогноз на выбранном сырье" : "Forecast with selected hops"),
      ),
  );
  assert.match(lines.at(-1), unknown ? (ru ? /данн/i : /input/i) : /22[.,]8/);
  assert.equal(await expandedCalls(), 1);
  const fore = card.locator(".forecasts");
  assert.ok(await fore.evaluate((node) => node.scrollWidth <= node.clientWidth));

  const basis = card.locator(".calculation ha-expansion-panel");
  const heading = basis.locator("[part=summary]");
  const requests = () => page.evaluate(() => window.calls.length);
  const before = await requests();
  await heading.and(card.locator('[aria-expanded="false"]')).waitFor();
  await heading.press("Enter");
  await heading.and(card.locator('[aria-expanded="true"]')).waitFor();
  await heading.press("Enter");
  await heading.and(card.locator('[aria-expanded="false"]')).waitFor();
  assert.equal(await heading.evaluate((node) => node.getRootNode().activeElement === node), true);
  assert.equal(await requests(), before);
  const geometry = () =>
    fore.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height, scroll: window.scrollY };
    });
  const stableGeometry = await geometry();
  await updateSensors();
  assert.deepEqual(await geometry(), stableGeometry);
  assert.equal(await countPreviews(), initialPreviews);
  assert.equal(await heading.evaluate((node) => node.getRootNode().activeElement === node), true);
  await result.waitFor();

  async function save() {
    await card.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true }).click();
    await edit.waitFor();
    await edit.and(card.locator(":focus-within")).waitFor();
    await card.locator("#batch-tab-overview").click();
    await result.waitFor();
    assert.match(await result.innerText(), ru ? /Неполный охват/ : /Partial coverage/);
    assert.equal(await expandedCalls(), 1);

    await card.locator("#batch-tab-technology").click();
    await edit.click();
    await heading.and(card.locator('[aria-expanded="false"]')).waitFor();
    await heading.press("Enter");
    await heading.and(card.locator('[aria-expanded="true"]')).waitFor();
    await basis.getByText(/^smph-1/).waitFor();
    const previews = await countPreviews();
    await card.locator(".editor .dose ha-checkbox").getByRole("checkbox").press("Space");
    await heading.focus();
    await page.waitForFunction(() => Boolean(window.fixture.finishBasisPreview));
    await basis.getByText(/^smph-1/).waitFor({ state: "detached" });
    assert.equal(
      await heading.evaluate(
        (node) => node.isConnected && node.getRootNode().activeElement === node,
      ),
      true,
    );
    await page.evaluate(() => window.fixture.finishBasisPreview());
    await basis.getByText(/^smph-refresh/).waitFor();
    assert.equal(await heading.getAttribute("aria-expanded"), "true");
    assert.equal(
      await heading.evaluate(
        (node) => node.isConnected && node.getRootNode().activeElement === node,
      ),
      true,
    );
    assert.equal(await countPreviews(), previews + 1);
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
