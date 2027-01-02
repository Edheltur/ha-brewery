const assert = require("node:assert/strict");
const { launch } = require("@ha-brewery/visual-tools");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const primarySelector = ".transitions > .transition > ha-button";
const recipePrimary = { en: "Plan a batch", ru: "Запланировать партию" };
const menus = {
  en: {
    brew: ["Add note", "Open report", "Open log", "Cancel brew"],
    recipe: ["Update from BeerJSON", "Export BeerJSON", "Delete recipe"],
  },
  ru: {
    brew: ["Добавить заметку", "Открыть отчёт", "Открыть журнал", "Отменить варку"],
    recipe: ["Обновить из BeerJSON", "Экспортировать BeerJSON", "Удалить рецепт"],
  },
};

async function geometry(button, expected) {
  await button.getByText(expected, { exact: true }).waitFor();
  const result = await button.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const label = element.shadowRoot.querySelector('[part="label"]');
    const text = [...(element.querySelector(".command-label") ?? element).childNodes].find(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
    );
    const range = new Range();
    const start = text.textContent.search(/\S/);
    range.setStart(text, start);
    range.setEnd(text, text.textContent.trimEnd().length);
    const lines = [...range.getClientRects()];
    const labelRect = label.getBoundingClientRect();
    const indicator = element.querySelector(".command-indicator")?.getBoundingClientRect();
    const row = element.parentElement.getBoundingClientRect();
    const temperature = element.parentElement.matches(".sparge-portion")
      ? element.nextElementSibling.getBoundingClientRect()
      : null;
    const overlaps = (a, b) =>
      a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
    const inside = (a, b) =>
      a.left >= b.left - 1 &&
      a.right <= b.right + 1 &&
      a.top >= b.top - 1 &&
      a.bottom <= b.bottom + 1;
    const relative = (box) => [box.left - row.left, box.top - row.top, box.width, box.height];
    return {
      width: rect.width,
      height: rect.height,
      parentWidth: element.parentElement.clientWidth,
      label: text.textContent.trim(),
      lines: lines.length,
      font: Number.parseFloat(getComputedStyle(label).fontSize),
      fits:
        rect.left >= 0 &&
        rect.right <= innerWidth &&
        lines.every(
          (line) =>
            line.width > 0 &&
            line.height > 0 &&
            line.left >= labelRect.left - 1 &&
            line.right <= labelRect.right + 1 &&
            line.top >= rect.top - 1 &&
            line.bottom <= rect.bottom + 1,
        ),
      indicator: indicator && [indicator.width, indicator.height],
      portion: temperature && {
        button: relative(rect),
        temperature: relative(temperature),
        indicator: relative(indicator),
        fits:
          inside(rect, row) &&
          inside(temperature, row) &&
          inside(indicator, rect) &&
          !overlaps(rect, temperature) &&
          lines.every((line) => !overlaps(line, indicator)),
        wraps: temperature.top >= rect.bottom - 1 || lines.length > 1,
      },
    };
  });
  assert.equal(result.label, expected);
  assert.ok(result.fits && result.lines > 0, JSON.stringify(result));
  return result;
}

async function actionGeometry(page, button, expected, large, checkPending = false, accessibleName) {
  const before = await geometry(button, expected);
  assert.ok(
    before.height >= 44 &&
      (accessibleName ? before.portion?.fits : Math.abs(before.width - before.parentWidth) <= 1),
    JSON.stringify(before),
  );
  assert.deepEqual(before.indicator, [24, 24]);
  assert.ok(before.font >= (large ? 24 : 12), JSON.stringify(before));
  if (!checkPending) return;
  if (accessibleName) {
    const native = button.getByRole("button", { name: accessibleName, exact: true });
    assert.equal(await native.evaluate((element) => element.localName), "button");
    await native.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    assert.ok(await native.evaluate((element) => element.getRootNode().activeElement === element));
    await page.keyboard.press("Enter");
  } else {
    await button.getByRole("button").click();
  }
  await button.locator("ha-spinner").waitFor();
  await button.locator('button[part~="base"]').evaluate((element) => element.click());
  assert.equal(await button.getAttribute("aria-busy"), "true");
  assert.deepEqual(await geometry(button, expected), before);
  await page.evaluate(() => window.fixture.settle());
  await button.locator("ha-spinner").waitFor({ state: "detached" });
  assert.deepEqual(await geometry(button, expected), before);
}

function actionRow(card, label) {
  return card.locator(`.commands ha-button:has(.command-label:text-is(${JSON.stringify(label)}))`);
}

async function explainedAction(
  card,
  label,
  expected,
  dark,
  { disabled = false, warning = false, blockingCode, cardBackground } = {},
) {
  const button = actionRow(card, label);
  const native = button.getByRole("button", { name: label, exact: true });
  const detail = button.locator(".command-detail").first();
  await detail.waitFor();
  const visible = warning ? button.locator(".message.warning > span[aria-hidden=true]") : detail;
  await visible.filter({ hasText: expected }).waitFor();
  assert.equal(await native.evaluate((element) => element.matches('button[part~="base"]')), true);
  assert.equal(await native.isDisabled(), disabled);
  const style = await native.evaluate((control) => {
    const host = control.getRootNode().host;
    const label = host.querySelector(".command-label").getBoundingClientRect();
    const explanation = host.querySelector(".command-details");
    const box = control.getBoundingClientRect();
    const icon = host.querySelector('ha-icon[slot="start"]').getBoundingClientRect();
    const details = explanation.getBoundingClientRect();
    const walker = document.createTreeWalker(explanation, NodeFilter.SHOW_TEXT);
    const lines = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent.trim() || node.parentElement.closest(".accessible")) continue;
      const range = new Range();
      range.selectNodeContents(node);
      lines.push(...range.getClientRects());
    }
    return {
      height: box.height,
      alignment: label.left - details.left,
      iconBefore: icon.right <= label.left + 1 && icon.top < label.bottom,
      opacity: [getComputedStyle(host).opacity, getComputedStyle(control).opacity],
      gap: details.top - label.bottom,
      fits: lines.every((line) => line.right <= box.right + 1 && line.bottom <= box.bottom + 1),
      color: getComputedStyle(explanation).color,
    };
  });
  assert.ok(style.height >= 44 && style.iconBefore && style.fits, JSON.stringify(style));
  assert.ok(
    Math.abs(style.alignment) <= 1 && style.gap >= -1 && style.gap < 8,
    JSON.stringify(style),
  );
  assert.deepEqual(style.opacity, ["1", "1"]);
  assert.equal(style.color, dark ? "rgb(187, 187, 187)" : "rgb(85, 85, 85)");
  const alert = button.locator(".command-detail .message.warning");
  assert.equal(await alert.count(), Number(warning));
  assert.equal(await button.locator('[role="alert"]').count(), 0);
  if (warning) {
    assert.equal(await alert.getAttribute("role"), null);
    assert.equal(await alert.locator(":scope > span[aria-hidden=true]").count(), 1);
    assert.equal(await alert.locator(":scope > .accessible").count(), 1);
    const icon = alert.locator("ha-icon");
    assert.equal(await icon.evaluate((element) => element.icon), "mdi:alert-outline");
    assert.deepEqual(
      await alert.evaluate((element) => [
        getComputedStyle(element).color,
        getComputedStyle(element.querySelector("ha-icon")).color,
      ]),
      dark ? ["rgb(238, 238, 238)", "rgb(255, 190, 75)"] : ["rgb(34, 34, 34)", "rgb(165, 86, 0)"],
    );
  }
  const reason = button.locator(".command-blocking-reason");
  assert.equal(await reason.count(), Number(Boolean(blockingCode)));
  if (blockingCode) {
    assert.equal(await reason.getAttribute("data-code"), blockingCode);
    assert.equal((await reason.textContent()).trim(), expected);
    assert.equal(await button.locator(".command-details ha-icon").count(), 0);
    const metrics = await reason.evaluate(async (node) => {
      const host = node.closest("ha-button");
      const base = host.shadowRoot.querySelector('button[part~="base"]');
      const label = host.shadowRoot.querySelector('[part="label"]').getBoundingClientRect();
      const bounds = base.getBoundingClientRect();
      const range = new Range();
      range.selectNodeContents(node);
      const lines = [...range.getClientRects()];
      const color = getComputedStyle(node).color;
      // Follow the rendered slot/shadow ancestry to the first painted background.
      let surface = node;
      let background = getComputedStyle(surface).backgroundColor;
      while (surface.localName !== "ha-card" && background === "rgba(0, 0, 0, 0)") {
        surface = surface.assignedSlot ?? surface.parentElement ?? surface.getRootNode().host;
        if (!surface) throw new Error("Missing painted background for the blocking reason");
        background = getComputedStyle(surface).backgroundColor;
      }
      // Registration and the override can both start HA's card background transition.
      await Promise.all(
        surface
          .getAnimations()
          .filter((animation) => animation.transitionProperty === "background-color")
          .map((animation) => animation.finished),
      );
      background = getComputedStyle(surface).backgroundColor;
      const pixel = document.createElement("canvas").getContext("2d");
      function luminance(css) {
        pixel.fillStyle = css;
        pixel.fillRect(0, 0, 1, 1);
        return [...pixel.getImageData(0, 0, 1, 1).data]
          .slice(0, 3)
          .reduce((sum, channel, index) => {
            const value = channel / 255;
            return (
              sum +
              [0.2126, 0.7152, 0.0722][index] *
                (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
            );
          }, 0);
      }
      const levels = [luminance(color), luminance(background)].sort((a, b) => b - a);
      return {
        color,
        background,
        surface: surface.localName,
        baseBackground: getComputedStyle(base).backgroundColor,
        font: parseFloat(getComputedStyle(node).fontSize),
        lines: lines.length,
        contrast: (levels[0] + 0.05) / (levels[1] + 0.05),
        fits:
          bounds.left >= 0 &&
          bounds.right <= innerWidth &&
          lines.every(
            (line) =>
              Math.abs(line.left - label.left) <= 1 &&
              line.right <= label.right + 1 &&
              line.top >= bounds.top - 1 &&
              line.bottom <= bounds.bottom + 1,
          ),
      };
    });
    assert.ok(
      metrics.fits && metrics.lines > 0 && metrics.contrast >= 4.5,
      JSON.stringify(metrics),
    );
    assert.equal(metrics.color, dark ? "rgb(255, 147, 66)" : "rgb(201, 78, 0)");
    assert.equal(metrics.baseBackground, "rgba(0, 0, 0, 0)");
    assert.equal(metrics.surface, "ha-card");
    assert.equal(
      metrics.background,
      cardBackground ?? (dark ? "rgb(32, 32, 32)" : "rgb(255, 255, 255)"),
    );
    const enlarged = new URL(card.page().url()).searchParams.has("large");
    if (enlarged) {
      assert.ok(metrics.font >= 20, JSON.stringify(metrics));
      if (blockingCode === "no_sample_instruments")
        assert.ok(metrics.lines > 1, JSON.stringify(metrics));
    }
  }
  return { button, native };
}

