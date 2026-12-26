const assert = require("node:assert/strict");

async function open(page, url, language, dark, calendar = false) {
  const params = new URLSearchParams({ batch: "completed", hopReport: "", lang: language });
  if (dark) params.set("dark", "");
  if (calendar) params.set("hopCalendar", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").first().click();
  await card
    .getByRole("button", {
      name: await page.evaluate(() => fixture.message("brew.report.title")),
      exact: true,
    })
    .click();
  const section = card.locator(".report-hops");
  const button = section.locator("ha-button").getByRole("button");
  const details = section.locator("ha-expansion-panel #summary");
  if (calendar) {
    await details.click();
    const forecasts = section.locator(".fermenter-forecast");
    async function check() {
      assert.deepEqual(
        (await forecasts.locator("dd").allTextContents()).map((value) =>
          parseFloat(value.replace(",", ".")),
        ),
        [28.1, 24.7, 22.8],
      );
      assert.equal(await forecasts.count(), 3);
      assert.ok(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    }
    await forecasts.first().waitFor();
    return { card, check };
  }
  await button.waitFor();
  async function check() {
    assert.equal(await button.isEnabled(), true);
    assert.deepEqual(await section.locator("tbody tr td:last-child").allTextContents(), [
      language === "ru" ? "0 г" : "0 g",
      "—",
    ]);
    assert.ok(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  }
  return { card, section, button, details, check };
}

async function behavior(page, state) {
  const { button, details, section, check } = state;
  await check();
  await details.click();
  const detailsHeader = await details.elementHandle();
  await button.click();
  await page.waitForFunction(() => typeof fixture.finishFactualIbu === "function");
  assert.equal(await section.locator("ha-button").evaluate((node) => node.loading), true);
  await details.evaluate((node) => node.focus({ preventScroll: true }));
  const before = await page.evaluate(() => {
    window.scrollTo(0, Math.min(window.scrollY, 180));
    return window.scrollY;
  });
  await page.evaluate(() => fixture.finishFactualIbu());
  await button.waitFor({ state: "detached" });
  await page.waitForFunction(() =>
    document
      .querySelector("brewery-card")
      .shadowRoot.querySelector(".report-hops > dl dd:last-child")
      .textContent.includes("0"),
  );
  const forecasts = section.locator(".fermenter-forecast");
  await forecasts.first().waitFor();
  assert.deepEqual(await forecasts.locator("strong").allTextContents(), [
    "Cornelius A",
    "Cornelius B",
    "Legacy",
  ]);
  assert.equal(await forecasts.nth(0).locator("dd").count(), 2);
  assert.match(await forecasts.nth(0).locator("dd").first().innerText(), /28[,.]1/);
  assert.equal(await forecasts.nth(1).locator("dd").count(), 1);
  assert.match(await forecasts.nth(1).locator("dt").innerText(), /105/);
  assert.equal(await forecasts.nth(2).locator("dd").count(), 0);
  assert.ok(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  assert.equal(
    await detailsHeader.evaluate((node) => node === node.getRootNode().activeElement),
    true,
  );
  assert.equal(await section.locator("ha-expansion-panel").evaluate((node) => node.expanded), true);
  assert.ok(Math.abs((await page.evaluate(() => window.scrollY)) - before) <= 1);
  assert.deepEqual(
    await page.evaluate(() =>
      calls.filter(({ type }) => type === "brewery/brews/calculate_factual_ibu"),
    ),
    [{ type: "brewery/brews/calculate_factual_ibu", batch_id: "batch-1", expected_revision: 5 }],
  );
  await page.evaluate(() =>
    fixture.refreshFermenters([{ id: "first", name: "Cornelius A", today_ibu: 22.8 }]),
  );
  await forecasts.nth(1).waitFor({ state: "detached" });
  assert.equal(await forecasts.first().locator("dd").count(), 1);
  assert.match(await forecasts.first().locator("dd").innerText(), /22[,.]8/);
  await details.click();
  assert.equal(
    await section.locator("ha-expansion-panel").evaluate((node) => node.expanded),
    false,
  );
  await details.click();
  assert.match(await forecasts.first().locator("dd").innerText(), /22[,.]8/);
  await state.card.locator(".navigation ha-button").first().click();
  await state.card.locator(".navigation ha-button").first().click();
  await state.card.locator(".batches ha-list-item-button").nth(1).click();
  await state.card
    .getByRole("button", {
      name: await page.evaluate(() => fixture.message("brew.report.title")),
      exact: true,
    })
    .click();
  await details.click();
  await forecasts.getByText("Other fermenter", { exact: true }).waitFor();
  assert.deepEqual(await forecasts.locator("strong").allTextContents(), ["Other fermenter"]);
  assert.equal(await forecasts.locator("dd").count(), 0);
}

module.exports = {
  open,
  behavior,
  targets: {
    section: { selector: ".report-hops", properties: ["width", "font-size"] },
    doses: { selector: ".report-hops table", properties: ["width", "table-layout"] },
  },
};

module.exports.calendar = {
  open: (page, url, language, dark) => open(page, url, language, dark, true),
  targets: {
    section: { selector: ".report-hops", properties: ["width", "font-size"] },
    first: { selector: ".fermenter-forecast:first-of-type", properties: ["width", "font-size"] },
  },
};
