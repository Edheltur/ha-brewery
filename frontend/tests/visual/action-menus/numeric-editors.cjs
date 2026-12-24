const assert = require("node:assert/strict");
const { launch } = require("@ha-brewery/visual-tools");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const near = (a, b, description) => assert.ok(Math.abs(a - b) <= 1, `${description}: ${a} vs ${b}`);

async function geometry(grid, description, size, columns) {
  const rows = await grid.evaluate(async (grid) => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return [...grid.querySelectorAll(".decimal")].map((row) => {
      const heading = row.querySelector(".heading");
      const label = heading.firstElementChild;
      const host = row.querySelector("ha-input");
      const wa = host.shadowRoot.querySelector("wa-input");
      const base = wa.shadowRoot.querySelector('[part~="base"]');
      const input = wa.shadowRoot.querySelector("input");
      const pick = (element) => {
        const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
        return { top, bottom, left, right, width, height };
      };
      const range = document.createRange();
      range.selectNodeContents(label);
      const fragments = [...range.getClientRects()].map(({ left, right, top, bottom }) => ({
        left,
        right,
        top,
        bottom,
      }));
      const context = document.createElement("canvas").getContext("2d");
      context.font = getComputedStyle(input).font;
      return {
        label: label.textContent,
        heading: pick(heading),
        base: pick(base),
        fragments,
        valueWidth: context.measureText(input.value).width,
        labelSize: parseFloat(getComputedStyle(label).fontSize),
        probeSize: parseFloat(getComputedStyle(row.querySelector(".measure-value")).fontSize),
        inputSize: parseFloat(getComputedStyle(input).fontSize),
        inputWidth: input.clientWidth,
        readingWidth: row.style.getPropertyValue("--decimal-reading-width"),
        font: context.font,
        viewport: innerWidth,
      };
    });
  });
  assert.equal(rows.length, 6);
  for (const {
    label,
    heading,
    base,
    fragments,
    valueWidth,
    inputWidth,
    readingWidth,
    font,
    viewport,
    labelSize,
    probeSize,
    inputSize,
  } of rows) {
    const field = `${description}, ${label}`;
    assert.ok(
      heading.left >= 0 && heading.right <= viewport && base.left >= 0 && base.right <= viewport,
      field,
    );
    assert.ok(
      fragments.length &&
        fragments.every(
          (r) =>
            r.left >= heading.left - 1 &&
            r.right <= heading.right + 1 &&
            r.top >= heading.top - 1 &&
            r.bottom <= heading.bottom + 1,
        ),
      `Label clipping: ${field}`,
    );
    assert.equal(labelSize, size, field);
    assert.equal(inputSize, size, field);
    assert.equal(probeSize, inputSize, field);
    assert.ok(
      inputWidth + 1 >= valueWidth,
      `Number clipping: ${field} (${inputWidth}/${valueWidth}, probe ${readingWidth}, ${font})`,
    );
    near(heading.height, rows[0].heading.height, `Heading height: ${field}`);
    near(
      base.bottom - heading.top,
      rows[0].base.bottom - rows[0].heading.top,
      `Visible height: ${field}`,
    );
    near(base.top, heading.bottom, `Join: ${field}`);
  }
  if (columns) {
    for (const [index, { heading, base }] of rows.entries()) {
      const rowStart = rows[index - (index % columns)];
      const columnStart = rows[index % columns];
      near(heading.width, rows[0].heading.width, `Heading width: ${description}`);
      near(base.width, rows[0].base.width, `Base width: ${description}`);
      near(base.height, rows[0].base.height, `Base height: ${description}`);
      near(heading.left, base.left, `Left edge: ${description}`);
      near(heading.right, base.right, `Right edge: ${description}`);
      near(heading.left, columnStart.heading.left, `Column alignment: ${description}`);
      near(heading.top, rowStart.heading.top, `Neighbor heading alignment: ${description}`);
      near(base.top, rowStart.base.top, `Neighbor base alignment: ${description}`);
      if (index % columns) {
        assert.ok(heading.left > rows[index - 1].heading.right, description);
      }
      if (index >= columns) {
        assert.ok(heading.top > rows[index - columns].base.bottom, description);
      }
    }
  }
  return rows.some(({ fragments }) => fragments.length > 1);
}

