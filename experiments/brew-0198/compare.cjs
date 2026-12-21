const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");
const root = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const variant = process.env.BREW_POC || "baseline";
const tags = [
  "wa-select",
  "wa-option",
  "wa-dropdown",
  "wa-icon",
  "wa-popup",
  "ha-select",
  "ha-input",
  "ha-control-select-menu",
];
const states = JSON.parse(fs.readFileSync(process.env.BREW_MEASUREMENT_STATES, "utf8"));
const longName =
  "Hydrometer SG 20 °C — Vinoferm 013.007.0 · Professional narrow-range glass instrument";
for (const command of states.boil.commands.filter(({ name }) =>
  ["measure_sample", "measure_end_sample"].includes(name),
)) {
  command.form.schema.unshift({
    name: "hydrometer_instrument",
    label_key: "brew.sample.hydrometer",
    required: command.name === "measure_end_sample",
    selector: {
      select: {
        options: [
          { value: "hydrometer_sg_20c", label: longName },
          { value: "second", label: "Second hydrometer" },
        ],
      },
    },
  });
}

async function run(context, order, matrix) {
  const page = await context.newPage();
  await page.setViewportSize({ width: matrix.width, height: 980 });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.addInitScript((names) => {
    window.registration = [];
    const define = customElements.define;
    customElements.define = function (name, constructor, options) {
      if (names.includes(name) || name.startsWith("wa-"))
        window.registration.push([name, Boolean(this.get(name))]);
      return define.call(this, name, constructor, options);
    };
  }, tags);
  await page.route("**/measurement-states.json", (route) => route.fulfill({ json: states }));
  await page.route("**/card/*", (route) =>
    route.fulfill({
      path: path.join(
        __dirname,
        "build",
        variant,
        new URL(route.request().url()).pathname.split("/").pop(),
      ),
    }),
  );
  await page.route("**/fixture.js", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      'import "./modules.js";\nimport "./card/brewery-card.js";',
      `await import("${order === "cardFirst" ? "./card/brewery-card.js" : "./modules.js"}");
window.first = Object.fromEntries(${JSON.stringify(tags)}.map(name => [name, Boolean(customElements.get(name))]));
await import("${order === "cardFirst" ? "./modules.js" : "./card/brewery-card.js"}");
${variant === "menu" ? '(await import("./runtime.js")).load(50237);' : ""}`,
    );
    const withPending = body.replace(
      "if (measurementStates) {",
      `if (measurementStates) {
        if (msg.action === "measure_sample") {
          return new Promise((resolve, reject) => {
            window.fixture.refuse = () => reject({ code: "unauthorized" });
            window.fixture.settle = () => resolve({
              outcome: "applied", state: { ...state, revision: state.revision + 1 },
            });
          });
        }`,
    );
    await route.fulfill({ response, body: withPending });
  });
  const locale = matrix.lang === "en";
  await page.goto(root + `?brew&measurements&lang=${matrix.lang}${matrix.dark ? "&dark" : ""}`);
  const card = page.locator("brewery-card");
  try {
    await card.locator(".batches ha-list-item-button").click();
    await card.getByText(locale ? "Open brew" : "Открыть варку", { exact: true }).click();
    await card
      .locator(".commands")
      .getByRole("button", {
        name: locale ? "Measure sample" : "Измерить пробу",
        exact: true,
      })
      .click();
  } catch (error) {
    const detail = await page.evaluate(() => ({
      registration: window.registration,
      first: window.first,
      text: document.querySelector("brewery-card")?.shadowRoot?.textContent?.trim().slice(-700),
    }));
    await page.close();
    return { order, matrix, errors, failure: error.message, ...detail };
  }
  await page.evaluate((size) => {
    document.documentElement.style.fontSize = size + "px";
  }, matrix.size);
  const form = card.locator("form");
  const field = form
    .locator(variant === "baseline" ? "ha-selector" : variant === "menu" ? ".poc-menu" : ".poc-wa")
    .last();
  await field.waitFor();
  const trigger =
    variant === "menu"
      ? field.locator("button")
      : field.getByRole("combobox").or(field.getByRole("button")).first();
  const result = await page.evaluate(
    (names) => ({
      first: window.first,
      final: Object.fromEntries(names.map((name) => [name, Boolean(customElements.get(name))])),
      registration: window.registration,
    }),
    tags,
  );
  const screenshot = (state) =>
    form.screenshot({
      path: path.join(
        __dirname,
        "screens",
        `${variant}-${matrix.lang}-${matrix.width}-${matrix.dark ? "dark" : "light"}-${matrix.size}-${state}.png`,
      ),
    });
  await screenshot("empty");
  const empty = await field.ariaSnapshot();

  await trigger.focus();
  const keys = {};
  async function key(name) {
    await page.keyboard.press(name);
    await page.waitForTimeout(170);
    keys[name] = await field.ariaSnapshot();
  }
  if (locale && matrix.size === 16) {
    await key("Tab");
    await key("Shift+Tab");
    await trigger.focus();
    await key("Space");
    await key("ArrowDown");
    await key("Escape");
    await trigger.focus();
    await key("Enter");
    await key("ArrowDown");
    await key("Enter");
  }
  const value = await field.evaluate((element) => element.value);
  const selected = await field.ariaSnapshot();
  const focusAfterSelection = await field.evaluate((element) => element.matches(":focus-within"));
  await trigger.click();
  const longOption = field.getByText(longName, { exact: true }).last();
  if (await longOption.isVisible()) await longOption.click();
  const longSelected = await field.ariaSnapshot();
  if ((await field.ariaSnapshot()).includes("menu:")) await page.keyboard.press("Escape");
  await screenshot("selected");
  const triggerMetrics = await trigger.evaluate((element) => {
    const css = getComputedStyle(element);
    const label = element.querySelector(".value");
    return {
      height: element.getBoundingClientRect().height,
      font: css.fontSize,
      color: css.color,
      padding: css.padding,
      labelWidth: label?.clientWidth,
      labelScroll: label?.scrollWidth,
    };
  });
  const geometry = await form.evaluate((node) => {
    const view = (element) => {
      const css = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return {
        width: bounds.width,
        height: bounds.height,
        scrollWidth: element.scrollWidth,
        font: css.fontSize,
        border: css.border,
        padding: css.padding,
        background: css.backgroundColor,
      };
    };
    return {
      viewport: innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      form: view(node),
      controls: [
        ...node.querySelectorAll("ha-input, ha-selector, wa-select, ha-control-select-menu"),
      ].map(view),
    };
  });
  const writes = await page.evaluate(() =>
    calls.filter(({ type }) => type === "brewery/brews/execute"),
  );
  assert.equal(writes.length, 0, "Opening and using a selector must not send execute");
  const ws = {};
  if (locale && matrix.size === 16) {
    const input = form.getByRole("textbox").first();
    const confirm = form.getByRole("button", { name: "Confirm", exact: true });
    const commands = () =>
      page.evaluate(() =>
        calls
          .filter(({ type }) => type === "brewery/brews/execute")
          .map(({ action, values }) => ({ action, values })),
      );
    await input.fill("1.0500");
    await form.getByRole("textbox").nth(1).fill("20");
    await confirm.click();
    await page.waitForFunction(() => typeof fixture.refuse === "function");
    ws.pending = await trigger.isDisabled();
    await page.evaluate(() => fixture.refuse());
    await confirm.waitFor();
    await page.waitForFunction(() =>
      [...document.querySelector("brewery-card").shadowRoot.querySelectorAll("[role=alert]")].some(
        (element) => element.textContent.trim(),
      ),
    );
    ws.error = await form.ariaSnapshot();
    ws.retainedReading = await input.inputValue();
    await confirm.click();
    await page.evaluate(() => fixture.settle());
    await form.waitFor({ state: "hidden" });
    ws.commands = await commands();
    assert.equal(ws.commands.length, 2);
    assert.deepEqual(ws.commands[0], ws.commands[1]);
  }
  const followup = {};
  if (process.env.BREW_DIRECTED && locale && matrix.size === 16) {
    await card
      .locator(".commands")
      .getByRole("button", { name: "Measure sample", exact: true })
      .click();
    await trigger.click();
    await field.getByText(longName, { exact: true }).last().click();
    if ((await field.ariaSnapshot()).includes("menu:")) await page.keyboard.press("Escape");
    followup.optionalSelected = await field.ariaSnapshot();
    if (variant === "baseline") {
      await field.getByRole("button").last().click();
      followup.cleared = await field.evaluate((element) => element.value ?? null);
      await trigger.click();
      await field.getByText(longName, { exact: true }).last().click();
      followup.reselected = await field.evaluate((element) => element.value);
    }
    await card.getByRole("radio", { name: "Measure end-of-boil sample", exact: true }).click();
    followup.required = await field.evaluate((element) => element.required);
    followup.requiredAX = await field.ariaSnapshot();
    followup.executeCount = await page.evaluate(
      () => calls.filter(({ type }) => type === "brewery/brews/execute").length,
    );
  }
  await page.close();
  return {
    order,
    matrix,
    ...result,
    errors,
    empty,
    selected,
    longSelected,
    focusAfterSelection,
    value,
    keys,
    geometry,
    triggerMetrics,
    writes,
    ws,
    followup,
  };
}

(async () => {
  const compact = { lang: "en", width: 320, dark: false, size: 16 };
  const matrices = process.env.BREW_EDGE
    ? [{ lang: "ru", width: 360, dark: true, size: 28 }]
    : process.env.BREW_FULL_MATRIX
      ? [320, 360].flatMap((width) =>
          ["en", "ru"].flatMap((lang) =>
            [false, true].flatMap((dark) =>
              [14, 16, 28].map((size) => ({ width, lang, dark, size })),
            ),
          ),
        )
      : [compact];
  const cases = matrices.map((matrix) => ["haFirst", matrix]);
  if (variant === "fork" || variant === "upstream") cases.push(["cardFirst", compact]);
  const results = [];
  let version;
  for (const [order, matrix] of cases) {
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
      args: [
        "--no-sandbox",
        "--no-proxy-server",
        "--single-process",
        "--no-zygote",
        "--disable-gpu",
      ],
    });
    try {
      version = browser.version();
      results.push(await run(await browser.newContext(), order, matrix));
    } catch (error) {
      results.push({ order, matrix, failure: error.message });
    } finally {
      await browser.close();
    }
  }
  console.log(JSON.stringify({ variant, chromium: version, results }, null, 2));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