async function checkActionDetails(page, card, lang, dark) {
  await page.evaluate(async () => {
    const { registerCard } = await import("/modules.js");
    registerCard();
  });
  const ru = lang === "ru";
  const width = (await card.boundingBox()).width;
  const label = (stage, action) =>
    page.evaluate(([stage, action]) => window.fixture.label(stage, action), [stage, action]);
  const message = (key) => page.evaluate((key) => window.fixture.message(key), key);
  const brewMessage = (key) => message(`brew.messages.${key}`);
  const cancelForm = () =>
    card
      .locator("form")
      .getByRole("button", {
        name: ru ? "Отмена" : "Cancel",
        exact: true,
      })
      .press("Enter");
  const checkFocus = async (control) => {
    await control.waitFor();
    await page.waitForFunction(
      (element) => element.getRootNode().activeElement === element,
      await control.elementHandle(),
    );
  };
  const writes = () =>
    page.evaluate(() => calls.filter(({ type }) => type === "brewery/brews/execute").length);
  const baseline = await writes();
  const preBoilGravity = await label("lautering", "measure_pre_boil_sample");
  const unavailable = await message("brew.sample.no_instruments");
  const warningLabel = await brewMessage("warning_label");
  const gravityHint = await message("process.hints.pre_boil_gravity_hint");
  await page.evaluate(() => window.fixture.setActionDetails("lautering", "sampleAvailable"));
  const available = await explainedAction(card, preBoilGravity, gravityHint, dark);
  await available.button.locator(".command-detail").tap();
  const reading = card.locator("form input");
  await reading.waitFor();
  assert.ok(await reading.isEditable());
  await cancelForm();
  await checkFocus(available.native);

  await page.evaluate(() => window.fixture.setActionDetails("lautering"));
  const gravity = await explainedAction(card, preBoilGravity, unavailable, dark, {
    disabled: true,
    blockingCode: "no_sample_instruments",
  });
  assert.equal(
    await gravity.native.getAttribute("aria-description"),
    `${warningLabel} · ${unavailable}`,
  );
  if (!dark && !ru && width === 320) {
    const surface = card.locator("ha-card.card:has(.command-blocking-reason)");
    const previousStyle = await surface.getAttribute("style");
    await surface.evaluate((element) =>
      element.style.setProperty("--ha-card-background", "#fefefe"),
    );
    try {
      await explainedAction(card, preBoilGravity, unavailable, dark, {
        disabled: true,
        blockingCode: "no_sample_instruments",
        cardBackground: "rgb(254, 254, 254)",
      });
    } finally {
      await surface.evaluate((element, style) => {
        if (style === null) element.removeAttribute("style");
        else element.setAttribute("style", style);
      }, previousStyle);
    }

    const fallback = await gravity.button
      .locator(".command-blocking-reason")
      .evaluate((element) => {
        const token = "--ha-color-on-warning-quiet";
        const previousStyle = element.getAttribute("style");
        // A guaranteed-invalid custom property makes var() use its fallback here.
        element.style.setProperty(token, "initial");
        try {
          return {
            token: getComputedStyle(element).getPropertyValue(token),
            color: getComputedStyle(element).color,
            inherited: getComputedStyle(element.parentElement).color,
          };
        } finally {
          if (previousStyle === null) element.removeAttribute("style");
          else element.setAttribute("style", previousStyle);
        }
      });
    assert.equal(fallback.token, "");
    assert.equal(fallback.color, fallback.inherited);
  }
  await gravity.native.evaluate((element) => element.click());
  const volume = await explainedAction(
    card,
    await label("lautering", "measure_start_volume"),
    await message("process.hints.pre_boil_volume_hint"),
    dark,
  );
  assert.equal(await gravity.button.locator(".command-detail").count(), 1);
  assert.equal(await volume.button.locator(".command-detail").count(), 1);
  assert.equal(await gravity.button.getByText(gravityHint, { exact: true }).count(), 0);
  assert.equal(await card.locator(".commands hr").count(), 0);
  assert.equal(await card.locator("form").count(), 0);

  await page.evaluate(() => window.fixture.setActionDetails("lautering", "sampleAvailable"));
  const restored = await explainedAction(card, preBoilGravity, gravityHint, dark);
  assert.equal(await restored.native.getAttribute("aria-description"), gravityHint);

  await page.evaluate(() => window.fixture.setActionDetails("lautering", "legacyHints"));
  const oldVolume = actionRow(card, await label("lautering", "measure_start_volume"));
  await oldVolume.waitFor();
  assert.equal(await oldVolume.locator(".command-detail").count(), 0);

  const oldSample = actionRow(card, preBoilGravity);
  const oldSampleButton = oldSample.getByRole("button", { name: preBoilGravity, exact: true });
  assert.equal(await oldSample.locator(".command-detail").count(), 0);
  assert.equal(await oldSampleButton.getAttribute("aria-description"), null);
  await oldSampleButton.press("Enter");
  await reading.waitFor();
  assert.ok(await reading.isEditable());
  await cancelForm();
  await checkFocus(oldSampleButton);

  const topUpLabel = await label("boil", "add_top_up_water");
  const missing = await brewMessage("missing_dilution_inputs");
  const notNeeded = await brewMessage("dilution_not_needed");
  for (const [scenario, expected] of [
    ["fresh", (await brewMessage("recommended_top_up")).split("{amount}")[0]],
    ["belowStep", (await brewMessage("recommended_top_up")).split("{amount}")[0]],
    ["missing", missing],
    ["zeroVolume", missing],
    ["estimated", missing],
    ["stale", missing],
    ["invalidDensity", await message("ui.density.temperature_outside_correction_short")],
    ["noTarget", await brewMessage("missing_dilution_target")],
    ["atTarget", notNeeded],
    ["outOfRange", await brewMessage("density_correction_out_of_range")],
    ["belowTarget", notNeeded],
  ]) {
    await page.evaluate((scenario) => window.fixture.setActionDetails("boil", scenario), scenario);
    const topUp = await explainedAction(card, topUpLabel, expected, dark, {
      warning: scenario === "invalidDensity",
    });
    assert.equal(await topUp.button.locator(".command-detail").count(), 1);
    const description = await topUp.native.getAttribute("aria-description");
    const kettle = card.locator(".kettle");
    if (["missing", "zeroVolume", "estimated", "stale"].includes(scenario)) {
      const fields = kettle.locator("dd");
      const volume = (await fields.nth(2).innerText()).replace(/\s/g, " ");
      const unit = ru ? "л" : "L";
      assert.equal(
        volume,
        {
          missing: "—",
          zeroVolume: `0 ${unit}`,
          estimated: `≈ 25 ${unit}`,
          stale: `25 ${unit}`,
        }[scenario],
      );
      assert.equal(await kettle.locator("s").count(), scenario === "stale" ? 1 : 0);
      if (scenario === "missing" || scenario === "zeroVolume") {
        assert.equal(await fields.first().innerText(), "—");
      }
      await transferTextBounds(kettle.locator("dt, dd"));
    }
    if (scenario === "fresh") assert.match(description, /1[.,]3.*20\s*°C/);
    else if (scenario === "belowStep") {
      assert.match(description, /<\s*0[.,]1/);
      assert.ok(
        description.includes((await brewMessage("density_correction_volume")).split("{amount}")[0]),
      );
      assert.ok(description.includes(await brewMessage("density_correction_close")));
    } else if (scenario === "atTarget" || scenario === "outOfRange") {
      const target = ru ? "1,050 SG" : "1.050 SG";
      const outside = ru ? "1,005 SG" : "1.005 SG";
      const values = await card.locator(".kettle dd").allTextContents();
      assert.deepEqual(
        values.map((value) => value.trim().replace(/\s/g, " ")),
        [scenario === "atTarget" ? target : outside, target, ru ? "20 л" : "20 L", "—"],
      );
      assert.equal(await card.locator(".kettle s").count(), 0);
      const close = await brewMessage("density_correction_close");
      assert.equal(description, scenario === "atTarget" ? `${expected} · ${close}` : expected);
    } else if (scenario === "invalidDensity")
      assert.equal(
        description,
        `${warningLabel} · ${await message("ui.density.temperature_outside_correction")}`,
      );
    else assert.equal(description, expected);
    if (scenario === "missing" || scenario === "belowStep") {
      await topUp.native.press("Enter");
      const inputs = card.locator("form input");
      const [volumeInput, temperatureInput] = [inputs.nth(0), inputs.nth(1)];
      await temperatureInput.waitFor();
      assert.equal(await inputs.count(), 2);
      assert.equal(await volumeInput.inputValue(), "");
      assert.equal(await temperatureInput.inputValue(), "20");
      assert.ok(await volumeInput.isEditable());
      await cancelForm();
      await checkFocus(topUp.native);
    }
  }

  await page.evaluate(() => window.fixture.setActionDetails("boil", "invalidDensity"));
  const diagnostic = await message("ui.density.temperature_outside_correction_short");
  const idleTopUp = await explainedAction(card, topUpLabel, diagnostic, dark, { warning: true });
  const topUpDescription = await idleTopUp.native.getAttribute("aria-description");
  const plainPending = actionRow(card, await label("boil", "record_boil_conditions"));
  await plainPending.getByRole("button").press("Enter");
  await plainPending.locator("ha-spinner").waitFor();
  const pendingTopUp = await explainedAction(card, topUpLabel, diagnostic, dark, {
    warning: true,
    disabled: true,
  });
  assert.equal(await pendingTopUp.native.getAttribute("aria-description"), topUpDescription);
  assert.equal(await plainPending.locator(".command-details").count(), 0);
  assert.equal(await plainPending.getByRole("button").getAttribute("aria-description"), null);
  await page.evaluate(() => window.fixture.settle());
  await plainPending.locator("ha-spinner").waitFor({ state: "detached" });
  const settledTopUp = await explainedAction(card, topUpLabel, diagnostic, dark, { warning: true });
  assert.equal(await settledTopUp.native.getAttribute("aria-description"), topUpDescription);

  await page.evaluate(() => window.fixture.setActionDetails("boil", "belowTarget"));
  const raise = card.locator(".gravity-raise");
  const raiseTitle = await message("brew.gravity_raise.title");
  const trigger = raise.getByRole("button", { name: raiseTitle, exact: true });
  assert.equal(
    await raise.evaluate((element) => element.previousElementSibling.className),
    "command",
  );
  assert.equal(
    await raise.evaluate((element) =>
      element.previousElementSibling.querySelector(".command-label").textContent.trim(),
    ),
    topUpLabel,
  );
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  await trigger.focus();
  await trigger.press("Enter");
  await checkFocus(trigger);
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  const triggerMetrics = () =>
    trigger.evaluate((button) => ({
      bounds: button.getBoundingClientRect().toJSON(),
      viewport: { width: innerWidth, height: innerHeight },
      font: parseFloat(getComputedStyle(button).fontSize),
      moving:
        Boolean(button.getRootNode().host.closest(".expandable-section.moving")) ||
        Boolean(
          button
            .getRootNode()
            .host.closest(".gravity-raise")
            ?.querySelector(".expandable-section.moving"),
        ),
      scrollY,
    }));
  await trigger.scrollIntoViewIfNeeded();
  const duringExpansion = await triggerMetrics();
  await card.locator(".expandable-section.moving").waitFor({ state: "detached" });
  const afterExpansion = await triggerMetrics();
  await trigger.evaluate(async (button) => {
    button.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const raiseGeometry = await geometry(raise.locator("ha-button").first(), raiseTitle);
  const settled = await triggerMetrics();
  const evidence = JSON.stringify({ duringExpansion, afterExpansion, settled });
  if (width === 320 && ru && dark) console.log("Raise gravity geometry", evidence);
  assert.equal(raiseGeometry.font, 28);
  assert.equal(settled.font, 28, evidence);
  const { top, bottom, left, right, width: buttonWidth, height } = settled.bounds;
  assert.ok(buttonWidth > 0 && height > 0, evidence);
  assert.ok(left >= 0 && right <= settled.viewport.width, evidence);
  assert.ok(top >= 0 && bottom <= settled.viewport.height, evidence);
  const extract = raise.locator("form input");
  await extract.fill(ru ? "82,0" : "82");
  await raise.getByRole("button", { name: await message("brew.gravity_raise.calculate") }).click();
  const estimate = raise.getByRole("status");
  await estimate.getByText(/2[\s,]?620/).waitFor();
  assert.ok(await raise.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  assert.equal(await extract.inputValue(), ru ? "82,0" : "82");
  await trigger.press("Enter");
  await trigger.press("Enter");
  assert.equal(await extract.inputValue(), "");
  await trigger.press("Enter");

  await checkFocus(trigger);
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");

  const sample = await explainedAction(
    card,
    ru ? "Измерить пробу" : "Measure sample",
    unavailable,
    dark,
    {
      disabled: true,
      blockingCode: "no_sample_instruments",
    },
  );
  assert.equal(await sample.button.locator(".command-detail").count(), 1);
  assert.equal(
    await sample.native.getAttribute("aria-description"),
    `${warningLabel} · ${unavailable}`,
  );
  await sample.native.evaluate((element) => element.click());
  await page.evaluate(() => window.fixture.setActionDetails("boil", "sampleVariantAvailable"));
  const mixed = await explainedAction(
    card,
    ru ? "Измерить пробу" : "Measure sample",
    unavailable,
    dark,
    {
      warning: true,
    },
  );
  assert.equal(await mixed.button.locator(".command-detail").count(), 2);
  assert.match(await mixed.native.getAttribute("aria-description"), /3[.,]8/);
  await mixed.native.press("Enter");
  await cancelForm();
  await checkFocus(mixed.native);
  await page.evaluate(() => window.fixture.setActionDetails("boil", "belowTarget"));

  const plain = actionRow(card, await label("boil", "record_boil_conditions"));
  assert.equal(await plain.locator(".command-details").count(), 0);
  assert.equal(await plain.getByRole("button").getAttribute("aria-description"), null);

  const wortLabel = ru ? "Измерить сусло" : "Measure wort";
  const destination = await label("boil", "measure_end_volume");
  const wort = await explainedAction(card, wortLabel, destination, dark);
  assert.ok(
    (await wort.native.getAttribute("aria-description")).includes("Hallertauer Mittelfrüh"),
  );
  assert.equal(await wort.button.locator(".command-detail").count(), 3);
  const deadline = wort.button.locator("time");
  assert.equal(await deadline.getAttribute("datetime"), "2026-10-25T02:00:00Z");
  const detail = wort.button
    .locator(".command-detail")
    .filter({ hasText: "Hallertauer Mittelfrüh" });
  assert.ok(
    await detail.evaluate((element) => {
      const range = new Range();
      range.selectNodeContents(element);
      return range.getClientRects().length > 1;
    }),
  );
  await detail.tap();
  const options = card.locator("ha-radio-option, .measurement-destination option");
  assert.deepEqual(
    (await options.allTextContents()).map((text) => text.trim()),
    [ru ? "Промежуточный замер" : "Intermediate reading", destination],
  );
  assert.equal((await card.locator("h4[tabindex='-1']").textContent()).trim(), wortLabel);
  await cancelForm();
  await checkFocus(wort.native);

  const advice = card.locator(".boil-correction");
  const hops = card.locator(".boil-correction-hops");
  const assertReadable = async (target) => {
    const metrics = await target.evaluate((text) => {
      text.scrollIntoView({ block: "center", behavior: "instant" });
      const range = document.createRange();
      range.selectNodeContents(text);
      const lines = [...range.getClientRects()];
      const bounds = text.getBoundingClientRect();
      return {
        font: parseFloat(getComputedStyle(text).fontSize),
        fits:
          lines.length > 0 &&
          lines.every(
            ({ left, right, top, bottom, width, height }) =>
              width > 0 &&
              height > 0 &&
              left >= Math.max(0, bounds.left) - 0.5 &&
              right <= Math.min(innerWidth, bounds.right) + 0.5 &&
              top >= 0 &&
              bottom <= innerHeight,
          ),
      };
    });
    assert.deepEqual(metrics, { font: 28, fits: true });
  };
  const topUpRow = actionRow(card, topUpLabel);
  for (const [scenario, key, gravity, volume] of [
    ["boilPending", "boil_correction_pending_additions", "1.055", "34"],
    ["boilHalf", "boil_correction_fresh_gravity", "1.055", "31.5"],
    ["boilClose", "boil_correction_not_needed", "1.072", "31.5"],
  ]) {
    const expected = await brewMessage(key);
    await page.evaluate((name) => window.fixture.setActionDetails("boil", name), scenario);
    await advice.getByText(expected, { exact: true }).waitFor();
    assert.equal(await card.getByText(expected, { exact: true }).count(), 1);
    assert.equal(await topUpRow.locator(".command-detail").count(), 0);
    assert.equal(await hops.count(), 0);
    const kettle = card.locator(".kettle");
    assert.equal(await kettle.locator("s").count(), scenario === "boilHalf" ? 1 : 0);
    const local = (number) => (ru ? number.replace(".", ",") : number);
    const values = (await kettle.locator("dd").allTextContents()).map((value) =>
      value.trim().replace(/\s/g, " "),
    );
    const unit = ru ? "л" : "L";
    assert.deepEqual(values, [
      `${local(gravity)} SG`,
      `${local("1.072")} SG`,
      `${scenario === "boilHalf" ? "≈ " : ""}${local(volume)} ${unit}`,
      `${local("31.4")} ${unit}`,
    ]);
    if (scenario === "boilPending") {
      const minute = ru ? "мин" : "min";
      const firstClock = ru ? "20:25" : "08:25 PM";
      const lateClock = ru ? "21:15" : "09:15 PM";
      const timings = card.locator(".additions .addition-detail");
      const trim = (value) => value.trim().replace(/\s+/g, " ");
      assert.deepEqual((await timings.allTextContents()).map(trim), [
        `0 ${minute} · ${firstClock}`,
        `50 ${minute} · ${lateClock}`,
        `50 ${minute} · ${lateClock}`,
      ]);
      const chiller = card.locator(".operations > ha-checkbox");
      assert.equal(
        trim(await chiller.locator(".operation-detail").innerText()),
        `50 ${minute} · ${lateClock}`,
      );
      await transferTextBounds(card.locator(".addition-detail, .operation-detail"));
    }
    if (scenario === "boilClose") {
      const labels = await kettle.locator("dt").allTextContents();
      assert.equal(labels.at(-1), await brewMessage("hot_target_volume"));
      for (const field of await kettle.locator("dt, dd").all()) await assertReadable(field);
    }
  }

  for (const [scenario, current, stale] of [
    ["boilColdOnly", "—", 1],
    ["boilHotZero", ru ? "0 л" : "0 L", 0],
  ]) {
    await page.evaluate((name) => window.fixture.setActionDetails("boil", name), scenario);
    const kettle = card.locator(".kettle");
    const values = kettle.locator("dd");
    assert.equal((await values.nth(2).innerText()).trim().replace(/\s+/g, " "), current);
    assert.equal((await values.nth(3).innerText()).trim(), "—");
    assert.equal(await kettle.locator("s").count(), stale);
    assert.deepEqual(
      await kettle
        .locator("dt[aria-label]")
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label"))),
      ru
        ? ["Объём в котле при 100 °C", "Целевой объём в конце кипа при 100 °C"]
        : ["Kettle volume at 100 °C", "Target end-of-boil volume at 100 °C"],
    );
  }

  await page.evaluate(() => window.fixture.setActionDetails("boil", "boilDown"));
  await advice.getByText(/30[.,]38/).waitFor();
  assert.match(await advice.textContent(), /3[.,]57/);
  assert.match(await advice.textContent(), ru ? /потеря выхода.*1\s*л/i : /yield loss.*1\s*L/i);
  assert.equal(await topUpRow.locator(".command-detail").count(), 0);
  assert.ok((await hops.textContent()).includes(await brewMessage("boil_down_hops")));
  for (const message of [advice, hops]) await assertReadable(message.locator("span"));
  assert.equal(await card.locator(".gravity-raise").count(), 0);
  const manualLabel = await brewMessage("add_extract");
  const manualRow = actionRow(card, manualLabel);
  const manual = manualRow.getByRole("button");
  const extractIcon = manualRow.locator('ha-icon[slot="start"]');
  assert.equal(await extractIcon.evaluate((element) => element.icon), "mdi:package-variant-plus");
  assert.equal(await extractIcon.getAttribute("aria-hidden"), "true");
  assert.ok((await manual.boundingBox()).height >= 44);
  const manualWrites = () =>
    page.evaluate(() => window.calls.filter(({ type }) => type === "brewery/brews/execute").length);
  const writesBefore = await manualWrites();
  await manual.press("Enter");
  await card.locator("form input").first().waitFor();
  assert.equal(await card.locator("form input").first().inputValue(), "");
  await cancelForm();
  await checkFocus(manual);
  assert.equal(await manualWrites(), writesBefore);

  await page.evaluate(() => window.fixture.setActionDetails("boil", "legacyDensityUnavailable"));
  const reason = await message("ui.density.no_density_instruments");
  const density = await explainedAction(
    card,
    await label("boil", "measure_density"),
    await message("ui.density.no_density_instruments_short"),
    dark,
    {
      disabled: true,
      blockingCode: "no_density_instruments",
    },
  );
  assert.equal(
    await density.native.getAttribute("aria-description"),
    `${warningLabel} · ${reason}`,
  );
  assert.equal(await density.button.locator(".command-detail").count(), 1);
  await density.native.evaluate((element) => element.click());
  assert.equal(await card.locator("form").count(), 0);

  await page.evaluate(() => window.fixture.setActionDetails("preparation"));
  const prepare = await label("preparation", "prepare_brewery");
  await card.getByRole("button", { name: prepare, exact: true }).click();
  const preparationHint = await message("brew.preparation.brewery_hint");
  const instruction = card.locator(`.operations .hint:text-is(${JSON.stringify(preparationHint)})`);
  await instruction.waitFor();
  assert.ok(await instruction.evaluate((element) => !element.closest("button, ha-button")));
  assert.equal(await writes(), baseline + 1);
  console.log("PASS explained actions", width, lang, dark ? "dark" : "light");
}

const triggerSelector = 'ha-icon-button[slot="trigger"]';
const order = {
  brew: ["note", "report", "journal", "hr", "cancel"],
  recipe: ["reimport", "export", "hr", "delete"],
  planned: ["export", "reschedule", "hr", "delete"],
  active: ["export"],
  completed: ["export", "create", "hr", "delete"],
  cancelled: ["export", "hr", "delete"],
  brewing: ["journal"],
};

async function menuOrder(menu, expected) {
  assert.deepEqual(
    await menu.evaluate((element) =>
      [...element.children]
        .filter((child) => child.localName !== "ha-icon-button")
        .map((child) => child.value ?? child.localName),
    ),
    expected,
  );
}

async function triggerGeometry(menu, primaryCount) {
  const trigger = menu.locator(triggerSelector);
  await trigger.waitFor();
  const box = await trigger.boundingBox();
  assert.equal(box.width, 44, JSON.stringify(box));
  assert.ok(box.height >= 44, JSON.stringify(box));
  const row = await menu.evaluate((element) => {
    const row = element.closest(".batch-actions, .transition-actions, .planning-actions");
    return {
      right: row.getBoundingClientRect().right,
      buttons: row.querySelectorAll("ha-button[appearance=filled]").length,
    };
  });
  assert.equal(row.buttons, primaryCount);
  assert.ok(Math.abs(row.right - box.x - box.width) <= 1, JSON.stringify({ row, box }));
}

async function openMenu(page, menu, key) {
  const dropdown = await menu.elementHandle();
  await dropdown.evaluate((element) => {
    element.testShown = new Promise((resolve) =>
      element.addEventListener("wa-after-show", () => resolve(true), { once: true }),
    );
  });
  await menu.locator(triggerSelector).getByRole("button").press(key);
  await page.waitForFunction((element) => element.testShown, dropdown);
  await menu.locator("ha-dropdown-item").first().waitFor();
}

async function originalFocus(page, trigger) {
  await page.waitForFunction((element) => element.getRootNode().activeElement === element, trigger);
}

async function checkMenu(page, menu, mode, language, dark, width) {
  await triggerGeometry(menu, ["recipe", "brew", "brewing"].includes(mode) ? 1 : 0);
  const trigger = menu.locator(triggerSelector);
  const original = await trigger.elementHandle();
  const items = menu.locator("ha-dropdown-item");
  await page.mouse.move(0, 0);

  async function checkContents() {
    if (menus[language][mode]) {
      assert.deepEqual(
        (await items.allTextContents()).map((label) => label.trim()),
        menus[language][mode],
      );
    }
    for (const item of await items.all()) {
      const fits = await item.evaluate((element, viewport) => {
        const rect = element.getBoundingClientRect();
        const text = [...element.childNodes].find(
          (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
        );
        const range = new Range();
        range.setStart(text, text.textContent.search(/\S/));
        range.setEnd(text, text.textContent.trimEnd().length);
        const lines = [...range.getClientRects()];
        return (
          rect.height >= 40 &&
          rect.left >= 0 &&
          rect.right <= viewport + 1 &&
          lines.length &&
          lines.every(
            (line) =>
              line.left >= rect.left - 1 &&
              line.right <= rect.right + 1 &&
              line.top >= rect.top - 1 &&
              line.bottom <= rect.bottom + 1,
          )
        );
      }, width);
      assert.ok(fits, await item.textContent());
    }
    await menuOrder(menu, order[mode]);
    const dangerAction = order[mode].includes("hr") ? order[mode].at(-1) : undefined;
    const divider = menu.locator("hr");
    assert.equal(await divider.count(), dangerAction ? 1 : 0);
    assert.equal(await items.locator("ha-icon").count(), dangerAction ? 1 : 0);
    if (dangerAction) {
      const cancel = items.last();
      await divider.waitFor({ state: "visible" });
      const line = await divider.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const next = element.nextElementSibling.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          width: rect.width,
          height: rect.height,
          itemWidth: next.width,
          color: style.borderBlockStartColor,
        };
      });
      assert.ok(line.height === 1 && line.width >= line.itemWidth - 2, JSON.stringify(line));
      assert.equal(line.color, dark ? "rgb(85, 85, 85)" : "rgb(187, 187, 187)");
      const danger = dark ? "rgb(255, 137, 137)" : "rgb(171, 21, 21)";
      assert.equal(
        await cancel.evaluate(
          (item) => getComputedStyle(item.shadowRoot.querySelector('[part="label"]')).color,
        ),
        danger,
      );
      assert.equal(await cancel.getAttribute("variant"), "danger");
      assert.equal(
        await cancel.locator("ha-icon").evaluate((icon) => icon.icon),
        `mdi:${dangerAction}`,
      );
      await cancel.locator("ha-icon ha-svg-icon svg path").waitFor({ state: "attached" });
      assert.equal(
        await cancel.locator("ha-icon").evaluate((icon) => getComputedStyle(icon).color),
        danger,
      );
    }
  }

  for (const key of ["Enter", "Space"]) {
    await openMenu(page, menu, key);
    if (key === "Enter") await checkContents();
    await page.keyboard.press("Escape");
    await items.first().waitFor({ state: "hidden" });
    await originalFocus(page, original);
  }
}

async function openSurface(page, mode, options = {}, fixtureUrl = url) {
  const params = new URLSearchParams(options);
  if (mode === "brew") params.set("brew", "");
  else if (mode !== "recipe") params.set("batch", mode);
  await page.goto(`${fixtureUrl}?${params}`);
  const card = page.locator("brewery-card");
  await card
    .locator(mode === "recipe" ? ".recipes .recipe-row" : ".batches ha-list-item-button")
    .click({ timeout: 30_000 });
  if (mode === "brew") {
    await card.locator("#batch-tab-technology").click();
    await card
      .getByText(options.lang === "ru" ? "Открыть варку" : "Open brew", { exact: true })
      .click();
  }
  const menu = ["brew", "recipe"].includes(mode)
    ? card.locator("ha-dropdown").last()
    : card.locator("#batch-panel-overview .batch-actions ha-dropdown");
  return { card, menu };
}

async function activeItem(menu, value) {
  await menu.evaluate((element, expected) => {
    const active = element.getRootNode().activeElement;
    if (active?.closest("ha-dropdown") !== element || active.value !== expected) {
      throw Error(`Expected focus on ${expected}, got ${active?.localName} ${active?.value}`);
    }
  }, value);
  const vertical = await menu.evaluate((element) => {
    const item = element.getRootNode().activeElement.getBoundingClientRect();
    const popup = element.shadowRoot.querySelector("#menu");
    const clip = popup.getBoundingClientRect();
    return {
      top: item.top,
      bottom: item.bottom,
      visibleTop: Math.max(0, clip.top),
      visibleBottom: Math.min(innerHeight, clip.bottom),
      scrolled: popup.scrollTop > 0,
    };
  });
  assert.ok(
    vertical.top >= vertical.visibleTop - 1 && vertical.bottom <= vertical.visibleBottom + 1,
    JSON.stringify(vertical),
  );
  return vertical.scrolled;
}

async function directed(page) {
  await page.setViewportSize({ width: 344, height: 900 });
  for (const [mode, options, expected, primaries] of [
    ["recipe", { viewer: "" }, ["export"], 0],
    ["planned", { viewer: "" }, ["export"], 0],
    ["completed", { viewer: "" }, ["export"], 0],
    ["cancelled", { viewer: "" }, ["export"], 0],
    ["brew", { viewer: "" }, ["report", "journal"], 0],
    ["brew", { noCancel: "" }, ["note", "report", "journal"], 1],
  ]) {
    const { menu } = await openSurface(page, mode, options);
    const trigger = menu.locator(triggerSelector);
    const original = await trigger.elementHandle();
    await triggerGeometry(menu, primaries);
    await openMenu(page, menu, "Enter");
    await menuOrder(menu, expected);
    await page.keyboard.press("Escape");
    await originalFocus(page, original);
    console.log("PASS directed menu", mode, options);
  }

  for (const [viewportWidth, cardWidth, zoom] of [
    [320, 296, 100],
    [360, 336, 200],
    [344, 320, 100],
    [344, 320, 200],
    [384, 360, 100],
    [384, 360, 200],
  ]) {
    await page.setViewportSize({ width: viewportWidth, height: 900 });
    const { card, menu } = await openSurface(page, "planned", zoom === 200 ? { large: "" } : {});
    const trigger = menu.locator(triggerSelector);
    const original = await trigger.elementHandle();
    await openMenu(page, menu, "Enter");
    const item = menu.locator("ha-dropdown-item").first();
    const width = (await card.boundingBox()).width;
    const font = await item.evaluate((element) =>
      parseFloat(getComputedStyle(element.shadowRoot.querySelector('[part="label"]')).fontSize),
    );
    assert.equal(width, cardWidth);
    assert.equal(font, (16 * zoom) / 100);
    console.log("PASS dimensions", width, zoom, font);
    await page.keyboard.press("Escape");
    await originalFocus(page, original);
  }

  // Force the large-font menu to scroll while keeping a real HA popup and key handlers.
  await page.setViewportSize({ width: 344, height: 230 });
  const { menu } = await openSurface(page, "brew", { large: "" });
  const trigger = menu.locator(triggerSelector);
  const original = await trigger.elementHandle();
  await openMenu(page, menu, "Enter");
  await menuOrder(menu, order.brew);
  let scrolled = false;
  for (const value of ["note", "report", "journal", "cancel"]) {
    if (value !== "note") await page.keyboard.press("ArrowDown");
    scrolled = (await activeItem(menu, value)) || scrolled;
  }
  assert.ok(scrolled, "The constrained popup must exercise vertical scrolling");
  await page.keyboard.press("ArrowUp");
  await activeItem(menu, "journal");
  await page.keyboard.press("ArrowDown");
  await activeItem(menu, "cancel");
  await page.keyboard.press("Enter");
  const dialog = page.locator("brewery-transition-dialog");
  await dialog.locator('[slot="secondaryAction"]').getByRole("button").press("Enter");
  await dialog.waitFor({ state: "detached" });
  await originalFocus(page, original);
  assert.equal(
    await page.evaluate(() => calls.filter(({ type }) => type === "brewery/brews/execute").length),
    0,
  );
  console.log("PASS directed scroll and cancel brew");

  await page.setViewportSize({ width: 344, height: 900 });
  const planned = await openSurface(page, "planned");
  const plannedTrigger = planned.menu.locator(triggerSelector);
  const plannedOriginal = await plannedTrigger.elementHandle();
  await openMenu(page, planned.menu, "Space");
  await activeItem(planned.menu, "export");
  const download = page.waitForEvent("download");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => typeof accept === "function");
  await page.evaluate(() => accept());
  assert.equal((await download).suggestedFilename(), "Dry stout — 2026-10-25.json");
  await originalFocus(page, plannedOriginal);
  assert.deepEqual(
    await page.evaluate(() => calls.filter(({ type }) => type.endsWith("/export"))),
    [{ type: "brewery/batches/export", batch_id: "batch-1" }],
  );
  console.log("PASS directed keyboard export");

  await openMenu(page, planned.menu, "Enter");
  for (const value of ["reschedule", "delete"]) {
    await page.keyboard.press("ArrowDown");
    await activeItem(planned.menu, value);
  }
  await page.keyboard.press("Enter");
  const deletion = page.locator("brewery-delete-dialog");
  await deletion.locator('[slot="secondaryAction"]').getByRole("button").press("Enter");
  await deletion.waitFor({ state: "detached" });
  await originalFocus(page, plannedOriginal);
  assert.equal(
    await page.evaluate(() => calls.filter(({ type }) => type === "brewery/batches/delete").length),
    0,
  );
  console.log("PASS directed cancel batch deletion");

  for (const [mode, width, lang, message, warning] of [
    [
      "cancelled",
      320,
      "ru",
      "журнал и измерения",
      "связать созданное устройство с удалённой партией",
    ],
    ["cancelled", 360, "en", "journal and measurements", "cannot be linked to the deleted batch"],
    [
      "completed",
      320,
      "ru",
      "Удалить завершённую партию",
      "связать созданное устройство с удалённой партией",
    ],
    ["completed", 360, "en", "Delete the completed", "cannot be linked to the deleted batch"],
  ]) {
    await page.setViewportSize({ width, height: 900 });
    const { menu } = await openSurface(page, mode, {
      lang,
      large: "",
      preparedFermentation: "",
    });
    await triggerGeometry(menu, 0);
    const original = await menu.locator(triggerSelector).elementHandle();
    await openMenu(page, menu, "Enter");
    await menuOrder(menu, order[mode]);
    for (const value of order[mode].filter((value) => value !== "hr").slice(1)) {
      await page.keyboard.press("ArrowDown");
      await activeItem(menu, value);
    }
    await page.keyboard.press("Enter");
    await deletion.getByText(message, { exact: false }).waitFor();
    await deletion.getByText(warning, { exact: false }).waitFor();
    await deletion.locator('[slot="secondaryAction"]').getByRole("button").press("Enter");
    await deletion.waitFor({ state: "detached" });
    await originalFocus(page, original);
    assert.equal(
      await page.evaluate(
        () => calls.filter(({ type }) => type === "brewery/batches/delete").length,
      ),
      0,
    );
    console.log("PASS directed cancel batch deletion", mode, width, lang);
  }
}

