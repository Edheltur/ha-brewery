const assert = require("node:assert/strict");
const { launch } = require("@ha-brewery/visual-tools");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const focused = (locator) => locator.evaluate((element) => element.matches(":focus"));

async function scenario(page, width) {
  await page.goto(`${url}?brew&measurements`);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  await card.getByText("Open brew", { exact: true }).click();

  const command = (name) => card.locator(".commands").getByRole("button", { name, exact: true });
  const form = card.locator("form");
  const field = (name) => form.getByRole("textbox", { name, exact: true });
  const radio = (name) => card.getByRole("radio", { name, exact: true });
  const purpose = card.getByRole("radiogroup", { name: "Measurement purpose", exact: true });
  const intermediate = radio("Intermediate reading");
  const measureWort = command("Measure wort");
  const measureSample = command("Measure sample");
  const volume = field("Volume");
  const temperature = field("Temperature");
  const gravity = field("Vinoferm 013.007.0");
  const sampleTemperature = field("Hydrometer sample temperature");
  const confirm = form.getByRole("button", { name: "Confirm", exact: true });
  const writes = () =>
    page.evaluate(() =>
      window.calls
        .filter(({ type }) => type === "brewery/brews/execute")
        .map(({ action, values }) => ({ action, values })),
    );

  async function cancel() {
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await form.waitFor({ state: "hidden" });
  }

  async function checkPurpose() {
    await purpose.waitFor();
    assert.ok(
      await purpose.locator("[part=form-control-label]").evaluate((label) => {
        const { width, height } = label.getBoundingClientRect();
        return width <= 1 && height <= 1 && getComputedStyle(label).clipPath === "inset(50%)";
      }),
      "The name remains in the accessibility tree, with no visible label",
    );
  }

  async function tabThrough(selected, magnitude, degrees) {
    await selected.focus();
    await page.keyboard.press("Tab");
    assert.ok(await focused(magnitude));
    await page.keyboard.press("Tab");
    assert.ok(await focused(degrees));

    const boxes = await form.locator(".decimal").evaluateAll((fields) =>
      fields.map((element) => {
        const { left, top, right } = element.getBoundingClientRect();
        return { left, top, right };
      }),
    );
    assert.equal(boxes.length, 2);
    for (const box of boxes) {
      assert.ok(box.left >= 0 && box.right <= width + 1, JSON.stringify(box));
    }
    const [first, second] = boxes;
    assert.ok(
      second.top > first.top + 1 ||
        (Math.abs(second.top - first.top) <= 1 && second.left > first.left),
      JSON.stringify(boxes),
    );
  }

  async function checkDrafts(open, end, magnitude, degrees, readings) {
    await open.click();
    await checkPurpose();
    const heading = card.locator('h4[tabindex="-1"]');
    assert.ok(await focused(heading));
    await page.keyboard.press("Tab");
    assert.ok(await focused(intermediate));
    await tabThrough(intermediate, magnitude, degrees);
    const defaultTemperature = await degrees.inputValue();

    await magnitude.fill(readings[0]);
    await degrees.fill(readings[1]);
    await intermediate.focus();
    await page.keyboard.press("ArrowDown");
    await end.and(card.getByRole("radio", { checked: true })).waitFor();
    assert.ok(await focused(end));
    assert.equal(await magnitude.inputValue(), "");
    assert.equal(await degrees.inputValue(), defaultTemperature);
    await tabThrough(end, magnitude, degrees);
    await magnitude.fill(readings[2]);
    await degrees.fill(readings[3]);

    await end.focus();
    await page.keyboard.press("ArrowUp");
    await intermediate.and(card.getByRole("radio", { checked: true })).waitFor();
    assert.ok(await focused(intermediate));
    assert.equal(await magnitude.inputValue(), readings[0]);
    assert.equal(await degrees.inputValue(), readings[1]);
    await tabThrough(intermediate, magnitude, degrees);

    await intermediate.focus();
    await page.keyboard.press("ArrowDown");
    await end.and(card.getByRole("radio", { checked: true })).waitFor();
    assert.ok(await focused(end));
    assert.equal(await magnitude.inputValue(), readings[2]);
    assert.equal(await degrees.inputValue(), readings[3]);
  }

  await checkDrafts(measureWort, radio("Record post-boil volume"), volume, temperature, [
    "21,5",
    "97",
    "22.5",
    "98",
  ]);
  await cancel();
  assert.ok(await focused(measureWort));
  assert.deepEqual(await writes(), []);

  await checkDrafts(
    measureSample,
    radio("Measure end-of-boil sample"),
    gravity,
    sampleTemperature,
    ["1.0500", "19", "1,0600", "20"],
  );
  await confirm.click();
  await form.waitFor({ state: "hidden" });
  assert.ok(await focused(measureSample));
  const sampleWrite = {
    action: "measure_end_sample",
    values: { hydrometer: 1.06, hydrometer_temperature: 20 },
  };
  assert.deepEqual(await writes(), [sampleWrite]);

  const stableBlocks = () =>
    card.locator(".stage, .cooling-metrics, .cooling-series figure").evaluateAll((nodes) =>
      nodes.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y + scrollY, width, height];
      }),
    );

  await page.evaluate(() => window.fixture.setMeasurementStage("cooling"));
  const cooling = card.locator(".cooling-metrics");
  const historyPanel = card.locator(".cooling-series ha-expansion-panel");
  const historyToggle = historyPanel.locator("#summary");
  const rows = historyPanel.locator("tbody tr");
  const expandedHistory = card.locator(".cooling-series ha-expansion-panel[expanded]");
  async function setHistory(open) {
    await historyToggle.press("Enter");
    await expandedHistory.waitFor({ state: open ? "attached" : "detached" });
    await rows.first().waitFor({ state: open ? "visible" : "hidden" });
  }
  await cooling.getByText("100 °C", { exact: true }).waitFor();
  assert.equal(await cooling.locator(".metric-card dd:first-of-type").last().innerText(), "—");
  assert.equal(await card.locator(".cooling-series figure").count(), 0);
  await setHistory(true);
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.first().locator("td").last().innerText(), "100 °C");
  await setHistory(false);
  await measureWort.press("Enter");
  assert.equal(await volume.inputValue(), "");
  assert.equal(await temperature.inputValue(), "");
  await volume.fill("20");
  await confirm.waitFor({ state: "visible" });
  assert.ok(await confirm.isDisabled());
  await form.waitFor();
  assert.deepEqual(await writes(), [sampleWrite]);
  await cancel();
  assert.ok(await focused(measureWort));
  assert.deepEqual(await writes(), [sampleWrite]);

  await measureWort.click();
  assert.equal(await volume.inputValue(), "");
  assert.equal(await temperature.inputValue(), "");
  await temperature.fill("68");
  const beforeAck = await stableBlocks();
  await confirm.click();
  await card.locator('form[aria-busy="true"]').waitFor();
  const saveButton = await form.locator("ha-button.confirm").elementHandle();
  await page.waitForFunction((button) => button.loading === true, saveButton);
  assert.deepEqual(await stableBlocks(), beforeAck);
  assert.equal(
    await cooling.locator(".metric-card dd:first-of-type").first().innerText(),
    "100 °C",
  );
  await page.evaluate(() => fixture.releaseCoolingObservation());
  await form.waitFor({ state: "hidden" });
  assert.ok(await focused(measureWort));
  const expectedWrites = [sampleWrite, { action: "observe_wort", values: { temperature: 68 } }];
  assert.deepEqual(await writes(), expectedWrites);
  await cooling.getByText("68 °C", { exact: true }).waitFor();
  await card.locator(".cooling-series figure").waitFor();
  await setHistory(true);
  assert.deepEqual(await rows.locator("td:last-child").allInnerTexts(), ["100 °C", "68 °C"]);
  await setHistory(false);

  const beforeReconnect = await stableBlocks();
  await page.evaluate(() => fixture.reconnect({ fail: true }));
  const reload = card.getByRole("button", { name: "Reload", exact: true });
  await reload.waitFor();
  assert.deepEqual(await stableBlocks(), beforeReconnect);
  await reload.press("Enter");
  await reload.waitFor({ state: "hidden" });
  assert.deepEqual(await stableBlocks(), beforeReconnect);
  await page.evaluate(() => fixture.setBrewViewer(true));
  await measureWort.waitFor({ state: "hidden" });
  await cooling.getByText("68 °C", { exact: true }).waitFor();
  await setHistory(true);
  await setHistory(false);
  await page.evaluate(() => fixture.setBrewViewer(false));

  await measureWort.click();
  assert.equal(await volume.inputValue(), "");
  assert.equal(await temperature.inputValue(), "");
  await cancel();
  assert.deepEqual(await writes(), expectedWrites);

  const menu = card.locator("ha-dropdown").last();
  await menu.locator("ha-icon-button[slot=trigger]").getByRole("button").press("Enter");
  await menu.getByText("Open log", { exact: true }).click();
  await card
    .getByRole("button", { name: /Edit entry.*Temperature/i })
    .last()
    .click();
  assert.equal(await form.locator("ha-input input").first().inputValue(), "68");
  await cancel();
  await page.goBack();

  await page.evaluate(() => window.fixture.setMeasurementStage("transfer"));
  await command("Add transfer").click();
  assert.equal(await temperature.inputValue(), "68");
  await cancel();
  await command("Record kettle residual volume").click();
  assert.equal(await temperature.inputValue(), "68");
  await cancel();
  assert.deepEqual(await writes(), expectedWrites);
  if (width === 320) {
    await page.goto(`${url}?brew&measurements`);
    await card.locator(".batches ha-list-item-button").click();
    await card.locator("#batch-tab-technology").click();
    await card.getByText("Open brew", { exact: true }).click();
    await page.evaluate(() => fixture.setMeasurementStage("automaticCooling"));
    await cooling.getByText("100 °C", { exact: true }).waitFor();
    const ready = card.getByRole("checkbox", { name: "Fermenter ready", exact: true });
    const finish = card.getByRole("button", { name: "Finish cooling", exact: true });
    assert.ok(await finish.isDisabled());
    await ready.press("Enter");
    await card
      .getByRole("checkbox", { name: "Fermenter ready", checked: true, exact: true })
      .waitFor();
    await finish.click();
    await cooling.waitFor({ state: "hidden" });
    for (const action of ["Add transfer", "Record kettle residual volume"]) {
      await command(action).click();
      assert.equal(await temperature.inputValue(), "20");
      await cancel();
    }
    assert.deepEqual(await writes(), [
      { action: "prepare_fermenter", values: undefined },
      { action: "finish_cooling", values: undefined },
    ]);
  }
  console.log(`PASS measurement forms through the card at ${width} CSS px`);
}

