const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const url = "http://127.0.0.1:4158/frontend/test-fixtures/numeric-rows/";
const afterLayout = (page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
const field = (page, name) => page.locator(`[data-draft-focus="${name}"]`);
const row = (page, name) => page.locator(`[data-form-row="${name}"]`);
const real = (page, name) =>
  field(page, name)
    .locator("input")
    .or(page.locator(`input[data-draft-focus="${name}"]`));

async function open(page, mode, form, size) {
  await page.goto(`${url}?mode=${mode}`);
  await page.waitForFunction(() => window.matrix);
  await page.evaluate(([form, size]) => window.matrix.mount(form, "en", size), [form, size]);
  await page.locator("form .confirm").waitFor();
  await afterLayout(page);
}

async function fits(control, size) {
  const result = await control.evaluate((element) => {
    const style = getComputedStyle(element);
    const canvas = document.createElement("canvas").getContext("2d");
    canvas.font = style.font;
    return {
      font: style.fontSize,
      text: canvas.measureText(element.value).width,
      input: element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      right: element.getBoundingClientRect().right,
      viewport: innerWidth,
    };
  });
  assert.equal(result.font, `${size}px`);
  assert.ok(result.input >= result.text && result.right <= result.viewport, JSON.stringify(result));
  return result;
}

async function paired(page) {
  await page.setViewportSize({ width: 360, height: 1100 });
  await open(page, "", "pre-boil sample", 16);
  const fields = row(page, "hydrometer").locator(":scope > .field");
  const input = real(page, "hydrometer");
  const temp = real(page, "hydrometer_temperature");
  const raw = "12,345678901234";
  const method = row(page, "hydrometer").locator(".row-help");
  const methodText = await method.textContent();
  await input.fill(raw);
  await input.evaluate((element) => element.setSelectionRange(3, 5));
  const original = await input.elementHandle();
  async function check(width, stacked, expectedMethod = methodText) {
    await page.setViewportSize({ width, height: 1100 });
    await afterLayout(page);
    const [left, right, help] = await Promise.all([
      fields.nth(0).boundingBox(),
      fields.nth(1).boundingBox(),
      method.boundingBox(),
    ]);
    assert.ok(Math.abs(left.width - right.width) < 1, JSON.stringify([left, right]));
    assert.equal(right.y > left.y, stacked, JSON.stringify([left, right]));
    assert.ok(help.y >= Math.max(left.y + left.height, right.y + right.height));
    assert.equal(await method.textContent(), expectedMethod);
    assert.ok(await input.evaluate((element, old) => element === old, original));
    assert.deepEqual(
      await input.evaluate((element) => [
        element.value,
        element.selectionStart,
        element.selectionEnd,
        element.matches(":focus"),
      ]),
      [raw, 3, 5, true],
    );
    await fits(input, 16);
  }
  await check(360, false);
  await check(320, true);
  await page.evaluate(() => window.matrix.locale("ru", "decimal_comma"));
  const russianMethod = await method.textContent();
  assert.notEqual(russianMethod, methodText);
  await check(320, true, russianMethod);
  await page.evaluate(() => window.matrix.locale("en", "comma_decimal"));
  await check(360, false);
  await page.keyboard.press("Tab");
  assert.ok(await temp.evaluate((element) => element.matches(":focus")));
  await page.locator("form .confirm").click();
  assert.equal(
    (await page.evaluate(() => window.matrix.submissions))[0].hydrometer,
    Number(raw.replace(",", ".")),
  );
}

async function labelsAndFallback(page) {
  await page.setViewportSize({ width: 320, height: 1100 });
  await open(page, "", "single historical volume", 28);
  const required = real(page, "volume");
  await required.fill("12,34567890123456");
  assert.ok(
    await required.evaluate(
      (element) => element.required && !element.hasAttribute("aria-required"),
    ),
  );
  assert.match(await required.ariaSnapshot(), /\[required\]/);
  await page.keyboard.press("Tab");
  assert.ok(
    !(await field(page, "volume")
      .locator("..")
      .evaluate((element) => element.matches(":focus-within"))),
  );
  await open(page, "", "pre-boil sample", 16);
  const standalone = real(page, "refractometer");
  const shell = field(page, "refractometer").locator("..");
  await shell.locator('.start[slot="start"]').click();
  assert.ok(await standalone.evaluate((element) => element.matches(":focus")));
  await page.locator("#shell").evaluate((element) => {
    element.style.fontSize = "28px";
  });
  await standalone.fill("12,34567890123456");
  await page.locator("form .confirm").focus();
  await shell.locator(".heading").click();
  assert.ok(await standalone.evaluate((element) => element.matches(":focus")));
  await fits(standalone, 28);
  assert.match(await standalone.ariaSnapshot(), /RHB-32 ATC/);
  await page.keyboard.press("Tab");
  assert.ok(!(await shell.evaluate((element) => element.matches(":focus-within"))));

  for (const mode of ["no-reflection", "no-wa-input"]) {
    await open(page, mode, "pre-boil sample", 28);
    if (mode === "no-wa-input") {
      await page.evaluate(async () => {
        window.matrix.missingWaInput(false);
        await window.matrix.mount("pre-boil sample", "en", 28);
      });
      await page.locator("form .confirm").waitFor();
      await field(page, "hydrometer").locator("input").fill("12,34567890123456");
    }
    const fallback = page.locator('input[data-draft-focus="hydrometer"]');
    if (mode === "no-reflection") await fallback.fill("12,34567890123456");
    await page.evaluate((mode) => {
      if (mode === "no-wa-input") window.matrix.missingWaInput(true);
      return window.matrix.error("hydrometer", "brew.sample.temperature_required");
    }, mode);
    await fallback.waitFor();
    const reading = fallback;
    const group = row(page, "hydrometer");
    await group.getByText("Enter the hydrometer sample temperature.", { exact: true }).waitFor();
    assert.equal(await reading.getAttribute("aria-invalid"), "true");
    assert.ok(await reading.evaluate((element) => element.matches(":focus")));
    const width = await fits(reading, 28);
    assert.equal(await reading.inputValue(), "12,34567890123456");
    assert.ok(await group.locator(".row-help").isVisible());
    await reading.fill("12.34567890123457");
    assert.equal(await reading.getAttribute("aria-invalid"), "false");
    assert.equal(await reading.inputValue(), "12.34567890123457");
    await fits(reading, 28);
    console.log(`Native fallback ${mode}: ${width.input}px / ${width.text.toFixed(2)}px`);
  }
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--no-sandbox"],
  });
  try {
    const page = await browser.newPage();
    await paired(page);
    await labelsAndFallback(page);
    console.log("Directed BREW-0175 review checks passed on HA Frontend");
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
