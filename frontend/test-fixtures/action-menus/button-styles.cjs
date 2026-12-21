const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");
async function capture(state, button, { disabled = false, blocked = disabled } = {}) {
  if (!blocked) await button.getByRole("button").click({ trial: true });
  await button.evaluate((host) => host.scrollIntoView({ block: "center", behavior: "instant" }));
  await button.page().evaluate(
    () =>
      new Promise((resolve) => {
        const fallback = setTimeout(resolve, 100);
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            clearTimeout(fallback);
            resolve();
          }),
        );
      }),
  );
  await button.page().mouse.move(0, 0);
  const { hitPoints, ...result } = await button.evaluate((host) => {
    const shadow = host.shadowRoot;
    const base = shadow.querySelector('[part~="base"]');
    const label = shadow.querySelector('[part~="label"]');
    const box = base.getBoundingClientRect();
    const labelBox = label.getBoundingClientRect();
    const text = [...host.childNodes].find(
      (node) => node.nodeType === 3 && node.textContent.trim(),
    );
    const range = new Range();
    range.setStart(text, text.textContent.search(/\S/));
    range.setEnd(text, text.textContent.trimEnd().length);
    const lines = [...range.getClientRects()];
    const inside = (a, b) =>
      a.left >= b.left - 1 &&
      a.right <= b.right + 1 &&
      a.top >= b.top - 1 &&
      a.bottom <= b.bottom + 1;
    const style = getComputedStyle(base);
    const labelStyle = getComputedStyle(label);
    const clips = (rect, start) => {
      for (
        let node = start;
        node;
        node = node.assignedSlot || node.parentElement || node.getRootNode().host
      ) {
        const css = getComputedStyle(node);
        const bounds = node.getBoundingClientRect();
        const left = bounds.left + node.clientLeft;
        const top = bounds.top + node.clientTop;
        if (
          css.overflowX !== "visible" &&
          (rect.left < left - 1 || rect.right > left + node.clientWidth + 1)
        )
          return true;
        if (
          css.overflowY !== "visible" &&
          (rect.top < top - 1 || rect.bottom > top + node.clientHeight + 1)
        )
          return true;
      }
      return (
        rect.left < -1 ||
        rect.right > innerWidth + 1 ||
        rect.top < -1 ||
        rect.bottom > innerHeight + 1
      );
    };
    const outlineExtent = Math.max(
      0,
      parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset),
    );
    const ring = new DOMRect(
      box.x - outlineExtent,
      box.y - outlineExtent,
      box.width + 2 * outlineExtent,
      box.height + 2 * outlineExtent,
    );
    const root = host.getRootNode();
    const y = box.top + box.height / 2;
    const hitPoints = [
      [box.left + 5, y],
      [box.right - 5, y],
      [box.left + box.width / 2, box.top + 3],
      [box.left + box.width / 2, box.bottom - 3],
    ];
    const peerGroup = host.closest(".save-reason")?.parentElement ?? host.parentElement;
    const neighbors = [...peerGroup.children]
      .filter((element) => {
        if (element === host || element.contains(host)) return false;
        const css = getComputedStyle(element);
        return (
          css.visibility === "visible" &&
          css.clip === "auto" &&
          css.clipPath !== "inset(50%)" &&
          !clips(element.getBoundingClientRect(), element)
        );
      })
      .map((element) => element.getBoundingClientRect())
      .filter(({ width, height }) => width && height);
    const overlaps = (a, b) =>
      a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
    const relative = (rect) => [rect.x - box.x, rect.y - box.y, rect.width, rect.height];
    return {
      name:
        host.getAttribute("aria-label") ??
        host.getAttribute("accessible-label") ??
        text.textContent.trim(),
      size: [box.width, box.height],
      lineCount: lines.length,
      linesFit: lines.every(
        (line) => inside(line, labelBox) && inside(line, box) && !clips(line, label),
      ),
      hitPoints,
      minHeight: style.minHeight,
      height: style.height,
      paddingBlock: [style.paddingBlockStart, style.paddingBlockEnd],
      paddingInline: [style.paddingInlineStart, style.paddingInlineEnd],
      whiteSpace: labelStyle.whiteSpace,
      overflowWrap: labelStyle.overflowWrap,
      verticalOverflow: [
        base.scrollHeight - base.clientHeight,
        label.scrollHeight - label.clientHeight,
      ],
      focusRing: [style.outlineWidth, style.outlineOffset, style.outlineColor],
      focusClipped: base.matches(":focus-visible") && clips(ring, host),
      focusOverlaps:
        base.matches(":focus-visible") && neighbors.some((neighbor) => overlaps(ring, neighbor)),
      lineHeight: getComputedStyle(label).lineHeight,
      disabled: base.disabled,
      blocked: getComputedStyle(base).pointerEvents === "none",
      focus: root.activeElement === host && base.matches(":focus-visible"),
      outline: getComputedStyle(base).outlineStyle,
      icon: Boolean(host.querySelector('[slot="start"]')),
      overflow: box.left < 0 || box.right > innerWidth,
      neighbors: neighbors.map(relative),
      overlap: neighbors.some((neighbor) => overlaps(box, neighbor)),
    };
  });
  const probe = await button.evaluateHandle((host) => {
    const base = host.shadowRoot.querySelector('[part~="base"]');
    const hits = [];
    const onMove = ({ clientX, clientY }) => hits.push([clientX, clientY]);
    base.addEventListener("pointermove", onMove);
    return { base, hits, onMove };
  });
  try {
    for (const [x, y] of hitPoints) await button.page().mouse.move(x, y);
    result.hitSamples = await probe.evaluate(
      ({ hits }, points) =>
        points.filter(([x, y]) =>
          hits.some(([clientX, clientY]) => Math.abs(x - clientX) < 1 && Math.abs(y - clientY) < 1),
        ).length,
      hitPoints,
    );
  } finally {
    await probe.evaluate(({ base, onMove }) => base.removeEventListener("pointermove", onMove));
    await probe.dispose();
  }

  assert.equal(result.overflow, false, JSON.stringify(result));
  assert.equal(result.overlap, false, JSON.stringify(result));
  assert.ok(result.lineCount && result.size[1] >= 40, JSON.stringify(result));
  assert.ok(result.linesFit, JSON.stringify(result));
  assert.equal(result.disabled, disabled, JSON.stringify(result));
  if (!blocked || disabled)
    assert.equal(result.hitSamples, disabled ? 0 : 4, JSON.stringify(result));
  if (disabled) assert.equal(result.blocked, true);
  if (result.focus) {
    assert.notEqual(result.outline, "none", JSON.stringify(result));
    assert.ok(parseFloat(result.focusRing[0]) > 0, JSON.stringify(result));
    assert.equal(result.focusClipped, false, JSON.stringify(result));
    assert.equal(result.focusOverlaps, false, JSON.stringify(result));
  }
  if (blocked) {
    const trace = () =>
      button.page().evaluate(() => ({
        requests: calls.length,
        url: location.href,
      }));
    const before = await trace();
    const [x, y] = hitPoints[0];
    await button.page().mouse.click(x, y);
    await button.page().keyboard.press("Enter");
    await button.page().keyboard.press("Space");
    assert.deepEqual(await trace(), before, "blocked button must not send a command or navigate");
  }
  assert.ok(result.name);
  assert.equal(
    await button.getByRole("button", { name: result.name, exact: true }).count(),
    1,
    state + " " + result.name + " " + (await button.ariaSnapshot()),
  );
  return result;
}
async function focusButton(page, button) {
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press("Tab");
    if (
      await button.evaluate((host) =>
        host.shadowRoot.querySelector('[part~="base"]').matches(":focus-visible"),
      )
    )
      return;
  }
  assert.fail("button could not be reached with Tab");
}