async function heatCooling(page) {
  await page.goto(`${url}?brew&measurements&heatMeasurements&visualEvidence`);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  await card.getByText("Open brew", { exact: true }).click();
  await card.getByRole("button", { name: "Continue to transfer", exact: true }).waitFor();

  const cooling = card.locator(".cooling-metrics");
  const series = card.locator(".cooling-series");
  const form = card.locator("form");
  const wort = card.getByRole("button", { name: "Measure wort", exact: true });
  const sample = card.getByRole("button", { name: "Measure sample", exact: true });
  const addition = (name) => card.getByRole("checkbox", { name: new RegExp(name) });
  const spice = addition("Cooling spice");
  await wort.waitFor();
  assert.equal(await cooling.count(), 0);
  assert.equal(await series.count(), 0);
  await wort.click();
  const temperature = form.getByRole("textbox", { name: "Temperature", exact: true });
  assert.equal(await temperature.inputValue(), "");
  await form.getByText("Main · #1", { exact: true }).last().click();
  await temperature.fill("42");
  await form.getByRole("button", { name: "Confirm", exact: true }).click();
  await form.waitFor({ state: "hidden" });
  assert.ok(await focused(wort));

  async function checkPoint() {
    await cooling.getByText("42 °C", { exact: true }).waitFor();
    assert.equal(await cooling.locator(".metric-card dd:first-of-type").last().innerText(), "—");
    assert.equal(await series.locator("figure").count(), 0);
    const history = series.locator("ha-expansion-panel");
    await history.locator("#summary").press("Enter");
    await series.locator("ha-expansion-panel[expanded]").waitFor();
    assert.deepEqual(await history.locator("tbody tr td:last-child").allInnerTexts(), ["42 °C"]);
    await history.locator("#summary").press("Enter");
    await series.locator("ha-expansion-panel[expanded]").waitFor({ state: "detached" });
  }
  await checkPoint();
  for (const action of [
    addition("Cooling extract"),
    addition("Cooling hops"),
    spice,
    sample,
    addition("Fermenter ready"),
    card.getByRole("button", { name: "Top up with water", exact: true }),
    card.getByRole("button", { name: /Add dilution water/ }),
    card.getByRole("button", { name: "Confirm readiness for final OG", exact: true }),
  ]) {
    await action.waitFor();
    assert.ok(await action.isEnabled(), await action.getAttribute("aria-label"));
  }
  for (const name of ["Continue to transfer", "Continue in the same fermenter"]) {
    await card.getByRole("button", { name, exact: true }).waitFor();
  }

  await spice.press("Enter");
  await spice.and(card.getByRole("checkbox", { checked: true })).waitFor();
  const subscriptions = () =>
    page.evaluate(
      () => window.calls.filter(({ type }) => type === "brewery/brews/subscribe").length,
    );
  await page.evaluate(() => fixture.reconnect({ fail: true }));
  const reload = card.getByRole("button", { name: "Reload", exact: true });
  await reload.waitFor();
  const beforeReadback = await subscriptions();
  await reload.click();
  await reload.waitFor({ state: "hidden" });
  assert.equal(await subscriptions(), beforeReadback + 1);
  await spice.and(card.getByRole("checkbox", { checked: true })).waitFor();
  await checkPoint();
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls
        .filter(({ type }) => type === "brewery/brews/execute")
        .map(({ action }) => action),
    ),
    ["observe_wort", "add_spice"],
  );
  console.log("PASS pinned heat cooling without default at 320 CSS px");
}

