const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const near = (a, b, description) => assert.ok(Math.abs(a - b) <= 1, `${description}: ${a} vs ${b}`);

async function geometry(grid, description, size) {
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
  return rows.some(({ fragments }) => fragments.length > 1);
}

async function scenario(page, lang, size, dark) {
  const params = new URLSearchParams({ lang, size, numericEditors: "" });
  if (dark) params.set("dark", "");
  await page.goto(`${url}?${params}`);
  const card = page.locator("brewery-card");
  await card.locator(".recipes .recipe-row").click();

  const panels = card.locator("ha-expansion-panel");
  await panels.first().getByRole("button").first().click();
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

  await panels.nth(1).getByRole("button").first().click();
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

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--no-sandbox"],
  });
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
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