async function additionGeometry(row) {
  return row.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const indicator = button.shadowRoot.querySelector('[part~="control"]').getBoundingClientRect();
    const lines = [
      ...button.querySelectorAll(".addition-name, .addition-amount, .addition-detail"),
    ].flatMap((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()];
    });
    return {
      size: [rect.width, rect.height],
      indicator: [
        indicator.left - rect.left,
        indicator.top - rect.top,
        indicator.width,
        indicator.height,
      ],
      fits:
        rect.left >= 0 &&
        rect.right <= innerWidth + 1 &&
        button.scrollWidth <= button.clientWidth + 1 &&
        lines.every(
          (line) =>
            line.left >= rect.left - 1 &&
            line.right <= indicator.left + 1 &&
            line.top >= rect.top - 1 &&
            line.bottom <= rect.bottom + 1,
        ),
    };
  });
}

async function amountGeometry(row) {
  return row.locator(".addition-amount").evaluate((amount) => {
    const walker = document.createTreeWalker(amount, NodeFilter.SHOW_TEXT);
    const glyphs = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange();
      for (let index = 0; index < node.length; index++) {
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const box = range.getBoundingClientRect();
        if (box.width) glyphs.push(box.top);
      }
    }
    return {
      lines: new Set(glyphs).size,
      unitAttached: glyphs.at(-1) === glyphs.at(-3),
      font: parseFloat(getComputedStyle(amount).fontSize),
      nameFont: parseFloat(getComputedStyle(amount.previousElementSibling).fontSize),
    };
  });
}

