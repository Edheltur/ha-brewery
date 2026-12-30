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
  const trace = () =>
    page.evaluate(() => calls.filter(({ type }) => type === "brewery/brews/execute"));
  const revision = (stage) =>
    page.evaluate(async (stage) => {
      const snapshots = await fetch("./measurement-states.json").then((response) =>
        response.json(),
      );
      return snapshots[stage].revision;
    }, stage);
  const button = (name) => card.getByRole("button", { name, exact: true });
  const form = card.locator("form");
  const density = card.locator(".measurements .sample-cards .density");
  const measure = (portion, gravity) =>
    card
      .locator(".measurements > li")
      .filter({ hasText: portion })
      .locator(".sample-cards .hint")
      .getByText(gravity, { exact: true });
  const neighborGeometry = () =>
    card.locator(".stage, .measurements > li").evaluateAll((nodes) =>
      nodes.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y + scrollY, width, height];
      }),
    );
  const execute = (action, expected_revision, values) => ({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    action,
    expected_revision,
    ...(values && { values }),
  });

  await open("heatActive");
  const heat = card.locator(".heat-summary");
  await heat.getByText("72 °C", { exact: true }).waitFor();
  assert.equal(await heat.locator(".metric-card dd").count(), 2);
  assert.equal(await card.locator(".kettle, .sparge-progress").count(), 0);
  const heatingRevision = await revision("heatActive");
  await button("Start cooling").click();
  await heat.waitFor({ state: "detached" });
  await button("Continue to transfer").waitFor();
  assert.deepEqual(await trace(), [execute("finish_heating", heatingRevision)]);

  await open("extractPreBoil");
  await density.getByText("1.055 SG", { exact: true }).waitFor();
  const preBoilRevision = await revision("extractPreBoil");
  await button("Start boil").click();
  await button("Finish boil").waitFor();
  assert.equal(
    await card.locator(".refinement-command:visible, .heat-summary, .sparge-progress").count(),
    0,
  );
  assert.deepEqual(await trace(), [execute("start_boil", preBoilRevision)]);

  await open("mixActive");
  const first = "Fermenter · #1";
  const second = "Fermenter · #2";
  await measure(first, "1.055 SG").waitFor();
  await measure(second, "1.062 SG").waitFor();
  const mixRevision = await revision("mixActive");
  const portion = await page.evaluate(async () => {
    const { mixActive } = await fetch("./measurement-states.json").then((r) => r.json());
    return mixActive.commands
      .find(({ name }) => name === "measure_sample")
      .form.schema.find(({ name }) => name === "portion_id").selector.select.options[1].value;
  });
  const pickSecond = () => form.getByText(second, { exact: true }).last().click();
  const save = () => form.getByRole("button", { name: "Confirm", exact: true }).click();

  await button("Measure sample").click();
  await pickSecond();
  await form.getByRole("textbox", { name: "Vinoferm 013.007.0" }).fill("1.067");
  await form.getByRole("textbox", { name: "Hydrometer sample temperature" }).fill("20");
  const stable = await neighborGeometry();
  const confirm = form.locator("ha-button.confirm");
  const started = Date.now();
  await save();
  assert.ok(await confirm.evaluate((button) => button.disabled));
  await page.waitForFunction((button) => button.loading === true, await confirm.elementHandle());
  assert.ok(Date.now() - started >= 500);
  assert.deepEqual(await neighborGeometry(), stable);
  await confirm.evaluate((button) => button.click());
  assert.equal((await trace()).length, 1);
  await page.evaluate(() => fixture.releaseMixSample(false));
  await card.locator('ha-alert[role="alert"]').waitFor();
  await page.waitForFunction(
    (button) => !button.loading && !button.disabled,
    await confirm.elementHandle(),
  );
  assert.ok(await focused(confirm.getByRole("button")));
  await save();
  await page.waitForFunction(
    () => calls.filter(({ type }) => type === "brewery/brews/execute").length === 2,
  );
  await page.evaluate(() => fixture.releaseMixSample(true));
  await measure(second, "1.067 SG").waitFor();
  await measure(first, "1.055 SG").waitFor();
  assert.equal(await density.count(), 2);
  assert.ok(await focused(button("Measure sample")));

  const savedGeometry = await neighborGeometry();
  await page.evaluate(() => fixture.reconnect({ fail: true }));
  const reload = button("Reload");
  await reload.waitFor();
  assert.deepEqual(await neighborGeometry(), savedGeometry);
  await reload.click();
  await reload.waitFor({ state: "hidden" });
  assert.deepEqual(await neighborGeometry(), savedGeometry);
  await page.evaluate(() => fixture.setBrewViewer(true));
  await button("Measure sample").waitFor({ state: "hidden" });
  await measure(second, "1.067 SG").waitFor();
  assert.equal((await trace()).length, 2);
  await page.evaluate(() => fixture.setBrewViewer(false));

  const ogBasis = button("Confirm readiness for final OG");
  await card.getByRole("button", { name: /Add dilution water/ }).waitFor();
  const topUp = card
    .locator(".commands")
    .locator("ha-button")
    .filter({ hasText: "Top up with water" });
  const adviceFor = (name, reason) => topUp.getByText(`${name} · ${reason}`, { exact: true });
  const unconfirmed = "Confirm that the portion is comparable to the final OG.";
  await adviceFor(first, unconfirmed).waitFor();
  await adviceFor(second, unconfirmed).waitFor();
  await ogBasis.click();
  const comparable = form.locator("ha-switch").getByRole("switch");
  assert.equal(await comparable.isChecked(), false);
  assert.ok(await confirm.getByRole("button").isDisabled());
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await form.waitFor({ state: "hidden" });
  assert.equal((await trace()).length, 2);
  assert.ok(await focused(ogBasis));

  await ogBasis.click();
  await pickSecond();
  assert.equal(await comparable.isChecked(), false);
  await save();
  await card.locator('ha-alert[role="alert"]').waitFor();
  assert.equal(await comparable.isChecked(), false);
  await comparable.press("Space");
  assert.equal(await comparable.isChecked(), true);
  await save();
  await form.waitFor({ state: "hidden" });

  await adviceFor(first, unconfirmed).waitFor();
  await adviceFor(second, "A target gravity is required to calculate dilution.").waitFor();
  assert.equal(await adviceFor(second, unconfirmed).count(), 0);

  await button("Continue in the same fermenter").click();
  const transition = page.locator("brewery-transition-dialog");
  await transition.locator('[slot="primaryAction"]').getByRole("button").click();
  await button("Record fermenter preparation").waitFor();
  assert.equal(
    await card
      .locator(".transfer-summary, .heat-summary, .sparge-progress, .refinement-command:visible")
      .count(),
    0,
  );
  await page.goBack();
  await button("Open brew").click();
  await button("Record fermenter preparation").waitFor();
  const sampleWrite = execute("measure_sample", mixRevision, {
    portion_id: portion,
    hydrometer: 1.067,
    hydrometer_temperature: 20,
  });
  assert.deepEqual(await trace(), [
    sampleWrite,
    sampleWrite,
    execute("confirm_og_basis", mixRevision + 1, { portion_id: portion, comparable: false }),
    execute("confirm_og_basis", mixRevision + 1, { portion_id: portion, comparable: true }),
    execute("finish_to_fermenter_preparation", mixRevision + 2),
    { ...execute("finish_to_fermenter_preparation", mixRevision + 2), confirm_skips: true },
  ]);

  await open("correctionPending");
  const advice = card.locator(".boil-correction");
  const adviceText = await advice.innerText();
  await page.evaluate(() => fixture.setMeasurementStage("correctionStale"));
  await card.locator(".kettle s").waitFor();
  assert.notEqual(await advice.innerText(), adviceText);
  const staleAdvice = await advice.innerText();
  await page.evaluate(() => fixture.setMeasurementStage("correctionFresh"));
  await card.locator(".kettle s").waitFor({ state: "detached" });
  assert.notEqual(await advice.innerText(), staleAdvice);
  assert.match(await advice.innerText(), /boil down|evaporat/i);
  assert.deepEqual(await trace(), []);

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
