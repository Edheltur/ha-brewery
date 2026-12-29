const assert = require("node:assert/strict");

async function visibleSelection(page, tab, width, focused = false) {
  await page.waitForFunction(
    ({ node, width, focused }) => {
      const base = node.shadowRoot?.querySelector('[part~="base"]');
      const nav = node.parentElement.shadowRoot?.querySelector(".nav");
      if (!base || !nav || node.getAttribute("aria-selected") !== "true") return false;
      const label = [...node.childNodes].find(
        (child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim(),
      );
      if (!label) return false;
      const range = document.createRange();
      range.setStart(label, label.textContent.search(/\S/));
      range.setEnd(label, label.textContent.trimEnd().length);
      const text = range.getBoundingClientRect();
      const bounds = base.getBoundingClientRect();
      const band = nav.getBoundingClientRect();
      const card = node.getRootNode().host;
      const style = getComputedStyle(base);
      return (
        (!focused || node.matches(":focus")) &&
        style.fontSize === "28px" &&
        style.whiteSpace === "nowrap" &&
        range.getClientRects().length === 1 &&
        text.width > 0 &&
        text.left >= bounds.left - 1 &&
        text.right <= bounds.right + 1 &&
        text.top >= bounds.top - 1 &&
        text.bottom <= bounds.bottom + 1 &&
        bounds.left >= band.left - 1 &&
        bounds.right <= band.right + 1 &&
        card.getBoundingClientRect().width === width &&
        card.scrollWidth <= card.clientWidth + 1
      );
    },
    { node: await tab.elementHandle(), width, focused },
  );
}

async function styleCard(card) {
  await card.evaluate((node) => {
    document.documentElement.style.fontSize = node.style.fontSize = "28px";
    node.style.setProperty("--ha-font-size-m", "28px");
  });
}

async function checkReportReturn(page, url, width, language) {
  await page.setViewportSize({ width: width + 24, height: 540 });
  await page.goto(
    new URL("?" + new URLSearchParams({ batch: "completed", hopReport: "", lang: language }), url)
      .href,
  );
  const card = page.locator("brewery-card");
  await styleCard(card);
  await card.locator(".batches ha-list-item-button").first().click();
  const brewing = card.locator("#batch-tab-technology");
  const overview = card.locator("#batch-tab-overview");
  const brewingPanel = card.locator("#batch-panel-technology");
  const openReport = brewingPanel.locator(".batch-actions > ha-button").getByRole("button");
  const report = card.locator(".report");
  await brewing.click();
  await openReport.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => window.scrollY > 0);
  const scroll = await page.evaluate(() => window.scrollY);
  await openReport.click();
  await report.waitFor();
  await card.locator(".navigation > ha-button").first().getByRole("button").click();
  await brewingPanel.waitFor();
  await page.waitForFunction((previous) => Math.abs(window.scrollY - previous) <= 1, scroll);
  // Reveal the tab strip vertically, without focusing or horizontally scrolling any tab.
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await visibleSelection(page, brewing, width);

  await openReport.click();
  await report.waitFor();
  const history = await page.evaluate(() => window.history.length);
  const details = language === "ru" ? "Детали партии" : "Batch details";
  await card.getByRole("button", { name: details, exact: true }).click();
  await visibleSelection(page, overview, width);
  await page.waitForFunction(() => window.scrollY === 0);
  assert.equal(
    await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return window.scrollY;
    }),
    0,
  );
  assert.equal(await page.evaluate(() => window.history.length), history);
  assert.ok(await brewingPanel.isHidden());
}

module.exports = async function batchNavigation(page, url, width, language) {
  await page.route("**/*", (route) => route.continue());
  const params = new URLSearchParams({
    batch: "planned",
    blockers: "",
    spacingStart: "",
    batchNavigation: "",
    lang: language,
  });
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await styleCard(card);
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
    "carbonation",
  ]);
  await visibleSelection(page, overview, width);
  assert.ok(await primary.isHidden());
  const actions = card.locator("#batch-panel-overview .batch-actions");
  assert.equal(await actions.locator("> ha-button").count(), 0);
  const requests = await page.evaluate(() => window.calls.length);
  const history = await page.evaluate(() => window.history.length);
  await overview.click();
  await page.keyboard.press("ArrowRight");
  await visibleSelection(page, ingredients, width, true);
  await page.keyboard.press("ArrowRight");
  await primary.waitFor();
  await visibleSelection(page, brewing, width, true);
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
  await primary.getByRole("button").press("Enter");
  await cancel.waitFor();
  await overview.click();
  assert.ok(await cancel.isHidden());
  await card.evaluate((node) => {
    const parent = node.parentElement;
    node.remove();
    parent.append(node);
  });
  await cancel.waitFor();
  await visibleSelection(page, brewing, width);
  await cancel.press("Enter");
  assert.ok(await primary.evaluate((node) => node.matches(":focus")));
  await page.reload();
  await primary.waitFor();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await visibleSelection(page, brewing, width);
  await checkReportReturn(page, url, width, language);
};

module.exports.visibleSelection = visibleSelection;
module.exports.styleCard = styleCard;