async function plannedAdditions(page, lang, width, dark, large, fixtureUrl = url) {
  await page.setViewportSize({ width, height: 900 });
  const { card } = await openSurface(
    page,
    "brew",
    {
      lang,
      visualEvidence: "",
      ...(dark && { dark: "" }),
      ...(large && { large: "" }),
    },
    fixtureUrl,
  );
  const rows = card.locator("ha-checkbox.operation.compact");
  await card.locator(".transitions").waitFor();
  const checkRows = async (count) => {
    await rows.nth(count - 1).waitFor();
    assert.equal(await rows.count(), count);
    for (const row of await rows.all()) {
      const geometry = await additionGeometry(row);
      assert.ok(geometry.fits && geometry.size[1] >= 44, JSON.stringify(geometry));
    }
  };
  const setStage = (stage) => page.evaluate((name) => window.fixture.setAdditions(name), stage);
  const revision = await setStage("boil");
  await checkRows(5);
  const ru = lang === "ru";
  const amounts = rows.locator(".addition-amount");
  const grams = ru ? "г" : "g";
  const longAmount = `${ru ? "123 456 789 012 345,6" : "123,456,789,012,345.6"} ${grams}`;
  assert.deepEqual(
    (await amounts.allTextContents()).map((value) => value.replace(/\s+/g, " ")),
    [
      `22${ru ? "," : "."}5 ${grams}`,
      `15 ${grams}`,
      `35 ${grams}`,
      ru ? "1 шт." : "1 pcs",
      longAmount,
    ],
  );
  assert.ok(
    (await rows.nth(4).getAttribute("aria-label")).replace(/\s+/g, " ").includes(longAmount),
  );
  for (const short of (await rows.all()).slice(0, 3)) {
    assert.equal((await amountGeometry(short)).lines, 1);
  }
  const longGeometry = await amountGeometry(rows.nth(4));
  assert.equal(longGeometry.font, longGeometry.nameFont);
  assert.ok(longGeometry.font >= (large ? 24 : 12));
  assert.ok(longGeometry.unitAttached);
  if (large && width <= 360) assert.ok(longGeometry.lines > 1, JSON.stringify(longGeometry));
  const primary = card.locator(primarySelector);
  const primaryWidth = await primary.evaluate((button) => {
    const { width } = button.getBoundingClientRect();
    return { width, parent: button.parentElement.clientWidth };
  });
  assert.ok(Math.abs(primaryWidth.width - primaryWidth.parent) <= 1);
  const planned = ru
    ? ["15 мин · 04:15", "45 мин · 04:45", "70 мин · 05:10", "70 мин 30 с · 05:10"]
    : ["15 min · 04:15 AM", "45 min · 04:45 AM", "70 min · 05:10 AM", "70 min 30 sec · 05:10 AM"];
  const detail = (row) => row.locator(".addition-detail").innerText();
  const checkPlanned = async () =>
    assert.deepEqual(
      (await rows.locator(".addition-detail").allTextContents())
        .slice(0, 4)
        .map((value) => value.replace(/\s+/g, " ").trim()),
      planned,
    );
  await checkPlanned();
  assert.equal(
    await detail(rows.nth(4)),
    await page.evaluate(() => window.fixture.message("process.timing.incomplete")),
  );
  assert.deepEqual(
    await rows
      .locator(".addition-name")
      .allTextContents()
      .then((names) => names.slice(1, 3)),
    ["2. Cascade", "3. Cascade"],
  );
  const row = rows.nth(2);
  assert.match(await row.getAttribute("aria-label"), /3\. Cascade.*35/);
  assert.equal(await row.getByRole("checkbox").isChecked(), false);
  await row.focus();
  const original = await row.elementHandle();
  const before = await additionGeometry(row);
  const longBefore = await additionGeometry(rows.nth(4));
  const mutations = () =>
    page.evaluate(() =>
      window.calls.filter(({ type }) =>
        ["brewery/brews/execute", "brewery/brews/delete_entry"].includes(type),
      ),
    );
  await page.keyboard.press("Space");
  await row.locator("ha-spinner").waitFor();
  await page.keyboard.press("Enter");
  assert.deepEqual(await additionGeometry(row), before);
  assert.deepEqual(await additionGeometry(rows.nth(4)), longBefore);
  assert.equal((await primary.boundingBox()).width, primaryWidth.width);
  const [request, ...duplicates] = await mutations();
  assert.equal(duplicates.length, 0);
  assert.equal(request.action, "add_hop");
  assert.equal(request.expected_revision, revision);
  assert.deepEqual(request.values, { recipe_addition_index: "4" });
  await page.evaluate(() => window.fixture.refuse());
  await row.locator("ha-spinner").waitFor({ state: "detached" });
  await originalFocus(page, original);
  assert.equal(await row.getByRole("checkbox").isChecked(), false);
  await page.evaluate(() => window.fixture.advanceBrew(76 * 60));
  await page.keyboard.press("Enter");
  await row.locator("ha-spinner").waitFor();
  await page.evaluate(() => window.fixture.settle());
  await row.locator("ha-spinner").waitFor({ state: "detached" });
  assert.equal(await row.getByRole("checkbox").isChecked(), true);
  assert.equal(await rows.nth(1).getByRole("checkbox").isChecked(), false);
  await checkPlanned();
  const subscriptions = () =>
    window.calls.filter(({ type }) => type === "brewery/brews/subscribe").length;
  const beforeReconnect = await page.evaluate(subscriptions);
  await page.evaluate(() => window.fixture.reconnect({}));
  await page.waitForFunction(
    (before) =>
      window.calls.filter(({ type }) => type === "brewery/brews/subscribe").length === before + 1,
    beforeReconnect,
  );
  await row.getByRole("checkbox", { checked: true }).waitFor();
  await checkPlanned();
  await row.focus();
  await page.keyboard.press("Enter");
  await row.locator("ha-spinner").waitFor();
  assert.equal((await mutations()).at(-1).entry_id, "addition-1");
  await page.evaluate(() => window.fixture.settle());
  await row.locator("ha-spinner").waitFor({ state: "detached" });
  await originalFocus(page, original);
  assert.deepEqual(await additionGeometry(row), before);
  assert.equal(await row.getByRole("checkbox").isChecked(), false);
  await checkPlanned();
  assert.deepEqual(await mutations(), [
    request,
    request,
    {
      type: "brewery/brews/delete_entry",
      batch_id: request.batch_id,
      expected_revision: revision + 1,
      entry_id: "addition-1",
    },
  ]);
  const longRow = rows.nth(4);
  await longRow.focus();
  const longButton = await longRow.elementHandle();
  await page.keyboard.press("Enter");
  await longRow.locator("ha-spinner").waitFor();
  await page.keyboard.press("Enter");
  assert.deepEqual(await additionGeometry(longRow), longBefore);
  assert.deepEqual(await amountGeometry(longRow), longGeometry);
  const longWrites = await mutations();
  assert.equal(longWrites.length, 4);
  assert.deepEqual(longWrites.at(-1).values, { recipe_addition_index: "5" });
  await page.evaluate(() => window.fixture.refuse());
  await longRow.locator("ha-spinner").waitFor({ state: "detached" });
  await originalFocus(page, longButton);
  assert.deepEqual(await additionGeometry(longRow), longBefore);
  await setStage("mashing");
  await checkRows(3);
  assert.match(await detail(rows.nth(1)), /2/);
  await setStage("cooling");
  await checkRows(2);
  assert.match(await detail(rows.first()), /80/);
  await setStage("transfer");
  await checkRows(1);
  assert.equal(await rows.locator(".addition-amount, .addition-detail").count(), 0);
  assert.doesNotMatch(await rows.locator(".addition-name").innerText(), /\d/);
  await page.evaluate(() => window.fixture.setAdditions("transfer", true));
  await rows.locator(".addition-detail").waitFor();
  await checkRows(1);
  assert.equal(await rows.first().getByRole("checkbox").isChecked(), true);
  assert.equal(await rows.locator(".addition-name").innerText(), "US-05");
  assert.equal(await rows.locator(".addition-amount").count(), 0);
  assert.match(await detail(rows.first()), /04:07|4:07/);
  console.log("PASS additions", lang, width, dark ? "dark" : "light", large ? "200%" : "100%");
}