async function openPanel(panel) {
  await panel.getByRole("button").first().click();
  const region = panel.locator('[role="region"][style*="overflow: initial"]');
  await region.waitFor();
  await region.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
}

async function openSurface(page, url, card, { width, lang, size, dark }) {
  // The fixture's main element has 12 CSS px margins on each side.
  await page.setViewportSize({ width: width + 24, height: 900 });
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  await page.goto(url);
  const actual = await card.evaluate((node) => ({
    width: node.getBoundingClientRect().width,
    ...window.fixture.environment(),
    size: parseFloat(getComputedStyle(node).fontSize),
    dpr: devicePixelRatio,
  }));
  assert.deepEqual(actual, { width, language: lang, size, dark, zone: "Europe/Riga", dpr: 2 });
}

async function emptyCatalog(page, origin, profile) {
  const { lang, size, dark } = profile;
  const params = new URLSearchParams({ buttonStyles: "", lang, size: String(size) });
  if (dark) params.set("dark", "");
  const card = page.locator("brewery-card");
  const button = card.locator(".catalog-import-action");
  const result = {};
  await openSurface(page, `${origin}?${params}&empty`, card, profile);
  await focusButton(page, button);

  result.empty = await capture("empty", button);
  assert.ok(result.empty.icon && result.empty.focus);
  result.emptyPeers = await card.locator(".catalog-empty .content").evaluate((content) => {
    const rects = [...content.children].map((element) => element.getBoundingClientRect());
    return rects.map((rect) => [rect.x, rect.y, rect.width, rect.height]);
  });
  await button.getByRole("button").click({ position: { x: 8, y: 20 } });
  await card.locator('input[type="file"]').waitFor({ state: "attached" });
  await page.goBack();
  await button.waitFor();
  await page.waitForFunction(() => {
    const card = document.querySelector("brewery-card");
    return card.shadowRoot.activeElement?.matches(".catalog-import-action");
  });

  return result;
}

