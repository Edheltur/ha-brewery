const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const baseUrl = process.env.BREW_BUTTON_BASE_URL;

async function buttonGeometry(button, { disabled = false, clipped = false } = {}) {
  if (!disabled) await button.getByRole("button").click({ trial: true });
  await button.evaluate((host) => host.scrollIntoView({ block: "center", behavior: "instant" }));
  const { hitPoints, ...result } = await button.evaluate(async (host) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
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
      .filter((element) => element !== host && !element.contains(host))
      .map((element) => element.getBoundingClientRect())
      .filter(({ width, height }) => width && height);
    const overlaps = (a, b) =>
      a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
    const relative = (rect) => [rect.x - box.x, rect.y - box.y, rect.width, rect.height];
    return {
      name: host.getAttribute("accessible-label") ?? text.textContent.trim(),
      size: [box.width, box.height],
      lineCount: lines.length,
      linesFit: lines.every((line) => inside(line, labelBox) && inside(line, box)),
      hitPoints,
      minHeight: getComputedStyle(base).minHeight,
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
  assert.equal(result.linesFit, !clipped, JSON.stringify(result));
  assert.equal(result.disabled, disabled, JSON.stringify(result));
  if (clipped) assert.ok(result.hitSamples >= 2, JSON.stringify(result));
  else assert.equal(result.hitSamples, disabled ? 0 : 4, JSON.stringify(result));
  if (disabled) assert.equal(result.blocked, true);
  return result;
}

async function focusButton(page, button) {
  await page.keyboard.press("Tab");
  await button.getByRole("button").focus();
  assert.ok(
    await button.evaluate((host) => {
      const base = host.shadowRoot.querySelector('[part~="base"]');
      const style = getComputedStyle(base);
      return (
        base.matches(":focus-visible") &&
        style.outlineStyle !== "none" &&
        parseFloat(style.outlineWidth) > 0
      );
    }),
    "keyboard focus ring is visible",
  );
}

async function openPanel(panel) {
  await panel.getByRole("button").first().click();
  await panel.locator('[role="region"][style*="overflow: initial"]').waitFor();
}

async function emptyCatalog(page, origin, { width, lang, size, dark }, baseline) {
  const params = new URLSearchParams({ buttonStyles: "", lang, size: String(size) });
  if (dark) params.set("dark", "");
  await page.setViewportSize({ width, height: 900 });
  const card = page.locator("brewery-card");
  const button = card.locator(".catalog-import-action");
  const result = {};
  await page.goto(`${origin}?${params}&empty`);
  await focusButton(page, button);
  const clipped = baseline && lang === "ru" && size === 28 && width < 760;
  result.empty = await buttonGeometry(button, { clipped });
  assert.ok(result.empty.icon && result.empty.focus);
  result.emptyPeers = await card.locator(".catalog-empty .content").evaluate((content) => {
    const rects = [...content.children].map((element) => element.getBoundingClientRect());
    return rects.map((rect) => [rect.x, rect.y, rect.width, rect.height]);
  });
  if (clipped) await page.keyboard.press("Enter");
  else await button.getByRole("button").click({ position: { x: 8, y: 20 } });
  await card.locator('input[type="file"]').waitFor({ state: "attached" });
  await page.goBack();
  await button.waitFor();
  await page.waitForFunction(() => {
    const card = document.querySelector("brewery-card");
    return card.shadowRoot.activeElement?.matches(".catalog-import-action");
  });

  return result;
}

async function recipeAndWater(page, origin, { width, lang, size, dark }) {
  const params = new URLSearchParams({
    buttonStyles: "",
    numericEditors: "",
    lang,
    size: String(size),
  });
  if (dark) params.set("dark", "");
  await page.setViewportSize({ width, height: 900 });
  const card = page.locator("brewery-card");
  const button = card.locator(".catalog-import-action");
  const result = {};
  await page.goto(`${origin}?${params}`);
  result.filled = await buttonGeometry(button);
  await button.getByRole("button").click();
  await card.locator('input[type="file"]').waitFor({ state: "attached" });
  await page.goBack();

  await card.locator(".recipes ha-list-item-button").click();
  result.plan = await buttonGeometry(card.locator(".planning-actions > ha-button"));
  await openPanel(card.locator("ha-expansion-panel").first());
  const picker = card.locator(".picker");
  const calcium = picker.locator(".concentrations input").first();
  const save = picker.locator('.actions > ha-button[appearance="filled"]');
  const cancel = picker.locator('.actions > ha-button[appearance="plain"]');
  const use = picker.locator(".author-preview > ha-button");
  const fix = picker.locator(".save-reason > ha-button");
  result.use = await buttonGeometry(use);
  await calcium.fill("-1");
  await picker.locator('[panel="functional"]').click();
  result.disabled = await buttonGeometry(save, { disabled: true });
  await focusButton(page, fix);
  result.fix = await buttonGeometry(fix);
  assert.ok(result.fix.focus);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => {
    let focused = document.activeElement;
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
    return focused?.localName === "input" && focused.value === "-1";
  });

  await use.getByRole("button").click();
  assert.equal(Number((await calcium.inputValue()).replace(",", ".")), 13.987654321098764);
  result.cancel = await buttonGeometry(cancel);
  result.save = await buttonGeometry(save);
  await save.getByRole("button").click();
  await page.waitForFunction(() => typeof acceptWaterTargets === "function");
  result.pending = await buttonGeometry(save, { disabled: true });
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

function compare(before, after, { width, lang, size }) {
  if (lang !== "ru" || size !== 28 || width >= 760) {
    assert.deepEqual(after, before);
    return 0;
  }
  const { empty: oldButton, emptyPeers: oldPeers, ...oldRest } = before;
  const { empty: newButton, emptyPeers: newPeers, ...newRest } = after;
  assert.deepEqual(newRest, oldRest);
  const growth = 20;
  const [beforeWidth, beforeHeight] = oldButton.size;
  assert.equal(beforeHeight, 44);
  assert.deepEqual(newButton, {
    ...oldButton,
    size: [beforeWidth, beforeHeight + growth],
    linesFit: true,
    hitSamples: 4,
  });
  // The empty state is vertically centered. Its preceding siblings shift by half
  // the extra button height, and their dimensions and spacing are preserved.
  assert.deepEqual(
    newPeers,
    oldPeers.map(([x, y, w, h], index) => [
      x,
      y - growth / 2,
      w,
      h + (index === oldPeers.length - 1 ? growth : 0),
    ]),
  );
  return growth;
}

async function brewActions(page, origin, { width, lang, size, dark }) {
  const params = new URLSearchParams({ buttonStyles: "", brew: "", lang, size: String(size) });
  if (dark) params.set("dark", "");
  await page.setViewportSize({ width, height: 900 });
  const card = page.locator("brewery-card");
  await page.goto(`${origin}?${params}`);
  await card.locator(".batches ha-list-item-button").click();
  await card.locator(".batch-actions > ha-button").click();
  await card.locator(".transition > ha-button").waitFor();
  await page.evaluate(() => fixture.setActionDetails("preparation"));
  const readiness = card.locator(".operations > ha-expansion-panel").first();
  await openPanel(readiness);
  const confirm = readiness.locator(".content > ha-button");
  await focusButton(page, confirm);
  const preparation = await buttonGeometry(confirm);
  assert.ok(preparation.focus);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => typeof fixture.settle === "function");
  await confirm.getByRole("progressbar").waitFor();
  assert.equal(await confirm.getAttribute("aria-busy"), "true");
  await page.evaluate(() => fixture.settle());
  await confirm.getByRole("progressbar").waitFor({ state: "hidden" });
  const transition = await buttonGeometry(card.locator(".transition > ha-button"));
  await page.evaluate(() => fixture.setAdditions("transfer"));
  const flow = await buttonGeometry(card.locator(".flow-actions > ha-button"));
  await page.evaluate(() => fixture.setAdditions("transfer", false, true));
  const destination = card.locator("ha-button.ha-destination");
  const device = await buttonGeometry(destination);
  assert.ok(device.icon);
  await destination.getByRole("button").press("Enter");
  await page.waitForURL("**/config/devices/device/fixture-device");
  return { preparation, transition, flow, device };
}

async function plannedActions(page, origin, { width, lang, size, dark }) {
  const params = new URLSearchParams({
    buttonStyles: "",
    batch: "planned",
    lang,
    size: String(size),
  });
  if (dark) params.set("dark", "");
  await page.setViewportSize({ width, height: 900 });
  const card = page.locator("brewery-card");
  await page.goto(`${origin}?${params}`);
  await card.locator(".batches ha-list-item-button").click();
  const start = await buttonGeometry(card.locator(".batch-actions > ha-button"));
  const tasks = card.locator("ha-expansion-panel").filter({ has: page.locator("ul.tasks") });
  await openPanel(tasks);
  const add = tasks.locator(".actions > ha-button");
  const taskButton = await buttonGeometry(add);
  await add.getByRole("button").click();
  await page.waitForFunction(() => typeof acceptPreparation === "function");
  const taskPending = await buttonGeometry(add, { disabled: true });
  await page.evaluate(() => acceptPreparation());
  await add.waitFor({ state: "detached" });
  return { start, taskButton, taskPending };
}

async function inBrowser(run, errors) {
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--no-sandbox"],
  });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    page.setDefaultTimeout(20000);
    page.on("pageerror", (error) => errors.push(error.message));
    return await run(page);
  } finally {
    await browser.close();
  }
}

async function collect(origin, profile, errors, baseline) {
  const empty = await inBrowser((page) => emptyCatalog(page, origin, profile, baseline), errors);
  const recipe = await inBrowser((page) => recipeAndWater(page, origin, profile), errors);
  assert.equal(recipe.filled.name, empty.empty.name);
  const result = { ...empty, ...recipe };
  if (profile.width === 320 && profile.size === 28) {
    result.brew = await inBrowser((page) => brewActions(page, origin, profile), errors);
    result.planned = await inBrowser((page) => plannedActions(page, origin, profile), errors);
  }
  return result;
}

(async () => {
  const errors = [];
  for (const width of [320, 360, 760])
    for (const lang of ["ru", "en"])
      for (const size of [28, 14])
        for (const dark of [false, true]) {
          const profile = { width, lang, size, dark };
          const before = baseUrl && (await collect(baseUrl, profile, errors, true));
          const after = await collect(url, profile, errors, false);
          const growth = before ? compare(before, after, profile) : 0;
          console.log(JSON.stringify({ ...profile, growth, before, after }));
        }
  assert.deepEqual(errors, []);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