async function readOnlyAdditions(page, fixtureUrl = url) {
  await page.setViewportSize({ width: 360, height: 900 });
  const { card } = await openSurface(page, "brew", { viewer: "" }, fixtureUrl);
  await card.locator(".transition-actions").waitFor();
  await page.evaluate(() => {
    window.fixture.setAdditions("boil");
    window.fixture.setBrewViewer(true);
  });
  const row = card
    .locator("ha-checkbox.operation")
    .filter({ has: page.getByRole("checkbox", { name: /3\. Cascade/ }) });
  await row.and(card.locator('ha-checkbox[aria-disabled="true"]')).waitFor();
  assert.equal(await row.getAttribute("aria-disabled"), "true");
  await row.focus();
  await page.keyboard.press("Enter");
  await row.dispatchEvent("click");
  assert.equal(
    await page.evaluate(
      () => window.calls.filter(({ type }) => type === "brewery/brews/execute").length,
    ),
    0,
  );
  console.log("PASS additions viewer");
}

async function checkBlocker(button, messages, disabled, rows) {
  const native = button.locator('button[part~="base"]');
  const expected = messages.length ? messages.join(". ") : null;
  await native.evaluate(async (control, expected) => {
    const limit = performance.now() + 4000;
    while (control.getAttribute("aria-description") !== expected && performance.now() < limit)
      await new Promise(requestAnimationFrame);
  }, expected);
  assert.equal(await native.getAttribute("aria-description"), expected);
  assert.equal(await native.evaluate((control) => control.disabled), disabled);
  assert.deepEqual(
    (await rows.locator("span[aria-hidden=true]").allTextContents()).map((value) => value.trim()),
    messages,
  );
  return native;
}