async function recipeAndWater(page, origin, profile) {
  const { lang, size, dark } = profile;
  const params = new URLSearchParams({
    buttonStyles: "",
    numericEditors: "",
    lang,
    size: String(size),
  });
  if (dark) params.set("dark", "");
  const card = page.locator("brewery-card");
  const button = card.locator(".catalog-import-action");
  const result = {};
  await openSurface(page, `${origin}?${params}`, card, profile);
  result.filled = await capture("filled", button);
  await button.getByRole("button").click();
  await card.locator('input[type="file"]').waitFor({ state: "attached" });
  await page.goBack();

  await card.locator(".recipes ha-list-item-button").click();
  result.plan = await capture("plan", card.locator(".planning-actions > ha-button"));
  await openPanel(card.locator("ha-expansion-panel").first());
  const picker = card.locator(".picker");
  const calcium = picker.locator(".concentrations input").first();
  const save = picker.locator('.actions > ha-button[appearance="filled"]');
  const cancel = picker.locator('.actions > ha-button[appearance="plain"]');
  const use = picker.locator(".author-preview > ha-button");
  const fix = picker.locator(".save-reason > ha-button");
  result.use = await capture("use", use);
  await calcium.fill("-1");
  await picker.locator('[panel="functional"]').click();
  result.disabled = await capture("disabled", save, { disabled: true });
  await focusButton(page, fix);
  result.fix = await capture("fix", fix);
  assert.ok(result.fix.focus);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => {
    let focused = document.activeElement;
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
    return focused?.localName === "input" && focused.value === "-1";
  });

  await use.getByRole("button").click();
  assert.equal(Number((await calcium.inputValue()).replace(",", ".")), 13.987654321098764);
  const reachable = await page.evaluate(() => fixture.message("water.messages.reachable"));
  await picker.locator(".diagnosis").getByText(reachable, { exact: true }).waitFor();
  result.cancel = await capture("cancel", cancel);
  result.save = await capture("save", save);
  await save.getByRole("button").click();
  await page.waitForFunction(() => typeof acceptWaterTargets === "function");
  result.pending = await capture("pending", save, { disabled: true });
  assert.equal(await calcium.isDisabled(), true);
  assert.equal(await cancel.getByRole("button").isDisabled(), true);
  const writes = await page.evaluate(() =>
    calls.filter(({ type }) => type === "brewery/recipes/set_water_targets"),
  );
  assert.deepEqual(writes, [
    {
      type: "brewery/recipes/set_water_targets",
      recipe_id: "stout",
      expected_revision: 1,
      values: { calcium: 13.987654321098764, bicarbonate: 80 },
    },
  ]);
  await page.evaluate(() => acceptWaterTargets());
  await picker.waitFor({ state: "detached" });
  return result;
}