async function activeMetrics(page) {
  const card = page.locator("brewery-card");
  async function open(stage) {
    await page.goto(`${url}?brew&measurements&measurementStage=${stage}`);
    await card.locator(".batches ha-list-item-button").click();
    await card.locator("#batch-tab-technology").click();
    await card.getByText("Open brew", { exact: true }).click();
    await card.locator(".brew-controls").waitFor();
  }
  async function show(stage) {
    await page.evaluate((stage) => fixture.setMeasurementStage(stage), stage);
  }
  await open("heatActive");
  const heat = card.locator(".heat-summary");
  await heat.getByText("72 °C", { exact: true }).waitFor();
  assert.equal(await heat.locator(".metric-card dd").count(), 2);
  assert.equal(await card.locator(".kettle, .sparge-progress").count(), 0);
  await show("heatCooling");
  await heat.waitFor({ state: "detached" });

  await open("extractPreBoil");
  const density = card.locator(".measurements .sample-cards .density");
  await density.getByText("1.055 SG", { exact: true }).waitFor();
  await show("extractBoil");
  await card.getByRole("button", { name: "Finish boil", exact: true }).waitFor();
  assert.equal(await card.locator(".refinement-command:visible").count(), 0);

  await open("mixActive");
  await density.getByText("1.062 SG", { exact: true }).waitFor();
  assert.match((await density.allTextContents()).join(" "), /1\.055\sSG/);
  assert.equal(await density.count(), 2);
  assert.equal(
    await card.locator(".heat-summary, .sparge-progress, .refinement-command:visible").count(),
    0,
  );
  for (const action of [
    /Add dilution water/,
    /Top up with water/,
    /Confirm readiness for final OG/,
  ]) {
    await card.getByRole("button", { name: action }).waitFor();
  }
  await show("mixFermenter");
  await card.getByRole("button", { name: /Record fermenter preparation/ }).waitFor();
  assert.equal(await card.locator(".transfer-summary").count(), 0);
  assert.deepEqual(
    await page.evaluate(() => calls.filter(({ type }) => type === "brewery/brews/execute")),
    [],
  );
  console.log("PASS active heat, extract boil and portioned mix through HA controls");
}

async function main() {
  const browser = await launch(["--no-sandbox", "--disable-dev-shm-usage"]);
  const errors = [];
  try {
    for (const width of [760, 320]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      page.setDefaultTimeout(10000);
      page.on("pageerror", (error) => errors.push(error.message));
      await scenario(page, width);
      if (width === 320) {
        await heatCooling(page);
        await activeMetrics(page);
      }
      await page.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
