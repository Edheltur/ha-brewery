const assert = require("node:assert/strict");

async function pressPending(page, button, panel, ready) {
  await page.waitForFunction((host) => host.expanded, await panel.elementHandle());
  await panel.evaluate(async (host) => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // HA animates the height in its shadow root, outside the panel's light DOM.
    const content = host.shadowRoot.querySelector(".container");
    await Promise.allSettled(content.getAnimations().map((animation) => animation.finished));
  });
  await button.getByRole("button").focus();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000));
  const snapshot = () =>
    button.evaluate((host) => {
      const base = host.shadowRoot.querySelector('[part~="base"]');
      const label = host.shadowRoot.querySelector('[part~="label"]');
      const panel = host.closest("ha-expansion-panel");
      const panelTop = panel.getBoundingClientRect().top;
      const rect = (element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y - panelTop, width, height];
      };
      const text = [...host.childNodes].find(
        (child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim(),
      );
      const range = document.createRange();
      range.setStart(text, text.textContent.search(/\S/));
      range.setEnd(text, text.textContent.trimEnd().length);
      const bounds = base.getBoundingClientRect();
      const lines = [...range.getClientRects()];
      const alert = panel.querySelector('[role="alert"]');
      const menu = host.nextElementSibling;
      return {
        panelHeight: panel.getBoundingClientRect().height,
        alert: alert && { text: alert.textContent, bounds: rect(alert) },
        menu: menu && rect(menu),
        button: rect(base),
        label: rect(label),
        font: getComputedStyle(label).fontSize,
        textFits:
          lines.length > 0 &&
          lines.every(
            (line) =>
              line.width > 0 &&
              line.left >= bounds.left - 1 &&
              line.right <= bounds.right + 1 &&
              line.top >= bounds.top - 1 &&
              line.bottom <= bounds.bottom + 1,
          ),
      };
    });
  assert.equal(await button.evaluate((node) => node.matches(":focus-within")), true);
  const before = await snapshot();
  assert.equal(before.font, "28px");
  assert.equal(before.textFits, true);
  await page.keyboard.press("Enter");
  await page.clock.runFor(1);
  assert.equal(await page.evaluate(ready), true);
  assert.equal(await button.getAttribute("aria-busy"), "true");
  assert.equal(await button.evaluate((node) => node.disabled), true);
  assert.equal(await button.evaluate((node) => node.loading), false);
  assert.deepEqual(await snapshot(), before);
  await page.clock.runFor(500);
  assert.equal(await button.evaluate((node) => node.loading), true);
  assert.equal(
    await panel
      .locator("ha-button")
      .evaluateAll((buttons) => buttons.filter((node) => node.loading).length),
    1,
  );
  assert.deepEqual(await snapshot(), before);
  await page.clock.resume();
}