async function blockerGeometry(rows) {
  assert.ok((await rows.count()) > 0);
  assert.ok(
    await rows.first().evaluate((element) => getComputedStyle(element).fontSize === "28px"),
  );
  const results = await rows.evaluateAll((elements) =>
    elements.map((row) => {
      const visible = row.querySelector("span[aria-hidden=true]");
      const range = new Range();
      range.selectNodeContents(visible);
      const boxes = [...range.getClientRects()];
      const style = getComputedStyle(row);
      const rgb = (color) => color.match(/\d+/g).slice(0, 3).map(Number);
      const luminance = (color) =>
        rgb(color)
          .map((channel) => channel / 255)
          .map((channel) =>
            channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
          )
          .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
      const canvas = document.createElement("canvas").getContext("2d");
      canvas.fillStyle = style.getPropertyValue("--card-background-color").trim();
      const background = canvas.fillStyle
        .slice(1)
        .match(/../g)
        .map((channel) => parseInt(channel, 16));
      const levels = [luminance(style.color), luminance(background.join(","))].sort(
        (a, b) => a - b,
      );
      return {
        lines: boxes.length,
        fits: boxes.every((box) => box.left >= 0 && box.right <= innerWidth + 1),
        contrast: (levels[1] + 0.05) / (levels[0] + 0.05),
        extraFocus: row.querySelector("button, a, input, [tabindex]") !== null,
        role: row.getAttribute("role"),
      };
    }),
  );
  assert.ok(
    results.some(({ lines }) => lines > 1),
    JSON.stringify(results),
  );
  assert.ok(
    results.every(
      ({ fits, contrast, extraFocus, role }) =>
        fits && contrast >= 4.5 && !extraFocus && role === null,
    ),
    JSON.stringify(results),
  );
}

async function checkBlockerTransitions(page, dark) {
  const options = { blockers: "", large: "", ...(dark && { dark: "" }) };
  const requests = () => page.evaluate(() => calls.slice());
  const message = (key) => page.evaluate((key) => window.fixture.message(key), key);
  const admin = (allowed) => page.evaluate((allowed) => fixture.setAdmin(allowed), allowed);
  const { card: catalog } = await openSurface(page, "planned", options);
  await catalog.locator("#batch-tab-technology").click();
  await catalog.getByRole("button", { name: "Start brew", exact: true }).click();
  const confirm = catalog.locator("form ha-button.confirm");
  const startRows = catalog.locator("form .message.warning");
  const checkStart = (messages, disabled) => checkBlocker(confirm, messages, disabled, startRows);
  await checkStart([], false);
  const initialReads = (await requests()).length;
  async function startSnapshot(projection, fail = false) {
    await page.evaluate(
      ({ projection, fail }) => {
        fixture.setStartProjection(projection);
        fixture.reconnect({ fail });
      },
      { projection, fail },
    );
  }
  const scaling = await message("ui.planning.scaling_outdated");
  const water = await message("ui.planning.mineralization_missing");
  const multiple = { scaling_outdated: true, water_plan_status: "required" };
  const waterOnly = { water_plan_status: "required" };
  await startSnapshot(multiple);
  const blockedStart = await checkStart([scaling, water], true);
  await blockerGeometry(startRows);
  await blockedStart.evaluate((control) => control.click());
  await startSnapshot(waterOnly);
  await checkStart([water], true);
  await startSnapshot({});
  await checkStart([], false);
  await startSnapshot(multiple);
  await checkStart([scaling, water], true);
  await startSnapshot({}, true);
  const retry = catalog.getByRole("button", { name: "Retry", exact: true });
  await retry.waitFor();
  await checkStart([scaling, water], true);
  await retry.click();
  const start = await checkStart([], false);
  const read = { type: "brewery/batches/get", batch_id: "batch-1" };
  const grain = {
    type: "brewery/batches/preview_grain",
    recipe_id: "stout",
    expected_recipe_revision: 1,
    recipe_scale: 1,
  };
  assert.deepEqual((await requests()).slice(initialReads), [
    read,
    grain,
    read,
    grain,
    read,
    grain,
    read,
    grain,
    read,
    read,
    grain,
  ]);
  await start.click();
  await page.waitForFunction(() => calls.some(({ type }) => type === "brewery/batches/start"));
  await admin(false);
  await confirm.waitFor({ state: "detached" });
  await admin(true);
  await catalog.getByRole("button", { name: "Start brew", exact: true }).waitFor();
  assert.deepEqual(
    (await requests()).filter(({ type }) => type === "brewery/batches/start"),
    [
      {
        type: "brewery/batches/start",
        batch_id: "batch-1",
        expected_revision: 5,
        expected_recipe_revision: 1,
        instruments: [],
      },
    ],
  );

  const { card } = await openSurface(page, "brew", options);
  const transition = card.locator(primarySelector).first();
  const transitionRows = card.locator(
    ".transition .message.warning, .transfer-operation .message.warning",
  );
  const checkTransition = (messages, disabled) =>
    checkBlocker(transition, messages, disabled, transitionRows);
  const begin = (codes, deliver) =>
    page.evaluate(({ codes, deliver }) => fixture.setBlockers(codes, deliver), { codes, deliver });
  const codes = ["record_transfer", "record_transfer_yeast"];
  const descriptions = await Promise.all(
    codes.map((code) => message(`brew.blocking.transfer_${code}`)),
  );
  const missingTransfer = descriptions.slice(0, 1);
  const before = (await requests()).length;
  await begin(codes);
  const blockedTransition = await checkTransition(missingTransfer, true);
  await blockedTransition.evaluate((control) => control.click());
  await begin(codes.slice(-1));
  await checkTransition(descriptions.slice(-1), true);
  await blockerGeometry(transitionRows);
  await begin([]);
  await checkTransition([], false);
  await begin(codes);
  await checkTransition(missingTransfer, true);
  await admin(false);
  await transition.waitFor({ state: "detached" });
  await admin(true);
  await checkTransition(missingTransfer, true);
  const revision = await begin([], false);
  await page.evaluate(() => fixture.reconnect({ fail: true }));
  const reload = card.getByRole("button", { name: "Reload", exact: true });
  await reload.waitFor();
  await checkTransition(missingTransfer, true);
  await reload.click();
  await checkTransition([], false);
  await admin(false);
  await transition.waitFor({ state: "detached" });
  await admin(true);
  const next = await checkTransition([], false);
  const subscription = { type: "brewery/brews/subscribe", batch_id: "batch-1" };
  assert.deepEqual((await requests()).slice(before), [subscription, subscription]);
  await next.click();
  const dialog = page.locator("brewery-transition-dialog");
  const skipped = await page.evaluate(() => fixture.label("transfer", "measure_residual"));
  await dialog.getByText(skipped, { exact: true }).waitFor();
  await dialog.locator('[slot="secondaryAction"]').getByRole("button").press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual((await requests()).slice(before), [
    subscription,
    subscription,
    {
      type: "brewery/brews/execute",
      action: "finish_brew",
      batch_id: "batch-1",
      expected_revision: revision,
    },
  ]);
  console.log("PASS start and transition blockers, simulated WS", dark ? "dark" : "light");
}

async function transferTextBounds(subjects) {
  assert.ok(await subjects.count());
  for (const text of await subjects.all()) {
    await text.scrollIntoViewIfNeeded();
    const geometry = await text.evaluate((element) => {
      const area = element.getBoundingClientRect();
      const range = new Range();
      range.selectNodeContents(element);
      const lines = [...range.getClientRects()];
      const clipping =
        element
          .closest(".metric-card, .transfer-operation, .measurements li")
          ?.getBoundingClientRect() ?? area;
      return {
        label: element.textContent.trim(),
        font: getComputedStyle(element).fontSize,
        fits:
          lines.length > 0 &&
          lines.every(
            (line) =>
              line.width > 0 &&
              line.height > 0 &&
              line.left >= Math.max(0, clipping.left) - 1 &&
              line.right <= Math.min(innerWidth, clipping.right) + 1 &&
              line.top >= Math.max(0, area.top, clipping.top) - 2 &&
              line.bottom <= Math.min(innerHeight, area.bottom, clipping.bottom) + 2,
          ),
      };
    });
    assert.ok(
      geometry.label && geometry.fits && geometry.font === "28px",
      JSON.stringify(geometry),
    );
  }
}

async function transferCards(page, width, lang, dark, fixtureUrl = url) {
  await page.setViewportSize({ width, height: 900 });
  const { card } = await openSurface(
    page,
    "brew",
    {
      lang,
      blockers: "",
      ...(dark && { dark: "" }),
    },
    fixtureUrl,
  );
  await card.evaluate((element) => element.style.setProperty("--ha-font-size-s", "28px"));
  const phase = (value) => page.evaluate((value) => fixture.setTransferCards(value), value);
  const summary = card.locator(".transfer-summary");
  const values = summary.locator(".metric-card dd:first-of-type");
  const rows = card.locator(".transfer-operation");
  const transition = card.locator(primarySelector).first();
  const reason = (code) =>
    page.evaluate((code) => fixture.message(`brew.blocking.transfer_${code}`), code);

  await phase("empty");
  await checkBlocker(
    transition,
    [await reason("record_transfer")],
    true,
    card.locator(".transition .message.warning"),
  );
  assert.equal(await rows.count(), 0);
  assert.deepEqual(await values.allTextContents(), ["—", "—"]);
  const addLabel = lang === "ru" ? "Добавить перелив" : "Add transfer";
  const add = card.locator("ha-button").filter({ hasText: addLabel });
  await add.locator('button[part~="base"]').waitFor();
  await add.scrollIntoViewIfNeeded();
  assert.equal((await geometry(add, addLabel)).font, 28);

  await phase("one");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  assert.match(await values.nth(1).innerText(), /^0\D/);
  assert.match(
    await rows.first().locator(".fermentation-action").innerText(),
    lang === "ru" ? /нет данных/i : /no data/i,
  );
  assert.equal(await card.locator(".measurements .metric-card").count(), 1);
  const pitch = rows.first().locator("ha-checkbox");
  assert.equal(await pitch.getByRole("checkbox").isChecked(), true);
  await pitch.scrollIntoViewIfNeeded();
  assert.ok((await additionGeometry(pitch)).fits);

  await phase("partial");
  await rows.nth(1).waitFor();
  assert.deepEqual(await values.allTextContents(), ["—", "—"]);
  assert.equal(await rows.nth(1).locator(".metric-card dd").last().innerText(), "—");
  const warnings = rows.locator('[data-code="record_transfer_yeast"]');
  await checkBlocker(transition, [await reason("record_transfer_yeast")], true, warnings);
  assert.equal(await rows.first().locator('[data-code="record_transfer_yeast"]').count(), 0);
  assert.match(await card.locator(".measurements .readings").innerText(), /1[.,]055/);
  assert.equal(await card.locator(".measurements .warning").count(), 2);
  await transferTextBounds(warnings.locator("span[aria-hidden=true]"));
  await transferTextBounds(
    card.locator(
      ".measurements .warning span[aria-hidden=true], .measurements .reading-amount, .measurements .readings dd > span + span",
    ),
  );

  await phase("two");
  await card.locator(".measurements .sample-cards .metric-card").nth(1).waitFor();
  assert.match(await values.first().innerText(), /^20[.,]3/);
  assert.equal(await values.last().innerText(), "—");
  await transferTextBounds(
    card.locator(
      ".transfer-summary .metric-card dd:first-of-type, .transfer-operation header strong, .transfer-operation header time, .transfer-operation .metric-card dd, .measurements time, .measurements .sample-cards dd",
    ),
  );
  await transferTextBounds(
    card.locator(
      ".measurements .readings dt, .measurements .reading-amount, .measurements .readings dd > span + span",
    ),
  );
  await transferTextBounds(rows.first().locator("ha-checkbox .addition-detail"));
  const unpitched = rows.nth(1).locator("ha-checkbox");
  await unpitched.scrollIntoViewIfNeeded();
  assert.ok((await additionGeometry(unpitched)).fits);
  for (const command of ["measure_og_sample", "measure_residual"]) {
    const label = await page.evaluate((command) => fixture.label("transfer", command), command);
    const action = actionRow(card, label);
    await action.scrollIntoViewIfNeeded();
    assert.equal((await geometry(action, label)).font, 28);
  }
  const finishLabel = await page.evaluate(() => fixture.label("transfer", "finish_brew"));
  await transition.scrollIntoViewIfNeeded();
  assert.equal((await geometry(transition, finishLabel)).font, 28);
  console.log("PASS transfer cards", width, lang, dark ? "dark" : "light");
}

