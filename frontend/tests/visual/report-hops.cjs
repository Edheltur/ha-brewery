const assert = require("node:assert/strict");

async function open(page, url, language, dark) {
  const params = new URLSearchParams({ batch: "completed", hopReport: "", lang: language });
  if (dark) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card
    .getByRole("button", {
      name: await page.evaluate(() => fixture.message("brew.report.title")),
      exact: true,
    })
    .click();
  const section = card.locator(".report-hops");
  const button = section.locator("ha-button").getByRole("button");
  const details = section.locator("ha-expansion-panel #summary");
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
}

module.exports = {
  open,
  behavior,
  targets: {
    section: { selector: ".report-hops", properties: ["width", "font-size"] },
    doses: { selector: ".report-hops table", properties: ["width", "table-layout"] },
  },
};