async function brewActions(page, origin, profile) {
  const { lang, size, dark } = profile;
  const params = new URLSearchParams({ buttonStyles: "", brew: "", lang, size: String(size) });
  if (dark) params.set("dark", "");
  const card = page.locator("brewery-card");
  await openSurface(page, `${origin}?${params}`, card, profile);
  await card.locator(".batches ha-list-item-button").click();
  const active = await capture("batch-active", card.locator(".batch-actions > ha-button"));
  await card.locator(".batch-actions > ha-button").click();
  await card.locator(".transition > ha-button").waitFor();
  await page.evaluate(() => fixture.setActionDetails("preparation"));
  const readiness = card.locator(".operations > ha-expansion-panel").first();
  await openPanel(readiness);
  const confirm = readiness.locator(".content > ha-button");
  await focusButton(page, confirm);
  const preparation = await capture("preparation", confirm);
  assert.ok(preparation.focus);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => typeof fixture.settle === "function");
  await confirm.getByRole("progressbar").waitFor();
  assert.equal(await confirm.getAttribute("aria-busy"), "true");
  const preparationPending = await capture("readiness-pending", confirm, { blocked: true });
  await page.evaluate(() => fixture.settle());
  await confirm.getByRole("progressbar").waitFor({ state: "hidden" });
  const transition = await capture("transition", card.locator(".transition > ha-button"));
  await page.evaluate(() => fixture.setBlockers(["record_transfer"]));
  const transitionBlocked = await capture(
    "transition-blocked",
    card.locator(".transition > ha-button"),
    { disabled: true },
  );
  await page.evaluate(() => fixture.setBlockers([]));
  const finish = card.locator(".transition > ha-button");
  await finish.getByRole("button").click();
  await page.waitForFunction(() => calls.some(({ action }) => action === "finish_brew"));
  const transitionPending = await capture("transition-pending", finish, { disabled: true });
  await page.evaluate(() => fixture.settle());
  await page.evaluate(() => fixture.setAdditions("transfer"));
  const flow = await capture("flow", card.locator(".flow-actions > ha-button"));
  const flowButton = card.locator(".flow-actions > ha-button");
  await page.evaluate(() => fixture.disconnect());
  await card.locator('.flow-actions > ha-button[aria-disabled="true"]').waitFor();
  const flowOffline = await capture("fermentation-blocked", flowButton, { blocked: true });
  await page.evaluate(() => fixture.reconnect());
  await flowButton.getByRole("button").click();
  await page.waitForFunction(() => typeof acceptFermentation === "function");
  const flowPending = await capture("fermentation-pending", flowButton, { blocked: true });
  await page.evaluate(() => acceptFermentation());
  await page.evaluate(() => fixture.setAdditions("transfer", false, true));
  const destination = card.locator("ha-button.ha-destination");
  const device = await capture("device", destination);
  assert.ok(device.icon);
  await destination.getByRole("button").press("Enter");
  await page.waitForURL("**/config/devices/device/fixture-device");
  return {
    active,
    preparation,
    preparationPending,
    transition,
    transitionBlocked,
    transitionPending,
    flow,
    flowOffline,
    flowPending,
    device,
  };
}