async function transferWrites(page, fixtureUrl = url) {
  await page.setViewportSize({ width: 320, height: 900 });
  const { card } = await openSurface(
    page,
    "brew",
    { blockers: "", transferWrites: "" },
    fixtureUrl,
  );
  await page.evaluate(() => fixture.setTransferCards("one"));
  const rows = card.locator(".transfer-operation");
  const warnings = rows.locator('[data-code="record_transfer_yeast"]');
  const finish = card.locator(primarySelector).first();
  const reason = await page.evaluate(() =>
    fixture.message("brew.blocking.transfer_record_transfer_yeast"),
  );
  const writes = () =>
    page.evaluate(() => calls.filter(({ type }) => type === "brewery/brews/execute"));
  const snapshot = () => page.evaluate(() => fixture.readTransferCards());
  const revision = (await snapshot()).revision;
  const add = card.getByRole("button", { name: "Add transfer", exact: true });
  await add.press("Enter");
  const form = card.locator("form");
  const name = form.getByRole("textbox", { name: "Transfer name" });
  await name.fill("Second fermenter — saved from the normal form");
  const volume = form.locator('[data-form-field="volume"] input');
  await volume.fill("6");
  assert.equal(await form.locator('[data-form-field="temperature"] input').inputValue(), "");
  await form.locator("ha-button.confirm").getByRole("button").click();
  await form.waitFor({ state: "hidden" });
  await rows
    .nth(1)
    .getByText("Second fermenter — saved from the normal form", { exact: true })
    .waitFor();
  assert.ok(await add.evaluate((element) => element.getRootNode().activeElement === element));
  assert.deepEqual(
    (await writes()).map(({ action, expected_revision }) => [action, expected_revision]),
    [["record_transfer", revision]],
  );
  assert.equal(await rows.nth(1).locator(".metric-card dd").last().innerText(), "—");
  assert.deepEqual(
    await card.locator(".transfer-summary .metric-card dd:first-of-type").allTextContents(),
    ["—", "—"],
  );
  assert.equal(await card.locator(".measurements > li").count(), 0);

  const first = rows.first().locator("ha-checkbox");
  const second = rows.nth(1).locator("ha-checkbox");
  const secondHandle = await second.elementHandle();
  const before = await additionGeometry(second);
  async function settle(accepted) {
    const heldMs = await page.evaluate(
      (accepted) => fixture.finishTransferYeast(accepted),
      accepted,
    );
    assert.ok(heldMs > 500, `Yeast ACK was held for ${heldMs} ms`);
  }

  async function toggle(row, entry_id, yeast_index) {
    await row.focus();
    const previous = await writes();
    const { revision: expected_revision } = await snapshot();
    await page.keyboard.press("Space");
    await page.waitForFunction(() => typeof fixture.finishTransferYeast === "function");
    await row.locator("ha-spinner").waitFor();
    assert.equal(await row.getAttribute("aria-busy"), "true");
    assert.equal(await row.getByRole("checkbox").isChecked(), yeast_index === "none");
    await page.keyboard.press("Enter");
    await row.evaluate((element) => element.click());
    assert.deepEqual(await writes(), [
      ...previous,
      {
        type: "brewery/brews/execute",
        batch_id: "batch-1",
        expected_revision,
        action: "record_transfer_yeast",
        values: { entry_id, yeast_index },
      },
    ]);
  }

  await checkBlocker(
    finish,
    [reason],
    true,
    rows.nth(1).locator('[data-code="record_transfer_yeast"]'),
  );
  assert.equal(await warnings.count(), 2);
  await toggle(second, "transfer-split", "0");
  assert.deepEqual(await additionGeometry(second), before);
  await originalFocus(page, secondHandle);
  await settle(false);
  await second.locator("ha-spinner").waitFor({ state: "detached" });
  await card.locator("ha-alert[alert-type=error]").waitFor();
  await originalFocus(page, secondHandle);
  assert.deepEqual(await additionGeometry(second), before);
  assert.equal(await second.getByRole("checkbox").isChecked(), false);
  assert.equal(await warnings.count(), 2);

  await toggle(second, "transfer-split", "0");
  await settle(true);
  await second.locator(".addition-detail").waitFor();
  await originalFocus(page, secondHandle);
  assert.equal(await second.getByRole("checkbox").isChecked(), true);
  await checkBlocker(finish, [reason], true, warnings);
  assert.equal(await rows.nth(1).locator('[data-code="record_transfer_yeast"]').count(), 0);
  await toggle(first, "transfer-main", "0");
  await settle(true);
  await first.locator(".addition-detail").waitFor();
  await checkBlocker(finish, [], false, warnings);
  const ready = await snapshot();
  assert.equal(ready.transferred_l, null);
  assert.equal(ready.residual_l, null);
  assert.deepEqual(ready.commands.find(({ name }) => name === "finish_brew").skipped_actions, [
    "measure_transfer_readings",
    "measure_og_sample",
    "measure_residual",
  ]);

  await toggle(second, "transfer-split", "none");
  await settle(true);
  await second.locator(".addition-detail").waitFor({ state: "detached" });
  await originalFocus(page, secondHandle);
  await checkBlocker(finish, [reason], true, warnings);
  assert.equal(await rows.first().locator('[data-code="record_transfer_yeast"]').count(), 0);
  assert.equal(await second.getByRole("checkbox").isChecked(), false);
  assert.equal((await writes()).length, 5);
  console.log("PASS directed second transfer and yeast at 320px");
}

async function exportDates(page) {
  for (const [mode, expectedDate, options] of [
    ["recipe", "", { viewer: "" }],
    ["planned", "2026-10-24", {}],
    ["completed", "2026-10-27", {}],
    ["active", "2026-10-27", {}],
    ["cancelled", "2026-10-27", {}],
    ["active", "", { missingExportStart: "" }],
  ]) {
    const { menu } = await openSurface(page, mode, { ...options, exportDates: "" });
    assert.equal(
      await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
      "UTC",
    );

    const trigger = await menu.locator(triggerSelector).elementHandle();
    await openMenu(page, menu, "Enter");
    await activeItem(menu, "export");
    const download = page.waitForEvent("download");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => typeof accept === "function");
    await page.evaluate(() => accept());
    const filename = expectedDate ? `Dry stout — ${expectedDate}.json` : "Dry stout.json";
    assert.equal((await download).suggestedFilename(), filename);
    await originalFocus(page, trigger);
    assert.deepEqual(
      await page.evaluate(() => calls.filter(({ type }) => type.endsWith("/export"))),
      mode === "recipe"
        ? [{ type: "brewery/recipes/export", recipe_id: "stout" }]
        : [{ type: "brewery/batches/export", batch_id: "batch-1" }],
    );
    console.log("PASS export filename", mode, filename);
  }
}

async function actionDetailsMatrix(fixtureUrl, withPage) {
  for (const width of [320, 360]) {
    for (const lang of ["en", "ru"]) {
      for (const dark of [false, true]) {
        await withPage(
          { viewport: { width: width + 24, height: 900 }, hasTouch: true },
          async (page) => {
            const { card } = await openSurface(
              page,
              "brew",
              {
                lang,
                large: "",
                spacingJournal: "",
                ...(dark && { dark: "" }),
              },
              fixtureUrl,
            );
            await card.evaluate((element) => {
              document.documentElement.style.fontSize = element.style.fontSize = "28px";
              element.style.setProperty("--ha-font-size-m", "28px");
              element.style.setProperty("--ha-font-size-s", "28px");
            });
            assert.deepEqual(
              await card.evaluate((element) => [
                element.getBoundingClientRect().width,
                getComputedStyle(element).fontSize,
              ]),
              [width, "28px"],
            );
            await card.locator(".measurements .sample-cards .metric-card").waitFor();
            await transferTextBounds(
              card.locator(
                ".measurements .sample-cards dd, .measurements time, .measurements .reading-amount",
              ),
            );
            const showMetrics = (name) =>
              page.evaluate((name) => window.fixture.setActiveMetrics(name), name);
            await showMetrics("mashHeating");
            const heating = card.locator(".heating-metrics");
            await heating.locator("dd").nth(2).waitFor();
            assert.match(await heating.locator("dd").first().innerText(), /25\s[лL]/);
            assert.match(await heating.locator("dd").last().innerText(), /73\s°C/);
            await transferTextBounds(heating.locator("dt, dd"));
            await showMetrics("heatActive");
            const heat = card.locator(".heat-summary");
            await heat.locator("dd").nth(1).waitFor();
            assert.match(await heat.locator("dd").first().innerText(), /0:20/);
            assert.match(await heat.locator("dd").last().innerText(), /72\s°C/);
            await transferTextBounds(heat.locator("dt, dd"));
            await showMetrics("mashEmpty");
            const ph = card.locator(".mash-ph");
            await ph.locator(".info").waitFor();
            assert.equal(await ph.locator(".hint, .warning, .success").count(), 0);
            await transferTextBounds(
              ph.locator("dt, .metric-card:first-child dd, .info span[aria-hidden=true]"),
            );
            await showMetrics("mashObserved");
            await ph.locator(".warning").waitFor();
            assert.match(await ph.locator("dd").nth(0).innerText(), /5[.,]20.*5[.,]60/);
            assert.match(await ph.locator("dd").nth(1).innerText(), /5[.,]75/);
            const labels = await page.evaluate(() => ({
              age: fixture.message("ui.planning.mash_ph_age"),
              outside: fixture.message("ui.planning.mash_ph_outside"),
            }));
            const age = await ph.locator(".hint").innerText();
            const [agePrefix, ageSuffix] = labels.age.split("{age}");
            assert.ok(age.startsWith(agePrefix) && age.endsWith(ageSuffix) && /\d/.test(age));
            assert.equal(await ph.locator(".warning").innerText(), labels.outside);
            await transferTextBounds(ph.locator("dt, dd, .warning span[aria-hidden=true]"));
            const samples = card.locator(".measurements");
            assert.equal(await samples.locator("header time[datetime]").count(), 2);
            assert.equal(await samples.locator(".warning[data-code]").count(), 1);
            assert.match(
              await samples.locator(".sample-cards .density").innerText(),
              /°P[\s\S]*SG/,
            );
            assert.match(await samples.locator(".readings").first().innerText(), /22[.,]125\s°C/);
            await transferTextBounds(
              samples.locator(
                "header strong, header time, .sample-cards dt, .sample-cards dd, .readings dt, .reading-amount, .readings dd > span + span, .warning span[aria-hidden=true]",
              ),
            );
            await page.evaluate(() => window.fixture.setStage("lautering"));
            await page.evaluate(() => window.fixture.setLastSpargePortion());
            await card.locator(".sparge-remaining dd").waitFor();
            await transferTextBounds(
              card.locator(
                ".sparge-progress .metric-card dt, .sparge-progress .metric-card dd, .sparge-line h4",
              ),
            );
            assert.deepEqual(
              await card.locator(".sparge-progress dt").allTextContents(),
              lang === "ru" ? ["Внесено", "Осталось"] : ["Added", "Remaining"],
            );
            assert.match(
              await card.locator(".sparge-total").innerText(),
              /17[.,]52\s*\/\s*18[.,]4/,
            );
            assert.match(await card.locator(".sparge-remaining dd").innerText(), /0[.,]88/);
            const portion = card.locator(".commands .sparge-portion");
            assert.match(await portion.locator(".sparge-secondary").innerText(), /80\s°C/);
            await transferTextBounds(portion.locator(".sparge-secondary"));
            await checkActionDetails(page, card, lang, dark);
          },
          lang,
        );
      }
    }
  }
}

