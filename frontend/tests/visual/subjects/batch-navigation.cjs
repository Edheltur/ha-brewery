const assert = require("node:assert/strict");

module.exports = async function batchNavigation(page, url, width, language) {
  const params = new URLSearchParams({
    batch: "planned",
    blockers: "",
    spacingStart: "",
    lang: language,
  });
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.evaluate((node) => {
    document.documentElement.style.fontSize = node.style.fontSize = "28px";
    node.style.setProperty("--ha-font-size-m", "28px");
  });
  await card.locator(".batches ha-list-item-button").click();
  const tabs = card.locator(".batch-tabs ha-tab-group-tab");
  const overview = tabs.nth(0);
  const ingredients = tabs.nth(1);
  const brewing = tabs.nth(2);
  const primary = card.locator("#batch-panel-technology .batch-actions > ha-button");
  await overview.waitFor();
  assert.deepEqual(await tabs.evaluateAll((nodes) => nodes.map((node) => node.panel)), [
    "overview",
    "ingredients",
    "technology",
  ]);
  assert.equal(await overview.getAttribute("aria-selected"), "true");
  assert.ok(await primary.isHidden());
  const actions = card.locator("#batch-panel-overview .batch-actions");
  assert.equal(await actions.locator("> ha-button").count(), 0);
  const requests = await page.evaluate(() => window.calls.length);
  const history = await page.evaluate(() => window.history.length);
  await overview.click();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(
    (node) => node.matches(":focus") && node.getAttribute("aria-selected") === "true",
    await ingredients.elementHandle(),
  );
  await page.keyboard.press("ArrowRight");
  await primary.waitFor();
  await page.waitForFunction(
    ({ node, width }) => {
      const rect = node.getBoundingClientRect();
      const nav = node.parentElement.shadowRoot.querySelector(".nav").getBoundingClientRect();
      const card = node.getRootNode().host;
      return (
        node.matches(":focus") &&
        node.getAttribute("aria-selected") === "true" &&
        rect.left >= nav.left - 1 &&
        rect.right <= nav.right + 1 &&
        card.getBoundingClientRect().width === width &&
        card.scrollWidth <= card.clientWidth + 1
      );
    },
    { node: await brewing.elementHandle(), width },
  );
  for (const tab of await tabs.all()) {
    assert.equal(
      await tab.evaluate(
        (node) => getComputedStyle(node.shadowRoot.querySelector('[part~="base"]')).whiteSpace,
      ),
      "nowrap",
    );
  }
  assert.equal(await page.evaluate(() => window.calls.length), requests);
  assert.equal(await page.evaluate(() => window.history.length), history);
  await primary.getByRole("button").press("Enter");
  const cancel = card.locator("form").getByRole("button", {
    name: language === "ru" ? "Отмена" : "Cancel",
    exact: true,
  });
  await cancel.press("Enter");
  await primary.waitFor();
  assert.ok(await primary.evaluate((node) => node.matches(":focus")));
  assert.equal(await page.evaluate(() => window.calls.length), requests);
};
