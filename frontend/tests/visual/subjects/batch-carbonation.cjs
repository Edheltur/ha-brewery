const assert = require("node:assert/strict");
const { visibleSelection } = require("./batch-navigation.cjs");

module.exports = async function batchCarbonation(page, url, width, language) {
  // Each fixture navigation needs a fresh response for the asset digest checks.
  await page.route("**/*", (route) => route.continue());
  await page.addInitScript(() => {
    const enlarged = new CSSStyleSheet();
    enlarged.replaceSync("html, brewery-card { font-size: 28px; --ha-font-size-m: 28px; }");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, enlarged];
  });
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
    if (language === "ru") params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    await card.locator(".batches ha-list-item-button").first().click();
    await overview.waitFor();
    assert.equal(await card.locator("#batch-panel-overview fieldset.carbonation").count(), 0);
    assert.deepEqual(await commands(), []);
    const brewing = card.locator("#batch-tab-technology");
    await brewing.click();
    await page.keyboard.press("ArrowRight");
    await visibleSelection(page, card.locator("#batch-tab-fermentation"), width, true);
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
  const history = await page.evaluate(() => window.history.length);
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
  await destination.fill("Cornelius A · long portion name for wrap and focus checks");
  const calendar = panel.locator('[data-form-field="started"] input[type="datetime-local"]');
  assert.equal(await calendar.getAttribute("step"), "1");
  const panelBox = await panel.boundingBox();
  for (const control of [destination, calendar]) {
    const box = await control.boundingBox();
    assert.ok(box.width > 0 && box.height > 0);
    assert.ok(box.x >= panelBox.x && box.x + box.width <= panelBox.x + panelBox.width + 1);
  }
  const appearance = await label("carbonation.destination");
  assert.ok(
    await panel
      .locator("ha-input")
      .evaluateAll(
        (controls, name) =>
          controls.some((control) => control.label === name && control.appearance === "material"),
        appearance,
      ),
  );
  const before = await commands();
  await overview.click();
  await panel.waitFor({ state: "hidden" });
  await tab.click();
  await primary.waitFor();
  assert.equal(await destination.count(), 0);
  assert.deepEqual(await commands(), before);
  assert.equal(await page.evaluate(() => window.history.length), history + 1);
  await primary.press("Enter");
  await destination.waitFor();
  assert.equal(await destination.inputValue(), "");
  await page.evaluate(() => registerPrimingControls());
  async function chooseMethod(value) {
    const control = panel.locator(".fields > ha-selector").first().locator("ha-select");
    await control.locator("ha-picker-field").getByRole("button").click();
    const option = await control.evaluate(
      (node, value) => node.options.find((item) => item.value === value).label,
      value,
    );
    const item = control.getByRole("menuitem", { name: option, exact: true });
    await item.click();
    await item.waitFor({ state: "hidden" });
  }
  await page.evaluate(() => fixture.holdPrimingPreview());
  await chooseMethod("priming");
  await page.waitForFunction(() =>
    calls.some(({ type }) => type === "brewery/carbonation/priming_preview"),
  );
  assert.deepEqual(
    (await commands()).map(({ type }) => type),
    ["brewery/carbonation/get", "brewery/carbonation/priming_preview"],
  );
  const volume = panel.locator(".paired-fields .decimal").first();
  const amount = volume.getByRole("textbox");
  await amount.focus();
  const heldBox = await volume.boundingBox();
  await page.waitForTimeout(550);
  assert.deepEqual(await volume.boundingBox(), heldBox);
  assert.equal(await amount.evaluate((input) => input.matches(":focus")), true);
  await cancel.press("Enter");
  await primary.press("Enter");
  await destination.fill("KEG B");
  await chooseMethod("priming");
  const missing = panel.getByText(await label("carbonation.priming_missing_inputs"), {
    exact: true,
  });
  await missing.waitFor();
  await page.evaluate(async () => {
    fixture.releasePrimingPreview({ model: "priming-v1", mass_g: 123, residual_vols: 0.8 });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await destination.inputValue(), "KEG B");
  assert.ok(await missing.isVisible());
  assert.doesNotMatch(await panel.innerText(), /123\s*(?:g|г)(?=$|[\s·])/u);
  assert.deepEqual(
    (await commands()).map(({ type }) => type),
    [
      "brewery/carbonation/get",
      "brewery/carbonation/priming_preview",
      "brewery/carbonation/priming_preview",
    ],
  );
  await amount.fill("15");
  assert.equal(await amount.inputValue(), "15");
  await amount.fill("");
  assert.equal(await amount.inputValue(), "");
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
  await card.locator(".navigation ha-button").first().click();
  await primary.waitFor();
  await rows.last().click();
  await primary.waitFor({ state: "detached" });
  await card.locator(".navigation ha-button").first().click();
  await primary.waitFor();
  const strip = card.locator(".batch-tabs .nav");
  const restoredHistory = await page.evaluate(() => window.history.length);
  const scrollLeft = () => strip.evaluate((node) => node.scrollLeft);
  await card.evaluate((node) => {
    const parent = node.parentElement;
    node.remove();
    parent.append(node);
  });
  await panel.waitFor();
  await visibleSelection(page, tab, width);
  await page.reload();
  await panel.waitFor();
  await visibleSelection(page, tab, width);
  assert.equal(await tab.evaluate((node) => node.tabIndex), 0);
  assert.equal(await card.locator(".batch-tabs [part~=scroll-button]").count(), 0);
  assert.equal(await page.evaluate(() => window.history.length), restoredHistory);
  await rows.first().waitFor();
  await page.waitForFunction(() => calls.some(({ type }) => type === "brewery/carbonation/get"));
  const beforeTouch = await commands();

  await strip.scrollIntoViewIfNeeded();
  const box = await strip.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  async function swipeTowardStart() {
    const origin = box.x + box.width * 0.2;
    const y = box.y + box.height / 2;
    const send = (type, x) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: type === "touchEnd" ? [] : [{ x, y }],
      });
    await send("touchStart", origin);
    for (let distance = 20; distance <= box.width * 0.6; distance += 20) {
      await send("touchMove", origin + distance);
      await page.waitForTimeout(20);
    }
    await send("touchEnd");
  }
  try {
    const before = await scrollLeft();
    assert.ok(before > 0);
    await swipeTowardStart();
    await page.waitForFunction(({ node, before }) => node.scrollLeft < before - 30, {
      node: await strip.elementHandle(),
      before,
    });
    assert.equal(await tab.getAttribute("aria-selected"), "true");
    assert.ok(await panel.isVisible());
    await tab.press("End");
    await visibleSelection(page, tab, width, true);
  } finally {
    await cdp.detach();
  }
  assert.equal(await page.evaluate(() => window.history.length), restoredHistory);
  assert.deepEqual(await commands(), beforeTouch);
  console.log("batch-carbonation", width, language, "28px passed");
};
