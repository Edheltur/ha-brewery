const assert = require("node:assert/strict");
const { visibleSelection, styleCard } = require("./batch-navigation.cjs");

module.exports = async function batchCarbonation(page, url, width, language) {
  // Each fixture navigation needs a fresh response for the asset digest checks.
  await page.route("**/*", (route) => route.continue());
  const card = page.locator("brewery-card");
  const tab = card.locator("#batch-tab-carbonation");
  const overview = card.locator("#batch-tab-overview");
  const panel = card.locator("#batch-panel-carbonation");
  const label = (key) => page.evaluate((path) => fixture.message(path), key);
  const button = async (key) => panel.getByRole("button", { name: await label(key), exact: true });
  const commands = () =>
    page.evaluate(() => calls.filter(({ type }) => type?.startsWith("brewery/carbonation/")));

  async function open(state, multiple = false) {
    const params = new URLSearchParams({ batch: state, lang: language, primingVisual: "" });
    if (multiple) params.set("carbonationActions", "");
    await page.goto(new URL("?" + params, url).href);
    await styleCard(card);
    await card.locator(".batches ha-list-item-button").first().click();
    await overview.waitFor();
    assert.equal(await card.locator("#batch-panel-overview fieldset.carbonation").count(), 0);
    assert.deepEqual(await commands(), []);
    const brewing = card.locator("#batch-tab-technology");
    await brewing.click();
    await page.keyboard.press("ArrowRight");
    await visibleSelection(page, tab, width, true);
    await panel.waitFor();
  }

  for (const stage of ["planned", "active", "cancelled"]) {
    await open(stage);
    await panel.getByText(await label("carbonation.unavailable"), { exact: true }).waitFor();
    assert.equal(await panel.locator(".batch-actions").count(), 0);
    assert.deepEqual(await commands(), []);
  }

  await open("completed");
  await panel.getByText(await label("carbonation.empty"), { exact: true }).waitFor();
  const primary = await button("carbonation.new");
  const more = await button("brew.messages.more_actions");
  assert.deepEqual(await commands(), []);
  await more.press("Enter");
  const historical = panel.locator("ha-dropdown-item");
  await historical.waitFor();
  assert.deepEqual(await commands(), []);
  await historical.press("Enter");
  const cancel = await button("carbonation.cancel");
  await cancel.waitFor();
  await primary.waitFor({ state: "detached" });
  await panel.locator("h3:focus").waitFor();
  await cancel.press("Enter");
  await more.waitFor();
  await panel.locator("ha-icon-button:focus").waitFor();
  assert.equal((await commands()).filter(({ type }) => type.endsWith("/get")).length, 1);

  await primary.press("Enter");
  const destination = panel.getByRole("textbox", {
    name: await label("carbonation.destination"),
    exact: true,
  });
  await destination.fill("KEG A");
  const before = await commands();
  const history = await page.evaluate(() => window.history.length);
  await overview.click();
  await panel.waitFor({ state: "hidden" });
  await tab.click();
  assert.equal(await destination.inputValue(), "KEG A");
  assert.deepEqual(await commands(), before);
  assert.equal(await page.evaluate(() => window.history.length), history);
  await cancel.press("Enter");
  await panel.locator(".batch-actions ha-button:focus").waitFor();

  await open("completed", true);
  const rows = panel.locator("ha-list-item-button");
  await rows.first().waitFor();
  assert.ok((await rows.count()) > 1);
  await rows
    .first()
    .getByText(await label("carbonation.status_active"), { exact: false })
    .waitFor();
  await rows
    .last()
    .getByText(await label("carbonation.status_finished"), { exact: false })
    .waitFor();
  await rows.first().click();
  await primary.waitFor({ state: "detached" });
  await (await button("carbonation.back")).click();
  await primary.waitFor();
  await rows.last().click();
  await primary.waitFor({ state: "detached" });
  await (await button("carbonation.back")).click();
  await primary.waitFor();
  console.log("batch-carbonation", width, language, "28px passed");
};
