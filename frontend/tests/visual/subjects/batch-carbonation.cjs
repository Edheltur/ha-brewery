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

  async function verifyPair(pair, fields) {
    assert.equal(await pair.locator(".decimal").count(), fields.length);
    for (const [index, [key, expectedUnit, reading]] of fields.entries()) {
      const field = pair.locator(".decimal").nth(index);
      const control = field.getByRole("textbox", {
        name: (await label("carbonation." + key)).replace(/, (L|л|vols|bar|бар|°C)$/i, ""),
        exact: true,
      });
      await control.fill(reading);
      assert.equal(await control.inputValue(), reading);
      assert.equal(await control.evaluate((input) => getComputedStyle(input).fontSize), "28px");
      assert.ok(
        await field.evaluate((node, unit) => {
          const input = node.querySelector("ha-input");
          const heading = node.querySelector(":scope > .heading");
          const units = [...node.querySelectorAll(".unit")].filter(
            (part) => part.getClientRects().length,
          );
          const label = input.getAttribute("accessible-label");
          const visualLabels =
            Number(Boolean(input.label)) +
            Number(heading?.firstElementChild?.textContent.trim() === label);
          const wa = input.shadowRoot.querySelector("wa-input");
          const base = wa.shadowRoot.querySelector('[part~="base"]');
          const reading = wa.shadowRoot.querySelector("input");
          const value = getComputedStyle(reading);
          const canvas = document.createElement("canvas").getContext("2d");
          canvas.font = value.font;
          const readingWidth =
            reading.clientWidth - parseFloat(value.paddingLeft) - parseFloat(value.paddingRight);
          const bounds = node.getBoundingClientRect();
          const rect = reading.getBoundingClientRect();
          const contour = getComputedStyle(base);
          return (
            node.classList.contains("material") &&
            input.appearance === "material" &&
            visualLabels === 1 &&
            units.length === 1 &&
            units[0].textContent.trim() === unit &&
            parseFloat(contour.borderLeftWidth) === 0 &&
            parseFloat(contour.borderRightWidth) === 0 &&
            canvas.measureText(reading.value).width <= readingWidth + 1 &&
            rect.left >= bounds.left - 1 &&
            rect.right <= bounds.right + 1
          );
        }, expectedUnit),
      );
    }
  }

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
  await verifyPair(panel.locator("form .paired-fields").last(), [
    ["final_pressure", await label("carbonation.unit_bar"), "1.234567890"],
    ["final_temperature", "°C", "20.123456789"],
  ]);
  await cancel.press("Enter");
  await more.waitFor();
  await panel.locator("ha-icon-button:focus").waitFor();
  assert.equal((await commands()).filter(({ type }) => type.endsWith("/get")).length, 1);

  const choices = {
    forced: ["forced", "mdi:gas-cylinder"],
    spunding: ["spunding_method", "mdi:gauge"],
    priming: ["priming", "mdi:bottle-soda-classic-outline"],
    continuous: ["process_continuous"],
    periodic: ["process_periodic"],
  };
  const checkChoices = async (keys) => {
    const list = panel.locator("ha-list-base:has([data-choice])");
    await list.waitFor();
    assert.equal(await list.getByRole("listitem").count(), keys.length);
    assert.equal(await list.getByRole("button").count(), keys.length);
    assert.equal(await list.locator('[data-choice][tabindex="0"]').count(), 1);
    for (const key of keys) {
      const [name, mdi] = choices[key];
      const title = await label(`carbonation.${name}`);
      const supportingText = await label(`carbonation.choose_${key}_hint`);
      const row = list.getByRole("listitem", { name: title, exact: true });
      assert.equal(await row.count(), 1);
      assert.equal(await row.getAttribute("data-choice"), key);
      assert.equal(
        await row
          .getByRole("button", {
            name: `${title} ${supportingText}`,
            exact: true,
          })
          .count(),
        1,
      );
      if (mdi) {
        const icon = row.locator("ha-icon[slot=start]");
        await page.waitForFunction(
          (node) => Boolean(node.shadowRoot?.querySelector("ha-svg-icon")?.path),
          await icon.elementHandle(),
        );
        assert.deepEqual(
          await icon.evaluate((node) => [
            node.icon,
            node.tabIndex,
            node.getAttribute("aria-hidden"),
          ]),
          [mdi, -1, "true"],
        );
      } else {
        assert.equal(await row.locator("ha-icon[slot=start]").count(), 0);
      }
      const hint = row.locator('[slot="supporting-text"]');
      assert.equal(await hint.innerText(), supportingText);
      assert.ok(
        await row.evaluate((node) => {
          const root = node.shadowRoot;
          const tabbable = [...root.querySelectorAll("button, a[href], [tabindex]")].filter(
            (item) => item.tabIndex >= 0 && !item.disabled && item.getClientRects().length,
          );
          const box = node.getBoundingClientRect();
          const textFits = [
            ...node.querySelectorAll('[slot="headline"], [slot="supporting-text"]'),
          ].every((text) => {
            const range = document.createRange();
            range.selectNodeContents(text);
            const rects = [...range.getClientRects()];
            return (
              rects.length > 0 &&
              rects.every(
                (rect) =>
                  rect.left >= box.left - 1 &&
                  rect.right <= box.right + 1 &&
                  rect.top >= box.top - 1 &&
                  rect.bottom <= box.bottom + 1,
              )
            );
          });
          return tabbable.length === 0 && node.scrollWidth <= node.clientWidth + 1 && textFits;
        }),
        key,
      );
    }
  };
  const choose = async (choice) => {
    const row = panel.getByRole("listitem", {
      name: await label(`carbonation.${choices[choice][0]}`),
      exact: true,
    });
    await row.press("Enter");
  };
  const back = card.locator(".navigation ha-button").first();
  const prepareForced = async () => {
    await choose("forced");
    await choose("continuous");
  };
  const cancelPriming = async () => {
    await cancel.press("Enter");
    await panel.locator('[data-choice="priming"]').waitFor();
    await back.click();
    await primary.waitFor();
  };
  await primary.press("Enter");
  await checkChoices(["forced", "spunding", "priming"]);
  const selectionHeading = panel.locator("h4");
  await selectionHeading.focus();
  await page.keyboard.press("Tab");
  await panel.locator('[data-choice="forced"]:focus').waitFor();
  await page.keyboard.press("Enter");
  await checkChoices(["continuous", "periodic"]);
  await selectionHeading.focus();
  await page.keyboard.press("Tab");
  await panel.locator('[data-choice="continuous"]:focus').waitFor();
  await back.click();
  const forcedChoice = panel.locator('[data-choice="forced"]');
  await forcedChoice.and(panel.locator(":focus-within")).waitFor();
  await choose("forced");
  await choose("continuous");
  await back.click();
  const continuousChoice = panel.locator('[data-choice="continuous"]');
  await continuousChoice.and(panel.locator(":focus-within")).waitFor();
  await choose("continuous");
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
  assert.equal(await page.evaluate(() => window.history.length), history + 3);
  await primary.press("Enter");
  await page.evaluate(() => registerPrimingControls());
  await page.evaluate(() => fixture.holdPrimingPreview());
  await choose("priming");
  assert.equal(await destination.inputValue(), "");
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
  await cancelPriming();
  await primary.press("Enter");
  await choose("priming");
  await destination.fill("KEG B");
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
  await cancelPriming();
  await panel.locator(".batch-actions ha-button:focus").waitFor();

  await open("completed", true);
  // The save fails after the equipment group has been closed.
  await primary.press("Enter");
  await prepareForced();
  await page.evaluate(() => registerPrimingControls());
  const editor = panel.locator("form");
  const key = (name) => label("carbonation." + name);
  const localMessage = async (name) => panel.getByText(await key(name), { exact: true });
  const result = editor.locator("p").filter({
    hasText: (await key("recommendation")) + " · ",
  });
  const hint = (await localMessage("missing_inputs")).or(await localMessage("missing_temperature"));
  await hint.waitFor();
  assert.equal(await hint.count(), 1);
  assert.equal(await (await localMessage("spunding_equilibrium")).count(), 0);

  await verifyPair(editor.locator(".paired-fields").first(), [
    ["volume", language === "ru" ? "л" : "L", "25.123456789"],
    ["target", "vols", "2.400000000"],
  ]);
  const temperature = editor.getByRole("textbox", {
    name: (await key("temperature")).replace(/, °C$/, ""),
    exact: true,
  });
  await temperature.fill("20.000000000");
  await result.waitFor();
  assert.equal(
    await panel
      .locator("p")
      .filter({ hasText: (await key("recommendation")) + " · " })
      .count(),
    1,
  );
  assert.equal(await hint.count(), 0);
  assert.equal(await (await localMessage("spunding_equilibrium")).count(), 0);

  assert.ok(
    await result.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const editor = node.closest("form").getBoundingClientRect();
      const box = node.getBoundingClientRect();
      return (
        getComputedStyle(node).fontSize === "28px" &&
        [...range.getClientRects()].length > 0 &&
        [...range.getClientRects()].every(
          (line) =>
            line.left >= editor.left - 1 &&
            line.right <= editor.right + 1 &&
            line.top >= box.top - 1 &&
            line.bottom <= box.bottom + 1,
        )
      );
    }),
  );

  await back.click();
  await panel.locator('[data-choice="continuous"]').waitFor();
  await back.click();
  await choose("spunding");
  assert.equal(await temperature.inputValue(), "20.000000000");
  const equilibrium = await localMessage("spunding_equilibrium");
  await equilibrium.waitFor();
  assert.equal(await equilibrium.count(), 1);
  const equipment = editor.locator("ha-expansion-panel");
  const equipmentButton = equipment.getByRole("button", { name: await key("equipment_group") });
  const valve = equipment.locator('ha-select[data-field="valve"]');
  const valveButton = valve.locator("ha-picker-field").getByRole("button");
  const chooseValve = async (value) => {
    await valveButton.click();
    const option = await valve.evaluate(
      (node, value) => node.options.find((item) => item.value === value).label,
      value,
    );
    await valve.getByRole("menuitem", { name: option, exact: true }).click();
  };
  await equipmentButton.click();
  await chooseValve("free");
  const limit = await localMessage("pressure_limit");
  await limit.waitFor();
  assert.equal(await limit.count(), 1);
  await equipmentButton.click();
  await valveButton.waitFor({ state: "hidden" });
  await destination.fill("KEG retry");
  await page.evaluate(() => {
    fixture.occupyValveExternally("free");
    fixture.holdCarbonationSave();
  });
  const geometry = () =>
    editor.evaluate((form) => {
      const origin = form.getBoundingClientRect();
      return [...form.querySelectorAll(".paired-fields .decimal, p")]
        .filter((node) => node.getClientRects().length)
        .map((node) => {
          const box = node.getBoundingClientRect();
          return [
            box.x - origin.x,
            box.y - origin.y,
            box.width,
            box.height,
            node.textContent.trim(),
          ];
        });
    });
  const beforeSave = await geometry();
  const start = await button("carbonation.start");
  await start.click();
  await page.waitForFunction(() => fixture.carbonationWrites.length === 1);
  await page.waitForTimeout(550);
  assert.ok(await start.isDisabled());
  assert.deepEqual(await geometry(), beforeSave);
  await page.evaluate(() => fixture.releaseCarbonationSave());
  await (await localMessage("occupied")).waitFor();
  await valveButton.waitFor();
  await page.waitForFunction((node) => node.matches(":focus-within"), await valve.elementHandle());
  await page.waitForFunction(
    (node) => {
      const rect = node.getBoundingClientRect();
      return (
        rect.top >= -1 &&
        rect.bottom <= innerHeight + 1 &&
        rect.left >= -1 &&
        rect.right <= innerWidth + 1
      );
    },
    await valveButton.elementHandle(),
  );
  assert.equal((await page.evaluate(() => fixture.carbonationWrites)).length, 1);
  await chooseValve("__none__");
  await limit.waitFor({ state: "detached" });
  await start.click();
  await editor.waitFor({ state: "detached" });
  const saved = await page.evaluate(() => fixture.carbonationWrites);
  assert.equal(saved.length, 2);
  assert.equal(saved[1].expected_revision, saved[0].expected_revision);
  assert.equal(saved[1].session.destination, "KEG retry");
  assert.deepEqual(saved[1].session.spunding_assignments, []);
  const persisted = panel.locator(`[data-session-id="${saved[1].session_id}"]`);
  await card.locator(".navigation ha-button").first().click();
  await persisted.waitFor();
  const readCount = (await commands()).filter(({ type }) => type.endsWith("/get")).length;
  await card.locator(".navigation ha-button").first().click();
  await card.locator(".batches ha-list-item-button").first().click();
  await tab.click();
  await persisted.getByText("KEG retry").waitFor();
  assert.equal(
    (await commands()).filter(({ type }) => type.endsWith("/get")).length,
    readCount + 1,
  );
  assert.equal((await page.evaluate(() => fixture.carbonationWrites)).length, 2);

  await card.locator(".navigation ha-button").first().click();
  await card.locator(".batches ha-list-item-button").first().waitFor();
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
