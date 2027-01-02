const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { launch } = require("@ha-brewery/visual-tools");

const url = "http://127.0.0.1:4158/frontend/tests/fixtures/numeric-rows/";
const input = "ha-input, .native input";
const visibleLabel = '.heading span:first-child, .start[slot="start"], .native label';

async function open(page, mode = "") {
  await page.goto(`${url}?mode=${mode}`);
  await page.waitForFunction(() => window.matrix);
}

async function mount(page, name, language, size) {
  await page.evaluate((args) => window.matrix.mount(...args), [name, language, size]);
  await page.locator("form .confirm").waitFor();
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function geometry(page, name, language, width, size) {
  await mount(page, name, language, size);
  const rows = page.locator("form [data-form-row]");
  assert.ok(await rows.count(), name);
  for (const row of await rows.all()) {
    const fields = row.locator(":scope > .field");
    assert.equal(await fields.count(), 2, name);
    const [left, right] = await Promise.all([0, 1].map((i) => fields.nth(i).boundingBox()));
    const longHistoricalVolume =
      name.startsWith("journal ") &&
      (await fields.first().locator(input).count()) &&
      (await fields.first().getByRole("textbox").inputValue()).length > 15;
    if (size === 16 && !longHistoricalVolume) {
      assert.equal(
        left.y,
        right.y,
        `${name} ${width} ${size} ${language} ${await row.getAttribute("data-form-row")} ${JSON.stringify([left, right])}`,
      );
      assert.ok(left.x + left.width < right.x, name);
      assert.ok(Math.abs(left.width - right.width) < 1, name);
    } else {
      assert.ok(
        left.y + left.height <= right.y,
        `${name} ${width} ${size} ${language} ${await row.getAttribute("data-form-row")} ${JSON.stringify([left, right])}`,
      );
      assert.equal(left.x, right.x, name);
    }
    for (const field of await fields.all()) {
      const reading = field.locator(input);
      if (await reading.count()) {
        const measured = await reading.evaluate((control) => {
          const real = control.matches("input")
            ? control
            : control.shadowRoot.querySelector("wa-input").shadowRoot.querySelector("input");
          const field = control.closest(".field");
          const label = field.querySelector(
            '.heading span:first-child, .start[slot="start"], .native label',
          );
          const unit = field.querySelector(
            '[slot="end"], .heading span:nth-child(2), .native span',
          );
          const boxes = [real, label, ...(unit ? [unit] : [])].map((part) =>
            part.getBoundingClientRect(),
          );
          const range = new Range();
          range.selectNodeContents(label);
          const lines = [...range.getClientRects()];
          const bounds = field.getBoundingClientRect();
          const style = getComputedStyle(real);
          const canvas = document.createElement("canvas").getContext("2d");
          canvas.font = style.font;
          return {
            valueWidth: canvas.measureText(real.value).width,
            inputWidth:
              real.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
            value: real.value,
            enabled: !real.disabled,
            label: label.textContent.trim(),
            unit: unit?.textContent,
            fieldWidth: bounds.width,
            fits: [...boxes, ...lines].every(
              (box) =>
                box.width > 0 && box.left >= bounds.left - 1 && box.right <= bounds.right + 1,
            ),
          };
        });
        assert.ok(
          measured.label &&
            measured.value &&
            measured.enabled &&
            measured.fits &&
            measured.valueWidth <= measured.inputWidth,
          JSON.stringify({ name, measured }),
        );
        const expected = await page.evaluate(
          ([name, key]) => {
            const form = window.matrix.cases[name];
            const base = form.schema.find((field) => field.name === key);
            const field = base.depends_on
              ? base.alternatives.find(({ value }) => value === form.data[base.depends_on]).field
              : base;
            return { value: form.data[key], unit: field.selector.number.unit_of_measurement };
          },
          [name, await reading.getAttribute("data-draft-focus")],
        );
        assert.equal(Number(measured.value.replace(",", ".")), expected.value, name);
        if (expected.unit) assert.ok(measured.unit, name);
      } else {
        const selector = field.locator("ha-selector");
        await selector.locator("ha-selector-select").waitFor();
        assert.equal(await selector.evaluate((element) => element.disabled), false, name);
        const unit = await selector.evaluate((element) => {
          const option = element.selector.select.options.find(
            ({ value }) => value === element.value,
          );
          return option?.label;
        });
        assert.ok(unit, name);
        const snapshot = await selector.ariaSnapshot();
        assert.ok(snapshot.includes(unit), `${name}: ${unit}\n${snapshot}`);
      }
    }
    assert.ok(Math.max(left.x + left.width, right.x + right.width) <= width, name);
  }
  assert.ok(
    await page.locator("form").evaluate((form) => form.scrollWidth <= form.clientWidth + 1),
    `${name} ${language} ${width} ${size}`,
  );
}

async function singleVolume(page, language, width, size) {
  await mount(page, "single historical volume", language, size);
  const control = page.locator("form .decimal ha-input");
  const field = page.locator("form .decimal");
  const label = language === "ru" ? "Объём" : "Volume";
  const textbox = control.getByRole("textbox", { name: label, exact: true });
  const value = language === "ru" ? "12,34567890123456" : "12.34567890123456";
  await textbox.fill("");
  assert.equal(await field.locator(visibleLabel).innerText(), label);
  await textbox.fill(value);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  if (size === 28) await field.locator(".heading .unit").waitFor();
  if (size === 16 && language === "en" && width === 360)
    await field.locator('.unit[slot="end"]').waitFor();
  assert.equal(
    await field.locator(".unit").innerText(),
    language === "ru" ? "галлон (США)" : "US gal",
  );
  assert.equal(await field.locator(visibleLabel).innerText(), label);
  assert.match(await textbox.ariaSnapshot(), /\[required\]/);
  const geometry = await control.evaluate((host) => {
    const wa = host.shadowRoot.querySelector("wa-input");
    const real = wa.shadowRoot.querySelector("input");
    const style = getComputedStyle(real);
    const canvas = document.createElement("canvas").getContext("2d");
    canvas.font = style.font;
    return {
      focused: real.matches(":focus"),
      size: style.fontSize,
      width: real.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      text: canvas.measureText(real.value).width,
    };
  });
  assert.equal(geometry.size, `${size}px`);
  assert.ok(geometry.focused && geometry.text <= geometry.width, JSON.stringify(geometry));
  assert.equal(await textbox.inputValue(), value);
  await page.keyboard.press("Tab");
  assert.ok(!(await field.evaluate((element) => element.matches(":focus-within"))));
  assert.ok(
    await page.locator("form").evaluate((form) => form.scrollWidth <= form.clientWidth + 1),
  );
}

async function journalFocus(page, language) {
  await mount(page, "journal transfer readings", language, 16);
  const fields = page.locator("form .field-row > .field");
  const readings = fields.locator(input);
  await readings.first().getByRole("textbox").focus();
  await page.locator("#shell").evaluate((shell) => {
    shell.style.fontSize = "28px";
  });
  assert.equal(
    Number((await readings.first().getByRole("textbox").inputValue()).replace(",", ".")),
    12.34567890123456,
  );
  for (let index = 0; index < 4; index++) {
    assert.ok(await fields.nth(index).evaluate((element) => element.matches(":focus-within")));
    await page.keyboard.press("Tab");
  }
  await page.locator("form .confirm").click();
  const values = await page.evaluate(() => window.matrix.submissions);
  assert.deepEqual(values, [
    {
      occurred_at: "2026-12-19T10:12:34",
      name: "Split",
      volume: 12.34567890123456,
      volume_unit: "gal",
      temperature: 76.125,
      temperature_unit: "F",
      yeast_index: "none",
    },
  ]);
}

async function descriptions(page, mode) {
  const name = "pre-boil sample";
  await mount(page, name, "en", 16);
  const row = page.locator("[data-form-row=hydrometer]");
  const helper = row.locator(".row-help");
  const form = page.locator("form");
  const field = (name) => form.locator(`[data-draft-focus="${name}"]`);
  async function check(expected, error) {
    await helper.waitFor();
    assert.equal(await helper.count(), 1);
    const method = await helper.textContent();
    const controls = await row.locator(input).all();
    assert.equal(controls.length, 2);
    assert.equal(
      await row.locator(".field").nth(1).locator(visibleLabel).textContent(),
      "Temperature",
    );
    for (const control of controls) {
      assert.equal(await control.evaluate((element) => element.matches("ha-input")), !mode);
    }
    const session = await page.context().newCDPSession(page);
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    await session.detach();
    const boxes = nodes.filter(({ role }) => role?.value === "textbox");
    const described = boxes.filter(({ description }) => description?.value?.includes(method));
    assert.deepEqual(
      described.map(({ name }) => name.value),
      expected,
    );
    if (error) {
      assert.ok(described[1].description.value.includes(error));
      assert.ok(!described[0].description.value.includes(error));
    }
    assert.equal(await field("refractometer").count(), 1);
    assert.equal(await field("ph").count(), 1);
  }
  await check(["AS-3 0–25%", "Hydrometer sample temperature"]);
  await page.evaluate(() =>
    window.matrix.error("hydrometer_temperature", "brew.sample.temperature_required"),
  );
  await form.getByText("Enter the hydrometer sample temperature", { exact: true }).waitFor();
  await check(
    ["AS-3 0–25%", "Hydrometer sample temperature"],
    "Enter the hydrometer sample temperature",
  );
  const temp = row.getByRole("textbox").nth(1);
  await temp.fill("20,125");
  await form.locator(".confirm").click();
  const submits = await page.evaluate(() => window.matrix.submissions);
  assert.equal(submits.length, 1);
  assert.equal(submits[0].hydrometer_temperature, 20.125);

  await page.evaluate(() =>
    window.matrix.select("hydrometer_instrument", "stevenson_reeves_s1500"),
  );
  await row.getByRole("textbox", { name: /S1500/ }).waitFor();
  const label = await row.locator(visibleLabel).first().innerText();
  await check([label, "Hydrometer sample temperature"]);
  const hidden = await helper.textContent();
  await page.evaluate(() => window.matrix.select("hydrometer_instrument", null));
  await row.waitFor({ state: "detached" });
  assert.equal(await form.getByText(hidden, { exact: true }).count(), 0);
  assert.equal(await field("refractometer").count(), 1);
  assert.equal(await field("ph").count(), 1);

  if (mode === "no-wa-input") {
    await page.evaluate(() => window.matrix.missingWaInput(false));
    await mount(page, name, "en", 16);
    const original = row.locator("ha-input").nth(1).getByRole("textbox");
    await original.fill("21,067");
    await original.focus();
    await page.evaluate(() => {
      window.matrix.missingWaInput(true);
      return window.matrix.error("hydrometer_temperature", "brew.sample.temperature_required");
    });
    const native = row.locator(".native input");
    await native.waitFor();
    assert.equal(await native.inputValue(), "21,067");
    await native.evaluate((element) => {
      if (element.getRootNode().activeElement !== element) throw new Error("Focus was lost");
      if (element.getAttribute("aria-invalid") !== "true") throw new Error("Error was lost");
    });
    assert.equal(await helper.count(), 1);
  }

  await mount(page, "legacy density", "en", 16);
  await page.evaluate(() => window.matrix.select("instrument", "refractometer_brix_atc_32"));
  await form.getByRole("textbox", { name: "Refractometer sample temperature" }).waitFor();
  assert.equal(await form.locator(".row-help").count(), 0);
}

(async () => {
  const browser = await launch(["--no-sandbox"]);
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 1100 } });
    page.on("pageerror", (error) => console.error(error));
    await open(page);
    const cases = await page.evaluate(() => window.matrix.cases);
    const layouts = new Map();
    for (const [name, form] of Object.entries(cases)) {
      if (name === "single historical volume") continue;
      const match = [...layouts].find(
        ([other, definition]) =>
          name.startsWith("journal ") === other.startsWith("journal ") &&
          isDeepStrictEqual(form, definition),
      );
      if (match) console.log(`Same layout: ${name} = ${match[0]}`);
      else layouts.set(name, form);
    }
    let runs = 0;
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      for (const width of [320, 360]) {
        await page.setViewportSize({ width, height: 1100 });
        for (const language of ["en", "ru"]) {
          for (const size of [16, 28]) {
            for (const name of layouts.keys()) {
              await geometry(page, name, language, width, size);
              runs++;
            }
            await singleVolume(page, language, width, size);
          }
          const focusTheme = (width === 320) === (language === "en") ? "light" : "dark";
          if (colorScheme === focusTheme) await journalFocus(page, language);
        }
      }
    }
    console.log(
      `${runs} form layouts, 16 full-width volume checks, four journal focus and precision checks`,
    );
    for (const mode of ["", "no-reflection", "no-wa-input"]) {
      await open(page, mode);
      await descriptions(page, mode);
      console.log(`Sample descriptions, error and profile selection: ${mode || "HA"}`);
    }
    await page.evaluate(() => window.matrix.selectorHelper());
    await mount(page, "journal volume", "en", 16);
    const unit = page.locator('[data-form-row="temperature"] ha-selector');
    await unit.locator("ha-selector-select").waitFor();
    assert.equal(
      await unit.evaluate((selector) => selector.helper),
      "Enter the hydrometer sample temperature",
    );
    assert.equal(await page.locator("form .row-help").count(), 0);
    console.log("Grouped HA selector retains its own helper");
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