async function main() {
  let browser;
  let context;
  const errors = [];
  async function resetBrowser(options = {}) {
    await browser?.close();
    browser = await launch(["--no-sandbox", "--disable-dev-shm-usage"]);
    context = await browser.newContext({ hasTouch: true, ...options });
  }
  async function newPage() {
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    page.on("pageerror", (error) => {
      errors.push(error.message);
      console.error(error);
    });
    return page;
  }
  try {
    if (process.argv.includes("--transfer-writes")) {
      await resetBrowser();
      await transferWrites(await newPage());
      assert.deepEqual(errors, []);
      return;
    }
    if (process.argv.includes("--transfer")) {
      for (const width of [320, 360])
        for (const lang of ["en", "ru"])
          for (const dark of [false, true]) {
            await resetBrowser();
            await transferCards(await newPage(), width, lang, dark);
          }
      assert.deepEqual(errors, []);
      return;
    }
    if (process.argv.includes("--blockers")) {
      await resetBrowser();
      for (const dark of [false, true]) {
        const page = await newPage();
        await page.setViewportSize({ width: 320, height: 900 });
        await checkBlockerTransitions(page, dark);
        await page.close();
      }
      assert.deepEqual(errors, []);
      return;
    }
    if (process.argv.includes("--diagnostics")) {
      await actionDetailsMatrix(url, async ({ viewport }, run) => {
        await resetBrowser();
        const page = await newPage();
        await page.setViewportSize(viewport);
        await run(page);
        await page.close();
      });
      assert.deepEqual(errors, []);
      return;
    }
    if (process.argv.includes("--additions")) {
      for (const width of [320, 360, 1024])
        for (const lang of ["en", "ru"]) {
          for (const dark of [false, true])
            for (const large of [false, true]) {
              await resetBrowser();
              const page = await newPage();
              await plannedAdditions(page, lang, width, dark, large);
              await page.close();
            }
        }
      await resetBrowser();
      await readOnlyAdditions(await newPage());
      assert.deepEqual(errors, []);
      return;
    }
    if (process.argv.includes("--export-dates")) {
      await resetBrowser({ timezoneId: "UTC" });
      await exportDates(await newPage());
      assert.deepEqual(errors, []);
      return;
    }
    if (process.argv.includes("--directed")) {
      await resetBrowser();
      await directed(await newPage());
      assert.deepEqual(errors, []);
      return;
    }
    for (const width of [320, 360])
      for (const lang of ["en", "ru"])
        for (const dark of [false, true])
          for (const large of [false, true])
            for (const mode of ["brew", "recipe", "planned", "active", "completed", "cancelled"]) {
              // Release the cached HA module graphs between width and language profiles.
              if (!dark && !large && mode === "brew") await resetBrowser();
              const page = await newPage();
              await page.setViewportSize({ width, height: 900 });
              const params = new URLSearchParams({ lang });
              if (dark) params.set("dark", "");
              if (large) params.set("large", "");
              if (mode === "brew") params.set("brew", "");
              else if (mode !== "recipe") params.set("batch", mode);
              await page.goto(`${url}?${params}`);
              const card = page.locator("brewery-card");
              const menu = params.has("batch")
                ? card.locator("#batch-panel-overview .batch-actions ha-dropdown")
                : card.locator("ha-dropdown").last();
              if (mode === "brew") {
                await card.locator(".batches ha-list-item-button").click();
                await card.locator("#batch-tab-technology").click();
                await card
                  .getByText(lang === "en" ? "Open brew" : "Открыть варку", { exact: true })
                  .click();
                const primary = card.locator(primarySelector);
                const stages = await page.evaluate(() => window.fixture.stages);
                assert.ok(stages.includes("mash_water_heating"));
                for (const stage of stages) {
                  const label = await page.evaluate((name) => {
                    window.fixture.setStage(name);
                    return window.fixture.label(name, window.fixture.transition(name));
                  }, stage);
                  await actionGeometry(page, primary, label, large, stage === "lautering");
                  assert.deepEqual(
                    await menu
                      .locator("ha-dropdown-item")
                      .evaluateAll((items) => items.map((item) => item.value)),
                    ["note", "report", "journal", "cancel"],
                  );
                }
                await page.evaluate(() => window.fixture.setStage("lautering"));
                const portion = card.locator(".commands .sparge-portion > ha-button");
                const temperature = card.locator(".sparge-portion .sparge-secondary");
                const at = lang === "en" ? "at" : "при";
                const checkPortion = async (label) => {
                  assert.equal((await temperature.textContent()).trim(), "80 °C");
                  await actionGeometry(page, portion, label, large, true, `${label} ${at} 80 °C`);
                };
                await checkPortion(lang === "en" ? "Add 2 L" : "Внести 2 л");
                const revision = await page.evaluate(() => window.fixture.setLastSpargePortion());
                const progress = card.locator(".sparge-progress");
                await progress.waitFor();
                const expected =
                  lang === "en"
                    ? ["17.52/ 18.4 L", "0.88 L", "At 20 °C", "Add 0.9 L"]
                    : ["17,52/ 18,4 л", "0,88 л", "При 20 °C", "Внести 0,9 л"];
                assert.equal(await progress.locator(".sparge-total").textContent(), expected[0]);
                assert.equal(
                  await progress.locator(".sparge-remaining dd").textContent(),
                  expected[1],
                );
                assert.equal(
                  await progress.locator(".sparge-line .sparge-end").first().textContent(),
                  expected[2],
                );
                await checkPortion(expected[3]);
                if (large && width === 320) {
                  // Also exercise a narrower parent within the same viewport.
                  await portion.evaluate((element) => {
                    element.parentElement.style.maxWidth = "160px";
                  });
                  const wrapped = await geometry(portion, expected[3]);
                  assert.ok(
                    wrapped.height >= 44 && wrapped.portion?.fits && wrapped.portion.wraps,
                    JSON.stringify(wrapped),
                  );
                  await portion.evaluate((element) => {
                    element.parentElement.style.maxWidth = "";
                  });
                }
                const calls = await page.evaluate(() =>
                  window.calls.filter(({ type }) => type === "brewery/brews/execute"),
                );
                assert.deepEqual(
                  calls.map(({ action }) => action),
                  ["finish_lautering", "add_sparge_water", "add_sparge_water"],
                );
                assert.deepEqual(
                  calls.slice(1),
                  [revision - 1, revision].map((expected_revision) => ({
                    type: "brewery/brews/execute",
                    action: "add_sparge_water",
                    batch_id: "batch-1",
                    expected_revision,
                  })),
                );
                await page.evaluate(() => window.fixture.setStage("mashing"));
                await card.locator(".mash-ph .metric-card").nth(1).waitFor();
                await transferTextBounds(
                  card.locator(".mash-ph .metric-card dt, .mash-ph .metric-card:first-child dd"),
                );
                await page.evaluate(() => window.fixture.setStage("lautering"));
                await page.evaluate(() => window.fixture.setLastSpargePortion());
                await card.locator(".sparge-remaining dd").waitFor();
                await transferTextBounds(
                  card.locator(
                    ".sparge-progress .metric-card dt, .sparge-progress .metric-card dd, .sparge-line h4",
                  ),
                );
                await checkActionDetails(page, card, lang, dark);
              } else if (mode === "recipe") {
                await card.locator(".recipes .recipe-row").click();
                const profile = card.locator(".recipe-water");
                assert.equal(await card.locator("ha-expansion-panel:has(> .row)").count(), 0);
                await profile.locator("ha-icon-button").click();
                const actions = card.locator(".planning-actions");
                const primary = actions.locator("> ha-button[appearance=filled]");
                assert.equal(await primary.count(), 1);
                await geometry(primary, recipePrimary[lang]);
                await profile.getByRole("tab").first().waitFor({ state: "visible" });
                const box = await profile.boundingBox();
                assert.ok((await actions.boundingBox()).y >= box.y + box.height - 1);
              }
              if (params.has("batch")) await card.locator(".batches ha-list-item-button").click();
              await checkMenu(page, menu, mode, lang, dark, width);
              if (["active", "completed", "cancelled"].includes(mode)) {
                await card.locator("#batch-tab-technology").click();
                const brewMenu = card.locator("#batch-panel-technology .batch-actions ha-dropdown");
                await checkMenu(page, brewMenu, "brewing", lang, dark, width);
              }

              assert.ok(
                await card.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
              );
              assert.deepEqual(errors, []);
              console.log(
                "PASS",
                mode,
                lang,
                dark ? "dark" : "light",
                width,
                large ? "200%" : "100%",
              );
              await page.close();
            }
  } finally {
    await browser?.close();
  }
}

module.exports = actionDetailsMatrix;
module.exports.plannedAdditions = async (fixtureUrl, withPage) => {
  for (const lang of ["en", "ru"])
    await withPage(
      { hasTouch: true },
      (page) => plannedAdditions(page, lang, 320, true, true, fixtureUrl),
      lang,
    );
  await withPage({ hasTouch: true }, (page) => readOnlyAdditions(page, fixtureUrl), "en");
};
module.exports.transferCards = async (fixtureUrl, withPage) => {
  await withPage(
    { viewport: { width: 320, height: 900 } },
    (page) => transferWrites(page, fixtureUrl),
    "en",
  );
  for (const width of [320, 360])
    for (const lang of ["en", "ru"])
      for (const dark of [false, true])
        await withPage(
          { viewport: { width, height: 900 } },
          (page) => transferCards(page, width, lang, dark, fixtureUrl),
          lang,
        );
};
if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
