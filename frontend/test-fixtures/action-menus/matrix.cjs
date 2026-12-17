const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const primarySelector = ".transitions > .transition > ha-button";
const recipePrimary = { en: "Plan a batch", ru: "Запланировать партию" };
const menus = {
  en: {
    brew: ["Add note", "Open report", "Open log", "Cancel brew"],
    recipe: ["Update from BeerJSON", "Export BeerJSON"],
  },
  ru: {
    brew: ["Добавить заметку", "Открыть отчёт", "Открыть журнал", "Отменить варку"],
    recipe: ["Обновить из BeerJSON", "Экспортировать BeerJSON"],
  },
};

async function geometry(button, expected) {
  await button.getByText(expected, { exact: true }).waitFor();
  const result = await button.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const label = element.shadowRoot.querySelector('[part="label"]');
    const text = [...element.childNodes].find(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
    );
    const range = new Range();
    const start = text.textContent.search(/\S/);
    range.setStart(text, start);
    range.setEnd(text, text.textContent.trimEnd().length);
    const lines = [...range.getClientRects()];
    const labelRect = label.getBoundingClientRect();
    const indicator = element.querySelector(".command-indicator")?.getBoundingClientRect();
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
            line.left >= labelRect.left - 1 &&
            line.right <= labelRect.right + 1 &&
            line.top >= rect.top - 1 &&
            line.bottom <= rect.bottom + 1,
        ),
      indicator: indicator && [indicator.width, indicator.height],
    };
  });
  assert.equal(result.label, expected);
  assert.ok(result.fits && result.lines > 0, JSON.stringify(result));
  return result;
}

async function actionGeometry(page, button, expected, large, checkPending = false) {
  const before = await geometry(button, expected);
  assert.ok(
    before.height >= 44 && Math.abs(before.width - before.parentWidth) <= 1,
    JSON.stringify(before),
  );
  assert.deepEqual(before.indicator, [24, 24]);
  assert.ok(before.font >= (large ? 24 : 12), JSON.stringify(before));
  if (!checkPending) return;
  await button.getByRole("button").click();
  await button.locator("ha-spinner").waitFor();
  assert.equal(await button.getAttribute("aria-busy"), "true");
  assert.deepEqual(await geometry(button, expected), before);
  await page.evaluate(() => window.fixture.settle());
  await button.locator("ha-spinner").waitFor({ state: "detached" });
  assert.deepEqual(await geometry(button, expected), before);
}

async function checkMenu(page, menu, mode, language, dark, width) {
  const trigger = menu.locator('ha-icon-button[slot="trigger"]');
  const box = await trigger.boundingBox();
  assert.equal(box.width, 44, JSON.stringify(box));
  assert.ok(box.height >= 44, JSON.stringify(box));
  const actionRow = await menu.evaluate((element) => {
    const row = element.closest(".batch-actions, .transition-actions, .planning-actions");
    return {
      right: row.getBoundingClientRect().right,
      buttons: row.querySelectorAll(":scope > ha-button").length,
    };
  });
  assert.ok(Math.abs(actionRow.right - box.x - box.width) <= 1, JSON.stringify({ actionRow, box }));
  assert.equal(actionRow.buttons, mode === "cancelled" ? 0 : mode === "brew" ? 0 : 1);
  const items = menu.locator("ha-dropdown-item");
  await page.mouse.move(0, 0);
  for (const key of ["Enter", "Space"]) {
    await trigger.getByRole("button").press(key);
    await items.first().waitFor({ state: "visible" });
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
    const children = await menu.evaluate((element) =>
      [...element.children]
        .filter((child) => child.localName !== "ha-icon-button")
        .map((child) => child.value ?? child.localName),
    );
    const dangerAction = mode === "brew" ? "cancel" : mode === "planned" ? "delete" : undefined;
    if (mode === "brew") {
      assert.deepEqual(children, ["note", "report", "journal", "hr", "cancel"]);
    } else if (mode === "recipe") {
      assert.deepEqual(children, ["reimport", "export"]);
    }
    const divider = menu.locator("hr");
    assert.equal(await divider.count(), dangerAction ? 1 : 0);
    assert.equal(await items.locator("ha-icon").count(), dangerAction ? 1 : 0);
    if (dangerAction) {
      assert.deepEqual(children.slice(-2), ["hr", dangerAction]);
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
    await page.keyboard.press("Escape");
    await items.first().waitFor({ state: "hidden" });
    await page.waitForFunction(() =>
      document
        .querySelector("brewery-card")
        .shadowRoot.activeElement?.matches('ha-icon-button[slot="trigger"]'),
    );
  }
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error);
  });
  try {
    for (const width of [320, 360])
      for (const lang of ["en", "ru"])
        for (const dark of [false, true])
          for (const large of [false, true])
            for (const mode of ["brew", "recipe", "planned", "active", "completed", "cancelled"]) {
              await page.setViewportSize({ width, height: 900 });
              const params = new URLSearchParams({ lang });
              if (dark) params.set("dark", "");
              if (large) params.set("large", "");
              if (mode === "brew") params.set("brew", "");
              else if (mode !== "recipe") params.set("batch", mode);
              await page.goto(`${url}?${params}`);
              const card = page.locator("brewery-card");
              const menu = card.locator("ha-dropdown").last();
              if (mode === "brew") {
                await card.locator(".batches ha-list-item-button").click();
                await card
                  .getByText(lang === "en" ? "Open brew" : "Открыть варку", { exact: true })
                  .click();
                const primary = card.locator(primarySelector);
                const stages = await page.evaluate(() => window.fixture.stages);
                assert.equal(stages.length, 8);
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
                const ordinaryLabel = lang === "en" ? "Add 2 L of water" : "Внести 2 л воды";
                const ordinary = card.locator(".commands .command > ha-button").filter({
                  hasText: ordinaryLabel,
                });
                await actionGeometry(page, ordinary, ordinaryLabel, large, true);
                assert.deepEqual(
                  await page.evaluate(() =>
                    window.calls
                      .filter(({ type }) => type === "brewery/brews/execute")
                      .map(({ action }) => action),
                  ),
                  ["finish_lautering", "add_sparge_water"],
                );
              } else if (mode === "recipe") {
                await card.locator(".recipes ha-list-item-button").click();
                const panels = card.locator("ha-expansion-panel");
                await panels.last().waitFor();
                assert.equal(await panels.count(), 2);
                for (const panel of await panels.all()) {
                  await panel.getByRole("button").first().click();
                  await page.waitForFunction(
                    (header) =>
                      [
                        ...document
                          .querySelector("brewery-card")
                          .shadowRoot.querySelectorAll("ha-expansion-panel"),
                      ].some((item) => item.header === header && item.expanded),
                    await panel.evaluate((element) => element.header),
                  );
                }
                const actions = card.locator(".planning-actions");
                const primary = actions.locator("> ha-button[appearance=filled]");
                assert.equal(await primary.count(), 1);
                await geometry(primary, recipePrimary[lang]);
                await panels.last().locator(".row").first().waitFor({ state: "visible" });
                await panels.first().locator("[role=tab]").first().waitFor({ state: "visible" });
                for (const panel of await panels.all()) {
                  const box = await panel.boundingBox();
                  assert.ok((await actions.boundingBox()).y >= box.y + box.height - 1);
                }
              }
              if (params.has("batch")) await card.locator(".batches ha-list-item-button").click();
              if (mode === "completed") {
                await card
                  .getByText(lang === "en" ? "Batch details" : "Детали партии", { exact: true })
                  .click();
              }
              await checkMenu(page, menu, mode, lang, dark, width);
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
            }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