async function preparationLayout(page, card, openBatch) {
  const iceLabel = await page.evaluate(() =>
    fixture.message("tasks.preparation_labels.freeze_prechiller_ice"),
  );
  const ice = card.locator("ul.tasks li").filter({ hasText: iceLabel });
  const headingSelector = ".recipe-heading:has(.batch-subtitle)";
  const heading = card.locator(headingSelector);

  await card.evaluate((host, headingSelector) => {
    const root = host.shadowRoot;
    const frames = [];
    let request;
    function observe() {
      const heading = root.querySelector(headingSelector);
      const tabs = root.querySelector(".batch-tabs");
      const overview = root.querySelector("#batch-panel-overview");
      const rect = (element) => {
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y + window.scrollY, width, height];
      };
      frames.push({
        heading: rect(heading),
        tabs: rect(tabs),
        overview: rect(overview)?.slice(0, 3) ?? null,
        adjacent: !heading || !root.querySelector(".screen-content > .batch-calendar"),
        reminder:
          Boolean(root.querySelector('ha-icon[icon="mdi:snowflake"]')) ||
          /Заморозить лёд за|Freeze ice for the pre-chiller 3[–-]4/.test(root.textContent),
      });
      request = requestAnimationFrame(observe);
    }
    window.preparationFrames = frames;
    window.stopPreparationFrames = () => cancelAnimationFrame(request);
    observe();
  }, headingSelector);

  async function heldFrames() {
    await page.waitForFunction(() => typeof fixture.releasePreparationRead === "function");
    const start = await page.evaluate(() => preparationFrames.length);
    await page.clock.runFor(80);
    const frames = await page.evaluate((offset) => preparationFrames.slice(offset), start);
    assert.ok(frames.length >= 3, "record multiple frames while batches/get is held");
    return frames;
  }
  async function releaseRead() {
    await page.evaluate(() => fixture.releasePreparationRead());
    await page.clock.runFor(80);
  }
  await openBatch();
  for (const frame of await heldFrames()) {
    assert.equal(frame.heading, null, "initial heading appears with the first plan");
    assert.equal(frame.tabs, null);
  }
  await releaseRead();
  await heading.waitFor();
  await card.locator("#batch-panel-overview").waitFor();
  assert.equal(await ice.count(), 0);

  for (const enabled of [true, false]) {
    await page.evaluate((value) => fixture.refreshPreparationWithIce(value), enabled);
    await heldFrames();
    // The new proposal appears only after this read is accepted.
    assert.equal(await ice.count(), Number(!enabled));
    await releaseRead();
    await ice.waitFor({ state: enabled ? "attached" : "detached" });
    assert.equal(await ice.count(), Number(enabled));
    if (enabled) assert.equal(await ice.locator(".task-details").count(), 0);
  }

  const frames = await page.evaluate(() => {
    stopPreparationFrames();
    return preparationFrames;
  });
  assert.ok(frames.every(({ reminder, adjacent }) => !reminder && adjacent));
  const firstRender = frames.findIndex((frame) => frame.heading);
  assert.ok(firstRender >= 0, "record the first heading render");
  const rendered = frames.slice(firstRender);
  assert.ok(rendered.length >= 9, "record initial render plus both refreshes");
  const baseline = rendered[0];
  const gap = baseline.tabs[1] - (baseline.heading[1] + baseline.heading[3]);
  assert.ok(gap >= 0 && gap <= 24, "no blank row before named tabs");
  assert.ok(baseline.overview[2] > 0, "neighboring overview is visible");
  for (const frame of rendered) assert.deepEqual(frame, baseline);
}