async function scenario(page, lang, size, dark) {
  const params = new URLSearchParams({ lang, size, numericEditors: "", batch: "planned" });
  if (dark) params.set("dark", "");
  await page.goto(`${url}?${params}`);
  const card = page.locator("brewery-card");
  await card.locator(".recipes .recipe-row").click();

  await card.locator(".recipe-water ha-icon-button").click();
  const grid = card.locator(".concentrations");
  const calcium = grid.locator("ha-input input").first();
  const proposal = card.locator(".author-preview ha-button");
  await calcium.waitFor();
  assert.equal(await calcium.inputValue(), "55");
  await proposal.waitFor();
  const label = `${page.viewportSize().width}/${lang}/${size}/${dark ? "dark" : "light"}`;
  const wrappedBefore = await geometry(grid, label + "/before", size);
  await calcium.evaluate((input) => {
    window.ionInput = input;
  });
  await proposal.press("Enter");
  await proposal.waitFor({ state: "hidden" });
  assert.equal(await calcium.inputValue(), "13.987654321098764");
  const wrappedAfter = await geometry(grid, label + "/after", size);
  await calcium.focus();
  await calcium.evaluate((input) => input.setSelectionRange(2, 2));
  await page.keyboard.insertText("1");
  await proposal.waitFor();
  assert.equal(await calcium.inputValue(), "131.987654321098764");
  assert.ok(
    await calcium.evaluate(
      (input) =>
        input === window.ionInput &&
        input.matches(":focus") &&
        input.selectionStart === 3 &&
        input.selectionEnd === 3,
    ),
    `Input identity, focus and caret: ${label}`,
  );

  await card.locator(".navigation > ha-button").click();
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-ingredients").click();
  await card.locator("ha-expansion-panel:has(> .row)").getByRole("button").first().click();
  const row = card.locator(".row").filter({ hasText: "Cascade" });
  const quantity = row.locator(".quantity ha-input input");
  const checkbox = row.getByRole("checkbox");
  const unit = () => row.locator(".quantity .unit").textContent();
  const colors = () =>
    row.evaluate((row) => {
      const input = row
        .querySelector("ha-input")
        .shadowRoot.querySelector("wa-input")
        .shadowRoot.querySelector("input");
      const color = (element) => getComputedStyle(element).color;
      return [
        color(row.querySelector("ha-checkbox > span")),
        color(row.querySelector(".aa")),
        color(row.querySelector(".unit")),
        color(input),
      ];
    });
  assert.equal(await quantity.inputValue(), lang === "ru" ? "62,5" : "62.5");
  const initialUnit = await unit();
  assert.equal(initialUnit, lang === "ru" ? "г" : "g");
  if (size === 14 && lang === "en" && !dark) {
    await quantity.fill("123456789012345678.5");
    await quantity.evaluate(async (input) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (input.scrollWidth > input.clientWidth + 1) throw Error("Shopping quantity clipped");
    });
    assert.equal(await quantity.inputValue(), "123456789012345678.5");
    assert.equal(await unit(), initialUnit);
  }
  await quantity.fill("65");
  const selectedColors = await colors();
  assert.notEqual(selectedColors[2], selectedColors[3]);
  await checkbox.press("Space");
  assert.equal(await checkbox.isChecked(), false);
  assert.equal(await checkbox.isEnabled(), true);
  assert.equal(await quantity.isDisabled(), true);
  const excludedColors = await colors();
  assert.equal(new Set(excludedColors).size, 1);
  assert.notDeepEqual(excludedColors, selectedColors);
  await checkbox.press("Space");
  assert.equal(await checkbox.isChecked(), true);
  assert.equal(await quantity.isEnabled(), true);
  assert.equal(await quantity.inputValue(), "65");
  assert.equal(await unit(), initialUnit);
  assert.deepEqual(await colors(), selectedColors);
  console.log(`PASS ${label}`);
  return wrappedBefore || wrappedAfter;
}