async function plannedActions(page, origin, profile) {
  const { lang, size, dark } = profile;
  const params = new URLSearchParams({
    buttonStyles: "",
    batch: "planned",
    lang,
    size: String(size),
  });
  if (dark) params.set("dark", "");
  const card = page.locator("brewery-card");
  await openSurface(page, `${origin}?${params}`, card, profile);
  await card.locator(".batches ha-list-item-button").click();
  const start = await capture("start", card.locator(".batch-actions > ha-button"));
  const tasks = card.locator("ha-expansion-panel").filter({ has: page.locator("ul.tasks") });
  await openPanel(tasks);
  const add = tasks.locator(".actions > ha-button");
  const taskButton = await capture("taskButton", add);
  await add.getByRole("button").click();
  await page.waitForFunction(() => typeof acceptPreparation === "function");
  const taskPending = await capture("taskPending", add, { disabled: true });
  await page.evaluate(() => acceptPreparation(["collect_ro_water"]));
  const retry = tasks.locator(".actions > ha-button").first();
  const retryLabel = await page.evaluate(() =>
    fixture.message("tasks.actions.retry_failed").replace("{count}", "1"),
  );
  await tasks.getByText(retryLabel, { exact: true }).waitFor();
  const taskRetry = await capture("tasks-retry", retry);
  await retry.getByRole("button").click();
  await page.evaluate(() => rejectPreparation());
  const staleLabel = await page.evaluate(() => fixture.message("tasks.results.stale"));
  await tasks.getByText(staleLabel, { exact: true }).waitFor();
  const taskRetryBlocked = await capture("tasks-retry-blocked", retry, { disabled: true });
  const taskStale = await capture("tasks-stale", tasks.locator(".actions > ha-button").last());
  return { start, taskButton, taskPending, taskRetry, taskRetryBlocked, taskStale };
}

async function completedActions(page, origin, profile) {
  const { lang, size, dark } = profile;
  const params = new URLSearchParams({ buttonStyles: "", batch: "completed", lang, size });
  if (dark) params.set("dark", "");
  const card = page.locator("brewery-card");
  await openSurface(page, `${origin}?${params}`, card, profile);
  await card.locator(".batches ha-list-item-button").click();
  const details = await page.evaluate(() => fixture.message("brew.report.batch_details"));
  await card.getByText(details, { exact: true }).click();
  const report = card.locator(".batch-actions > ha-button");
  const geometry = await capture("completed-report", report);
  await report.getByRole("button").click();
  await page.waitForFunction(() => calls.some(({ type }) => type === "brewery/brews/report"));
  return geometry;
}

async function mineralActions(page, origin, profile, mode) {
  const { lang, size, dark } = profile;
  const params = new URLSearchParams({
    buttonStyles: "",
    numericEditors: "",
    batch: "planned",
    waterPlanning: mode,
    lang,
    size,
  });
  if (dark) params.set("dark", "");
  const card = page.locator("brewery-card");
  await openSurface(page, `${origin}?${params}`, card, profile);
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  const edit = await page.evaluate(() => fixture.message("ui.planning.edit_volumes"));
  await card.getByText(edit, { exact: true }).click();
  const section = card.locator(".mineralization");
  if (mode === "legacy") {
    const remove = await capture("mineral-remove-salts", section.locator("ha-button").first());
    const confirm = await capture(
      "stacked-confirm-ready",
      card.locator(".stacked-actions ha-button.confirm"),
    );
    return { remove, confirm };
  }
  await page.waitForFunction(() => waterReplies.length > 0);
  await page.evaluate(() => waterReplies[0].reject());
  const retry = await capture("mineral-retry", section.locator('ha-button[appearance="outlined"]'));
  const form = card.locator(".stacked-actions");
  const confirm = await capture("stacked-confirm-blocked", form.locator("ha-button.confirm"), {
    disabled: true,
  });
  const cancel = await capture("stacked-cancel", form.locator("ha-button:not(.confirm)"));
  await openPanel(section.locator("ha-expansion-panel").first());
  const preference = await capture(
    "mineral-preference",
    section.locator("ha-button.preference").first(),
  );
  return { retry, confirm, cancel, preference };
}

async function run(origin, profile) {
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--disable-gpu", "--disable-lcd-text"],
  });
  const errors = [];
  async function surface(fn, ...args) {
    const page = await browser.newPage({ reducedMotion: "reduce", deviceScaleFactor: 2 });
    await page.clock.setFixedTime(new Date("2026-10-25T02:05:00Z"));
    page.setDefaultTimeout(20000);
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      return await fn(page, origin, profile, ...args);
    } finally {
      await page.close();
    }
  }
  try {
    const empty = await surface(emptyCatalog);
    const recipe = await surface(recipeAndWater);
    assert.equal(recipe.filled.name, empty.empty.name);
    await surface(brewActions);
    await surface(completedActions);
    await surface(mineralActions, "target");
    await surface(mineralActions, "legacy");
    await surface(plannedActions);
    profile.size = 28;
    await surface(emptyCatalog);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
module.exports = run;
