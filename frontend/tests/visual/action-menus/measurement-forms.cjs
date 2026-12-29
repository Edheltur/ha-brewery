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

  await page.evaluate(() => window.fixture.setMeasurementStage("cooling"));
  await measureWort.click();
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
  await confirm.click();
  await form.waitFor({ state: "hidden" });
  assert.ok(await focused(measureWort));
  const expectedWrites = [sampleWrite, { action: "observe_wort", values: { temperature: 68 } }];
  assert.deepEqual(await writes(), expectedWrites);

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
  console.log(`PASS measurement forms through the card at ${width} CSS px`);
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