async function resizeColumns(page) {
  await page.goto(`${url}?numericEditors&lang=ru&size=28`);
  const card = page.locator("brewery-card");
  await card.locator(".recipes .recipe-row").click();
  await card.locator(".recipe-water ha-icon-button").click();
  const grid = card.locator(".concentrations");
  const calcium = grid.locator("ha-input input").first();
  const proposal = card.locator(".author-preview ha-button");
  await proposal.press("Enter");
  await proposal.waitFor({ state: "hidden" });
  assert.equal(await calcium.inputValue(), "13.987654321098764");
  await calcium.focus();
  await calcium.evaluate((input) => input.setSelectionRange(2, 8, "backward"));
  const original = await calcium.elementHandle();

  for (const [width, columns] of [
    [760, 2],
    [320, 1],
    [760, 2],
  ]) {
    await page.setViewportSize({ width: width + 24, height: 900 });
    assert.equal(await card.evaluate((node) => node.getBoundingClientRect().width), width);
    // Sample at frame boundaries until both visible contours and their shared
    // measurements stop changing after the resize.
    await grid.evaluate(async (grid, columns) => {
      let previous;
      let stable = 0;
      for (let frame = 0; frame < 60; frame++) {
        await new Promise(requestAnimationFrame);
        const style = getComputedStyle(grid);
        const tracks = style.gridTemplateColumns.split(" ");
        const bounds = [...grid.querySelectorAll(".decimal")].flatMap((field) => {
          const base = field
            .querySelector("ha-input")
            .shadowRoot.querySelector("wa-input")
            .shadowRoot.querySelector('[part~="base"]');
          return [
            field.querySelector(".heading").getBoundingClientRect(),
            base.getBoundingClientRect(),
          ];
        });
        const current = JSON.stringify([
          tracks,
          style.getPropertyValue("--ion-reading-width"),
          getComputedStyle(grid.querySelector(".heading")).minBlockSize,
          bounds,
        ]);
        stable = tracks.length === columns && current === previous ? stable + 1 : 0;
        if (stable === 3) return;
        previous = current;
      }
      throw Error(`Ion grid did not settle with ${columns} columns`);
    }, columns);

    const description = `${width} px / ${columns} columns`;
    await geometry(grid, description, 28, columns);
    assert.deepEqual(
      await calcium.evaluate(
        (input, original) => ({
          same: input === original,
          focused: input.matches(":focus"),
          start: input.selectionStart,
          end: input.selectionEnd,
          direction: input.selectionDirection,
          value: input.value,
        }),
        original,
      ),
      {
        same: true,
        focused: true,
        start: 2,
        end: 8,
        direction: "backward",
        value: "13.987654321098764",
      },
      description,
    );
  }
  console.log("PASS 760 → 320 → 760 px, 2 → 1 → 2 columns");
}

(async () => {
  const browser = await launch(["--no-sandbox"]);
  try {
    let sawWrap = false;
    for (const width of [320, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(8000);
      page.on("pageerror", console.error);
      for (const lang of ["ru", "en"])
        for (const dark of [false, true])
          for (const size of [28, 14, 16])
            sawWrap = (await scenario(page, lang, size, dark)) || sawWrap;
      await page.close();
    }
    assert.ok(sawWrap, "The matrix must exercise a wrapped ion label");
    const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
    page.setDefaultTimeout(8000);
    page.on("pageerror", console.error);
    await resizeColumns(page);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