async function headingLayout(page, card, width, language) {
  const title = card.locator(".recipe-heading h2");
  const link = card.locator(".batch-subtitle a");
  const measure = () =>
    card.evaluate((host) => {
      const root = host.shadowRoot;
      const heading = root.querySelector(".recipe-heading");
      const title = heading.querySelector("h2");
      const subtitle = heading.querySelector(".batch-subtitle");
      const tabs = root.querySelector(".batch-tabs");
      const strip = tabs.shadowRoot.querySelector(".nav").getBoundingClientRect();
      const selected = tabs.querySelector("[aria-selected=true]").getBoundingClientRect();
      const bounds = heading.getBoundingClientRect();
      const fits = (node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()].every(
          (r) =>
            r.left >= bounds.left - 1 &&
            r.right <= bounds.right + 1 &&
            r.top >= bounds.top - 1 &&
            r.bottom <= bounds.bottom + 1,
        );
      };
      return {
        gap: tabs.getBoundingClientRect().top - bounds.top,
        font: parseFloat(getComputedStyle(title).fontSize),
        fits: fits(title) && fits(subtitle),
        visibleTab: selected.left >= strip.left - 1 && selected.right <= strip.right + 1,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
  const setFont = (size) =>
    card.evaluate((host, size) => {
      host.style.fontSize = size + "px";
      host.style.setProperty("--ha-font-size-m", size + "px");
    }, size);
  assert.equal((await title.textContent()).trim(), "QA-R5-A · Кармелита");
  assert.equal(await link.getAttribute("href"), "https://www.bjcp.org/style/2021/16/16A/");
  assert.match(
    await card.locator(".batch-subtitle").textContent(),
    language === "ru" ? /Сладкий стаут\s*·\s*BJCP 16A/ : /Sweet Stout\s*·\s*BJCP 16A/,
  );
  await link.focus();
  assert.equal(await link.evaluate((node) => node.matches(":focus")), true);
  await setFont(14);
  // Same QA-R5-A fixture at 14px measured 126px on master da85ea82.
  const baseline = 126;
  assert.ok((await measure()).gap <= baseline - 30);
  await setFont(28);

  await page.evaluate(() => {
    fixture.longBatchHeading = true;
    fixture.refreshPreparationWithIce(false);
  });
  await page.waitForFunction(() => typeof fixture.releasePreparationRead === "function");
  await page.evaluate(() => fixture.releasePreparationRead());
  await card.getByRole("heading", { name: /QA-R5-A.*ДлинноеНазвание/ }).waitFor();
  await card.locator("#batch-tab-technology").click();
  for (const cardWidth of [width, 760]) {
    await page.setViewportSize({ width: cardWidth + 24, height: 900 });
    await page.waitForFunction(
      (node) => node.getBoundingClientRect().width === innerWidth - 24,
      await card.elementHandle(),
    );
    const geometry = await measure();
    assert.equal(geometry.font, 28);
    assert.ok(geometry.fits && geometry.visibleTab && !geometry.overflow, JSON.stringify(geometry));
  }
  await page.setViewportSize({ width: width + 24, height: 900 });
}

async function preparation(page, card) {
  await card.locator("#batch-tab-technology").click();
  const tab = card.locator("#batch-panel-technology");
  const tasks = tab.locator("ha-expansion-panel:has(ul.tasks)");
  await tasks.getByRole("button").first().click();
  const action = tasks.locator(".actions > ha-button");
  const label = async (key) =>
    page.evaluate((name) => fixture.message(name).replace("{count}", "1"), key);
  assert.equal((await action.textContent()).trim(), await label("tasks.actions.add_preparation"));
  await pressPending(page, action, tasks, () => typeof window.acceptPreparation === "function");
  await page.evaluate(() => {
    window.acceptPreparation(["collect_ro_water"]);
    delete window.acceptPreparation;
  });
  const retry = tasks.getByText(await label("tasks.actions.retry_failed"), { exact: true });
  await retry.waitFor();
  await pressPending(page, action, tasks, () => typeof window.acceptPreparation === "function");
  await page.evaluate(() => acceptPreparation());
  await action.waitFor({ state: "detached" });
  await page.waitForFunction((node) => node.matches(":focus"), await tab.elementHandle());
}

module.exports = async function batchShopping(page, url, width, language) {
  await page.clock.install({ time: new Date("2026-10-25T02:05:00Z") });
  const params = new URLSearchParams({
    batch: "planned",
    batchShopping: "",
    numericEditors: "",
    size: "28",
    lang: language,
  });
  if ((width === 320) === (language === "en")) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  assert.equal(await card.evaluate((node) => node.getBoundingClientRect().width), width);
  await preparationLayout(page, card, () => card.locator(".batches ha-list-item-button").click());
  await headingLayout(page, card, width, language);
  const brew = card.locator(".brew-heading");
  const pencil = brew.locator("ha-icon-button");
  await pencil.getByRole("button").click();
  const date = card.locator('#batch-panel-technology input[id$="-planned_at"]');
  await date.waitFor();
  await page.waitForFunction((node) => node.matches(":focus"), await date.elementHandle());
  await card
    .locator("#batch-panel-technology form")
    .getByRole("button", { name: language === "ru" ? "Отмена" : "Cancel", exact: true })
    .click();
  await date.waitFor({ state: "detached" });
  await page.waitForFunction((node) => node.matches(":focus-within"), await pencil.elementHandle());
  await card.locator("#batch-tab-ingredients").click();
  const panel = card.locator("#batch-panel-ingredients");
  const expansion = panel.locator("ha-expansion-panel:has(> .row)");
  await expansion.getByRole("button").first().click();
  const row = panel.locator(".batch-actions");
  const send = row.locator("> ha-button");
  const trigger = row.locator("ha-icon-button");
  const count = await panel.locator("ha-checkbox").count();
  assert.ok(count > 1);
  // Send all but one, with a known refusal, so the retry and menu share the constrained row.
  const choice = panel.locator("ha-checkbox").first();
  await choice.click();
  await page.evaluate(() => {
    window.rejectNextShopping = true;
  });
  await send.getByRole("button").click();
  await trigger.getByRole("button").waitFor();
  const error = expansion.locator('[role="alert"]');
  await error.waitFor();
  assert.equal(
    await panel
      .locator("ha-checkbox")
      .evaluateAll((boxes) => boxes.filter((box) => box.checked).length),
    1,
  );
  const expected = language === "ru" ? "Добавить в список покупок (1)" : "Add to shopping list (1)";
  assert.equal((await send.textContent()).trim(), expected);
  await page.waitForFunction(
    (node) => {
      const base = node.shadowRoot?.querySelector('[part~="base"]');
      const label = node.shadowRoot?.querySelector('[part~="label"]');
      if (!base || !label || getComputedStyle(label).fontSize !== "28px") return false;
      const bounds = base.getBoundingClientRect();
      const labelText = [...node.childNodes].find(
        (child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim(),
      );
      if (!labelText) return false;
      const range = document.createRange();
      range.setStart(labelText, labelText.textContent.search(/\S/));
      range.setEnd(labelText, labelText.textContent.trimEnd().length);
      const lines = [...range.getClientRects()];
      const menu = node.nextElementSibling.getBoundingClientRect();
      return (
        lines.length > 1 &&
        lines.every(
          (line) =>
            line.width > 0 &&
            line.left >= bounds.left - 1 &&
            line.right <= bounds.right + 1 &&
            line.top >= bounds.top - 1 &&
            line.bottom <= bounds.bottom + 1,
        ) &&
        bounds.right < menu.left
      );
    },
    await send.elementHandle(),
  );

  const requests = await page.evaluate(() => window.calls.length);
  await trigger.getByRole("button").click();
  await row.locator("ha-dropdown-item").waitFor();
  await page.keyboard.press("Escape");
  await card.locator("#batch-tab-overview").click();
  await card.locator("#batch-tab-ingredients").click();
  assert.equal(await page.evaluate(() => window.calls.length), requests);
  const previousError = await error.textContent();
  await choice.click();
  assert.equal((await send.textContent()).trim(), expected.replace("(1)", "(2)"));
  await page.evaluate(() => {
    window.holdShopping = true;
  });
  await pressPending(page, send, expansion, () => typeof window.acceptShopping === "function");
  assert.equal(await error.textContent(), previousError);
  const requestTypes = () =>
    page.evaluate((offset) => window.calls.slice(offset).map(({ type }) => type), requests);
  assert.deepEqual(await requestTypes(), ["config/entity_registry/list", "call_service"]);
  await page.evaluate(() => {
    window.holdShopping = false;
    acceptShopping();
  });
  await send.waitFor({ state: "detached" });
  await page.waitForFunction((node) => node.matches(":focus"), await panel.elementHandle());
  assert.equal(await trigger.count(), 1);
  await error.waitFor({ state: "detached" });
  assert.deepEqual(await requestTypes(), [
    "config/entity_registry/list",
    "call_service",
    "call_service",
  ]);
  assert.equal(
    await page.evaluate(() => window.calls.filter((call) => call.service === "add_item").length),
    count + 1,
  );
  await preparation(page, card);
  console.log("batch-shopping and preparation", width, language, "28px passed");
};
