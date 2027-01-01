const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const [base, fixtureBase] = process.argv.slice(2);
const cardSelector = "brewery-card, brewery-hop-packages-card";

const signatures = {
  catalog: (card) => card.locator(".recipes").getByText("Other recipe", { exact: true }),
  "dry-stout": (card) => card.getByText("Pale malt", { exact: true }),
  "water-plan": (card) => card.locator(".water-total").filter({ hasText: "40" }),
  "brew-preparation": (card) => card.locator("table.addition-program.mash"),
  "mash-heating": (card) => card.locator(".heating-metrics"),
  boiling: (card) =>
    card.locator("form").getByRole("textbox", { name: "Temperature", exact: true }),
  journal: (card) => card.locator(".timeline .entry .facts").first(),
  report: (card) => card.locator("article.report"),
  "hop-packages-empty": (card) => card.getByRole("heading", { name: "No saved packages" }),
  "fermentation-empty": (card) => card.getByRole("heading", { name: "No fermenters" }),
  "hop-packages": (card) => card.locator(".passport-choice").first(),
  "hop-plan-ready": (card) => card.locator(".current-range").filter({ hasText: /21.3.*23.8/ }),
  "hop-plan-recommendation": (card) =>
    card.locator(".recommendation").filter({ hasText: /Recommended doses.*25.4/s }),
  "hop-plan-limit": (card) => card.locator(".recommendation").filter({ hasText: /limit.*9.7/s }),
  "hop-plan-no-packages": (card) => card.locator(".current-range").filter({ hasText: "0/?" }),
  "hop-plan-unknown-aging": (card) =>
    card.locator(".recommendation").filter({ hasText: "Conditional recommendation" }),
  "hop-plan-partial-range": (card) => card.locator(".current-range").filter({ hasText: "3/27" }),
  "hop-plan-updating": (card) => card.locator(".range-pending"),
  "hop-plan-retry": (card) => card.locator(".range-error").filter({ hasText: "timed out" }),
  "hop-plan-saved": (card) =>
    card.locator(".summary-bitterness").filter({ hasText: /22.8.*36.1/s }),
  "hop-plan-outdated": (card) => card.getByText("Plan is outdated", { exact: true }),
  fermentation: (card) => card.locator(".fermentation-row").filter({ hasText: "Cornelius #2" }),
  carbonation: (card) => card.locator("fieldset.carbonation ha-list-item-button").nth(1),
  "forced-active": (card) =>
    card.getByRole("heading", { name: /Forced carbonation.*North cellar/ }),
  "spunding-completed": (card) => card.getByRole("heading", { name: /Spunding.*Second portion/ }),
  "priming-saved": (card) =>
    card.getByRole("heading", { name: /Priming.*Bottle-conditioned portion/ }),
  "carbonation-new": (card) => card.locator("fieldset.carbonation form"),
  "empty-catalog": (card) => card.locator(".catalog-empty"),
  "read-only": (card) => card.locator(".recipes").getByText("Dry stout", { exact: true }),
  "read-failure": (card) => card.getByRole("button", { name: "Retry", exact: true }),
};

function monitor(page, origin) {
  const failures = [];
  const headers = [];
  page.on("pageerror", (error) => failures.push(error.message));
  page.on("console", (log) => {
    if (log.type() === "error") failures.push(log.text());
  });
  page.on("websocket", (socket) => failures.push(socket.url()));
  page.on("requestfailed", (request) => {
    if (request.failure()?.errorText !== "net::ERR_ABORTED")
      failures.push(request.url() + " " + request.failure()?.errorText);
  });
  page.on("request", (request) => {
    if (!request.url().startsWith(origin)) failures.push(request.url());
    const url = new URL(request.url());
    if (url.username || url.password) failures.push("Credentials in gallery URL");
    headers.push(
      request.allHeaders().then((values) => {
        if ("authorization" in values || "cookie" in values)
          failures.push("Credentials in gallery request");
      }),
    );
  });
  page.on("response", (response) => {
    if (response.status() >= 400) failures.push(response.status() + " " + response.url());
  });
  return async () => {
    await Promise.all(headers);
    return failures;
  };
}

function route(id, mode = "", params = "") {
  return new URL(`${mode}?scene=${id}${params}`, base).href;
}

async function assertReadOnlyBoot(card, id) {
  const hopping =
    id.startsWith("hop-plan-") && !["hop-plan-saved", "hop-plan-outdated"].includes(id);
  const allowedHopReads = new Set(hopping ? ["brewery/batches/preview_hop_calculation"] : []);
  if (["ready", "partial-range", "updating", "retry"].some((state) => id === `hop-plan-${state}`))
    allowedHopReads.add("brewery/batches/calculate_current_hop_range");
  if (id === "hop-plan-retry") allowedHopReads.add("brewery/batches/cancel_hop_range");
  if (["recommendation", "limit", "unknown-aging"].some((state) => id === `hop-plan-${state}`))
    allowedHopReads.add("brewery/batches/search_hop_calculation");
  const requests = await card.evaluate(() => calls.map(({ type, action }) => ({ type, action })));
  for (const { type, action } of requests) {
    if (type === "brewery/brews/fermentation") {
      assert.equal(action, "status");
      continue;
    }
    if (allowedHopReads.has(type)) continue;
    assert.match(
      type,
      /^(brewery\/.+\/(get|list|subscribe|report|preview_grain)|fermentation\/batches)$/,
    );
  }
}

async function expectMetric(session, label, value) {
  const metricValue = session.locator(
    `.metric-card:has(dt:text-is("${label}")) > dd:first-of-type`,
  );
  const line = session.getByText(`${label} · ${value}`, { exact: true });
  const display = metricValue.or(line);
  await display.waitFor();
  const text = (await display.innerText()).replace(/\s+/g, " ").trim();
  assert.equal(text, (await metricValue.count()) ? value : `${label} · ${value}`);
}

async function assertScene(frame, id) {
  const card = frame.locator(cardSelector);
  try {
    await frame.locator(`html[data-scene="${id}"]`).waitFor();
    await signatures[id](card).waitFor();
    if (id === "hop-plan-limit") await assertLimit(card, false);
    if (id === "brew-preparation") {
      assert.deepEqual(
        await card
          .locator("table.addition-program:is(.mash, .boil) tbody tr")
          .evaluateAll((rows) =>
            rows.map((row) =>
              [...row.cells].map((cell) => cell.innerText.trim().replace(/\s+/g, " ")),
            ),
          ),
        [
          ["1. Chocolate Malt", "250 g", "45"],
          ["2. Roasted Barley", "250 g", "45"],
          ["1. Magnum", "20.3 g", "0", "60"],
          ["2. Lactose", "625 g", "50", "10"],
          ["3. East Kent Golding", "15 g", "50", "10"],
        ],
      );
    }
    if (id === "mash-heating") {
      const metrics = card.locator(".heating-metrics");
      await expectMetric(metrics, "Mash water", "25 L");
      await expectMetric(metrics, "Grain bill", "5.75 kg");
      await expectMetric(metrics, "Heating temperature", "73 °C");
    }
    if (id === "boiling") {
      assert.equal(await signatures.boiling(card).inputValue(), "100");
      assert.equal(await card.locator(".stage h3").innerText(), "Boiling");
    }
    if (id === "report") {
      await card.getByRole("heading", { name: "Brew report", exact: true }).waitFor();
      await card.locator(".report-hops").waitFor();
      assert.equal(
        await card.evaluate(() => calls.some(({ type }) => type === "brewery/brews/report")),
        true,
      );
    }
    if (id === "fermentation")
      await card.locator(".fermentation-row").filter({ hasText: "Cornelius #1" }).waitFor();
    if (id === "carbonation")
      assert.equal(await card.locator("fieldset.carbonation ha-list-item-button").count(), 2);
    if (id === "priming-saved") {
      const session = card.locator("fieldset.carbonation");
      await expectMetric(session, "Calculated dose", "104 g");
      await expectMetric(session, "Added", "0 g");
      await session.getByRole("button", { name: "Calculation details", exact: true }).click();
      await session.getByText(/^Atmospheric fermentation estimate · /).waitFor();
      await session.getByText("20 °C", { exact: true }).waitFor();
      await expectMetric(session, "Residual CO₂", "0.8 vols");
      assert.equal(await session.evaluate(() => fixture.carbonationWrites.length), 0);
    }
    if (id === "read-only") {
      assert.equal(await card.locator(".catalog-import-action").count(), 0);
      assert.equal(await card.locator(".recipes ha-list-item-button").count(), 1);
    }
    if (id === "hop-packages")
      assert.equal(
        await card.evaluate((element) => element.localName),
        "brewery-hop-packages-card",
      );
    if (id.startsWith("hop-plan-")) {
      const editable = !["hop-plan-saved", "hop-plan-outdated"].includes(id);
      const selector = editable ? ".hop-search" : ".hop-editor-trigger";
      assert.equal(
        await card
          .locator(selector)
          .evaluate((node) => node.constructor === customElements.get(node.localName)),
        true,
      );
      if (editable)
        assert.equal(
          await card.getByRole("button", { name: "Save", exact: true }).isEnabled(),
          true,
        );
      if (id === "hop-plan-updating")
        assert.equal(await card.locator(".hop-search").isEnabled(), true);
    }
    await assertReadOnlyBoot(card, id);
  } catch (error) {
    throw Error(`${id}: ${error.message}\n${await card.innerText().catch(() => "")}`);
  }
}

async function assertLimit(card, ru) {
  const recommendation = card.locator(".recommendation");
  await recommendation
    .getByText(ru ? "Улучшение на пределе +1 г/л" : "Improvement at the +1 g/L limit", {
      exact: false,
    })
    .waitFor();
  await recommendation
    .getByText(ru ? "Отклонение от цели: -9,7 IBU" : "Difference from target: -9.7 IBU", {
      exact: true,
    })
    .waitFor();
  await recommendation.getByText(ru ? "26,4 IBU" : "26.4 IBU", { exact: true }).waitFor();
  assert.equal(
    await recommendation
      .getByRole("button", { name: ru ? "Применить навески" : "Apply doses", exact: true })
      .count(),
    1,
  );
  assert.match(
    await recommendation.locator("li").innerText(),
    ru ? /Magnum.*31,5 г → 45 г/ : /Magnum.*31.5 g → 45 g/,
  );
  const evidence = await card.evaluate(() => {
    const { draft, label, aged, limit_grams, recommendation } = fixture.hopCalculation;
    return {
      inputs: fixture.hopLimitInputs,
      limit: limit_grams,
      draft: draft.additions.map(({ grams, in_correction_group }) => [grams, in_correction_group]),
      label: [label.factor, label.grams],
      aged: [aged.factor, aged.grams],
      proposal: recommendation.grams,
      status: recommendation.status,
      residual: recommendation.residual_ibu,
    };
  });
  assert.deepEqual(evidence, {
    inputs: { recipeGrams: 20, scale: 1, batchLiters: 25 },
    limit: 45,
    draft: [
      [31.5, true],
      [15, false],
    ],
    label: [31.8 / 20, [31.8, 15]],
    aged: [45 / 20, [45, 15]],
    proposal: [45, 15],
    status: "at_limit",
    residual: 26.4 - 36.1,
  });
}

async function openPanel(page, id) {
  const panel = page.locator(`#${id}`);
  if (!(await panel.isVisible())) await page.locator(`#${id}-toggle`).click();
}

async function pickScene(page, id) {
  await openPanel(page, "catalog");
  await page.locator(`#scenes a[href*="scene=${id}&"]`).click();
}

async function checkClipboard(page) {
  const copy = page.locator("#copy");
  const frame = page.frameLocator("iframe");
  await page.evaluate(() => {
    window.clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText(url) {
          const pending = Promise.withResolvers();
          window.clipboardWrites.push({ url, ...pending });
          return pending.promise;
        },
      },
    });
  });
  const settle = (index, reject = false) =>
    page.evaluate(
      async ({ index, reject }) => {
        const write = window.clipboardWrites[index];
        if (reject) write.reject(new Error("Clipboard unavailable"));
        else write.resolve();
        await write.promise.catch(() => {});
      },
      { index, reject },
    );
  const snapshot = () =>
    page.evaluate(() => ({
      url: location.href,
      history: history.length,
      focus: document.activeElement.id || document.activeElement.name,
      panels: [...document.querySelectorAll("#settings, #catalog, #info, #notice")]
        .filter((panel) => !panel.hidden)
        .map(({ id }) => id),
      feedback: document.querySelector("#feedback").textContent,
      fallback: document.querySelector("#copy-url").hidden,
      fallbackUrl: document.querySelector("#copy-url").value,
    }));
  async function expectUnchanged(index, reject) {
    const iframe = await page.locator("iframe").elementHandle();
    const before = await snapshot();
    await settle(index, reject);
    assert.deepEqual(await snapshot(), before);
    assert.equal(await iframe.evaluate((node) => node === document.querySelector("iframe")), true);
    await iframe.dispose();
  }

  await copy.click();
  await openPanel(page, "settings");
  await expectUnchanged(0);

  await copy.click();
  await page.locator("[name=theme]").selectOption("light");
  await expectUnchanged(1, true);
  await page.locator("#settings-close").click();

  await copy.click();
  await page.locator("#previous").click();
  await frame.locator('html[data-scene="dry-stout"]').waitFor();
  await expectUnchanged(2, true);

  await copy.click();
  await page.goBack();
  await frame.locator('html[data-scene="water-plan"]').waitFor();
  await expectUnchanged(3);
  await copy.click();
  await page.goForward();
  await frame.locator('html[data-scene="dry-stout"]').waitFor();
  await expectUnchanged(4, true);

  await copy.click();
  await copy.click();
  await settle(6);
  await page.locator("#feedback").getByText("Ссылка скопирована").waitFor();
  assert.equal(await page.locator("#copy-url").isHidden(), true);
  await expectUnchanged(5, true);
  await page.locator("#notice-close").click();

  await copy.click();
  await settle(7, true);
  await page.locator("#copy-url").waitFor();
  assert.equal(await page.locator("#copy-url").inputValue(), page.url());
  await page.locator("#notice-close").click();
  console.log(JSON.stringify({ heldClipboard: true }));
}

async function checkShell(browser) {
  const context = await browser.newContext({
    viewport: { width: 360, height: 800 },
    hasTouch: true,
    colorScheme: "dark",
  });
  const page = await context.newPage();
  const evidence = "dist/gallery-evidence/shell";
  require("node:fs").mkdirSync(evidence, { recursive: true });
  const screenshot = (name) => page.screenshot({ path: `${evidence}/${name}.png` });
  const frame = page.frameLocator("iframe");
  try {
    await page.goto(route("catalog", "gallery/"));
    await assertScene(frame, "catalog");
    assert.equal(await page.locator("#previous").isDisabled(), true);
    await screenshot("mobile-closed");
    await page.locator("#catalog-toggle").tap();
    assert.equal(
      await page.locator("#search").evaluate((node) => node === document.activeElement),
      false,
    );
    await pickScene(page, "dry-stout");
    await assertScene(frame, "dry-stout");
    await openPanel(page, "catalog");
    await page.locator('#scenes [aria-current="page"]').getByText("Dry stout").waitFor();
    await screenshot("mobile-catalog");
    const historyBefore = await page.evaluate(() => history.length);
    await page.locator("iframe").evaluate((node) => {
      node.dataset.retained = "true";
    });
    await page.locator("#search").fill("no-such-story");
    await page.locator("#no-results").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(
      await page.locator("#catalog-toggle").evaluate((node) => node === document.activeElement),
      true,
    );
    await openPanel(page, "catalog");
    assert.equal(await page.locator("#search").inputValue(), "no-such-story");
    await page.locator("#clear").click();
    await pickScene(page, "dry-stout");
    assert.equal(await page.locator("iframe").getAttribute("data-retained"), "true");
    assert.equal(await page.evaluate(() => history.length), historyBefore);
    await openPanel(page, "settings");
    const header = page.locator("#toolbar");
    const shellStyle = () =>
      header.evaluate((node) => [node.offsetHeight, getComputedStyle(node).color]);
    const originalStyle = await shellStyle();
    for (const [field, value] of [
      ["lang", "ru"],
      ["theme", "dark"],
      ["width", "360"],
      ["size", "28"],
    ]) {
      await page.locator(`[name=${field}]`).selectOption(value);
      assert.equal(await page.locator("#settings").isVisible(), true);
    }
    await frame.locator('html[data-scene="dry-stout"]').waitFor();
    assert.deepEqual(await shellStyle(), originalStyle);
    await screenshot("mobile-settings");
    await page.locator("#settings-close").click();
    await frame.locator("brewery-card").getByRole("heading", { name: "Dry stout" }).waitFor();
    await screenshot("mobile-story");
    await page.locator("#next").click();
    await frame.locator('html[data-scene="water-plan"]').waitFor();
    await page.goBack();
    await frame.locator('html[data-scene="dry-stout"]').waitFor();
    await page.goForward();
    await frame.locator('html[data-scene="water-plan"]').waitFor();
    await checkClipboard(page);
    const geometry = [];
    for (const [width, height] of [
      [320, 640],
      [360, 800],
      [740, 360],
      [800, 600],
      [1024, 768],
      [1280, 800],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto(route("dry-stout", "gallery/", "&width=760&theme=dark&size=28"));
      await frame.locator('html[data-scene="dry-stout"]').waitFor();
      const bounds = await header.boundingBox();
      if (width <= 360) {
        assert.ok(bounds.height <= 96, `Toolbar at ${width}px: ${bounds.height}px`);
        for (const id of [
          "info-toggle",
          "copy",
          "settings-toggle",
          "previous",
          "catalog-toggle",
          "next",
        ]) {
          const control = await page.locator(`#${id}`).boundingBox();
          assert.ok(control.width >= 44 && control.height >= 44, id);
        }
      }
      assert.deepEqual(
        await page.locator("html").evaluate((node) => [node.scrollWidth, node.scrollHeight]),
        [width, height],
      );
      assert.equal(await frame.locator("html").evaluate(() => innerWidth), 760);
      const preview = page.locator("#preview");
      const overflow = await preview.evaluate((node) => node.scrollWidth - node.clientWidth);
      assert.equal(overflow, Math.max(0, 760 - (width >= 1008 ? width - 248 : width)));
      if (overflow) {
        assert.equal(await preview.evaluate((node) => node.firstElementChild.offsetLeft), 0);
        assert.equal(
          await preview.evaluate((node) => {
            node.scrollLeft = 9999;
            return node.scrollLeft;
          }),
          overflow,
        );
      }
      geometry.push({ width, height, toolbar: bounds.height, overflow });
    }
    await page.emulateMedia({ colorScheme: "light" });
    assert.equal(await page.locator("#profile").isVisible(), true);
    assert.equal(
      await frame.locator("body").evaluate((node) => node.classList.contains("dark")),
      true,
    );
    await screenshot("desktop-light");
    await page.setViewportSize({ width: 360, height: 300 });
    await openPanel(page, "settings");
    await page.locator("#direct").scrollIntoViewIfNeeded();
    assert.equal(await page.locator("#settings-close").isVisible(), true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator("#settings").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#profile").isVisible(), true);
    await page.route("**/build.json", (request) => request.fulfill({ status: 503 }));
    await page.reload();
    await openPanel(page, "info");
    await page.getByText("Build information unavailable").waitFor();
    await page.keyboard.press("Escape");
    await frame.locator('html[data-scene="dry-stout"]').waitFor();
    console.log(JSON.stringify({ shell: geometry }));
  } finally {
    await context.close();
  }
}

async function checkHopFlow(page) {
  await page.goto(route("hop-plan-recommendation", "gallery/"));
  const card = page.frameLocator("iframe").locator(cardSelector);
  const apply = card.getByRole("button", { name: "Apply doses", exact: true });
  const save = card.getByRole("button", { name: "Save", exact: true });
  const doses = card.locator(".editor .dose .decimal input");
  await apply.waitFor();
  assert.deepEqual(await doses.evaluateAll((fields) => fields.map((field) => field.value)), [
    "31.5",
    "15",
  ]);
  await apply.click();
  await card
    .locator(".current-range")
    .filter({ hasText: /24.7.*26.2/ })
    .waitFor();
  assert.deepEqual(await doses.evaluateAll((fields) => fields.map((field) => field.value)), [
    "35",
    "15",
  ]);
  assert.equal(
    await card
      .locator(".forecast-heading")
      .evaluate((node) => node === node.getRootNode().activeElement),
    true,
  );
  assert.equal(
    await card.evaluate(() => calls.filter(({ type }) => type.endsWith("/save_hop_plan")).length),
    0,
  );
  await save.click();
  await card
    .locator(".summary-bitterness")
    .filter({ hasText: /25.4.*36.1/s })
    .waitFor();
  const result = await card.evaluate(() => ({
    writes: calls.filter(({ type }) => type.endsWith("/save_hop_plan")),
    rangeCalls: calls.filter(({ type }) => type.endsWith("/calculate_current_hop_range")),
    plan: fixture.rangeReadback,
  }));
  assert.equal(result.writes.length, 1);
  assert.equal(result.writes[0].confirmation_id, result.rangeCalls.at(-1).preview_id);
  assert.deepEqual(
    result.plan.additions.map(({ grams }) => grams),
    [35, 15],
  );
  assert.equal(result.plan.target_ibu, 36.1);
  assert.equal(result.plan.forecast.baseline_ibu, 25.4);
  assert.equal(result.plan.forecast.range.coverage, "27/27");
  await openPanel(page, "settings");
  await page.locator("#reset").click();
  await page.locator("#settings-close").click();
  await apply.waitFor();
  assert.deepEqual(await doses.evaluateAll((fields) => fields.map((field) => field.value)), [
    "31.5",
    "15",
  ]);
  await assertReadOnlyBoot(card, "hop-plan-recommendation");
  console.log(JSON.stringify({ hopPlanApplySaveReadbackReset: true }));
}

async function parity(browser, reference, id, query, selector) {
  const context = await browser.newContext({ viewport: { width: 360, height: 900 } });
  try {
    const gallery = await context.newPage();
    const existing = await context.newPage();
    await gallery.goto(route(id));
    const referenceUrl = new URL(query, reference);
    referenceUrl.searchParams.set("standaloneTheme", "");
    await existing.goto(referenceUrl.href);
    const fingerprint = async (page) => {
      const part = page.locator(cardSelector).locator(selector).first();
      await part.locator("ha-button, ha-list-item-button").first().waitFor();
      return part.evaluate((node) => ({
        text: node.innerText.trim(),
        width: node.getBoundingClientRect().width,
        controls: [...node.querySelectorAll("ha-button, ha-list-item-button")].map((control) => [
          control.localName,
          control.constructor === customElements.get(control.localName),
        ]),
      }));
    };
    const [actual, expected] = await Promise.all([fingerprint(gallery), fingerprint(existing)]);
    assert.deepEqual(actual, expected);
    assert.ok(actual.controls.length);
    assert.ok(actual.controls.every(([, registered]) => registered));
    console.log(JSON.stringify({ parity: id, width: actual.width, controls: actual.controls }));
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.BREW_CHROMIUM });
  const shellUrl = new URL("gallery/", base).href;
  const context = await browser.newContext({ viewport: { width: 360, height: 900 } });
  context.setDefaultTimeout(15000);
  try {
    const page = await context.newPage();
    const failures = monitor(page, base);
    await page.goto(shellUrl);
    await openPanel(page, "catalog");
    await page.locator("#scenes a").first().waitFor();
    const registration = await page
      .locator("#scenes a")
      .evaluateAll((links) => links.map((link) => new URL(link.href).searchParams.get("scene")));
    assert.equal(registration.length, 30);
    assert.deepEqual([...registration].sort(), Object.keys(signatures).sort());
    await page.locator("#catalog-close").click();
    await openPanel(page, "info");
    await page
      .locator("#build")
      .filter({ hasText: /[0-9a-f]{40}.*20261028\.4/ })
      .waitFor();
    const build = await page.locator("#build").innerText();
    if (process.env.BREW_PREVIEW_SHA && process.env.BREW_PREVIEW_HA) {
      const sha = process.env.BREW_PREVIEW_SHA;
      const label = ` · ${process.env.BREW_PREVIEW_HA}`;
      const expected = [sha + label];
      if (!process.env.CI) expected.push(sha + " (working tree)" + label);
      assert.ok(expected.includes(build), `Unexpected build metadata: ${build}`);
      console.log(JSON.stringify({ build }));
    }
    for (const id of registration) {
      await page.goto(route(id, "gallery/", "&width=360"));
      const frame = page.frameLocator("iframe");
      await assertScene(frame, id);
      assert.equal(await frame.locator("html").evaluate(() => innerWidth), 360);
      console.log(JSON.stringify({ scene: id, width: 360, language: "en", theme: "light" }));
    }
    for (const [width, lang, theme, size] of [
      [320, "en", "light", 28],
      [320, "ru", "dark", 28],
      [360, "en", "dark", 14],
      [360, "ru", "light", 14],
    ]) {
      const id = "brew-preparation";
      await page.goto(route(id, "", `&lang=${lang}&theme=${theme}&width=${width}&size=${size}`));
      const card = page.locator(cardSelector);
      await signatures[id](card).waitFor();
      const tables = card.getByRole("table").filter({ has: page.locator(".ingredient-name") });
      const additions = card.locator("table.addition-program");
      assert.equal(await card.evaluate((node) => getComputedStyle(node).fontSize), `${size}px`);
      assert.equal(await additions.count(), 3);
      assert.equal(await tables.count(), 3);
      assert.deepEqual(
        (await additions.locator("thead .quantity").allTextContents()).map((text) => text.trim()),
        lang === "ru"
          ? ["От начала", "От начала", "До конца"]
          : ["From start", "From start", "To end"],
      );
      const condition = additions.locator(".condition").last();
      assert.match(await condition.innerText(), lang === "ru" ? /10\sмин/ : /10\smin/);
      const overflow = await additions.evaluateAll((tables) =>
        tables.flatMap((table) => {
          const panel = table.closest(".content").getBoundingClientRect();
          return [...table.querySelectorAll("th, td")]
            .filter((cell) => {
              const range = new Range();
              range.selectNodeContents(cell);
              return [...range.getClientRects()].some(
                (rect) => rect.left < panel.left - 1 || rect.right > panel.right + 1,
              );
            })
            .map((cell) => cell.textContent.trim());
        }),
      );
      assert.deepEqual(overflow, []);
      await assertReadOnlyBoot(card, id);
      console.log(JSON.stringify({ preparation: { width, lang, theme, size } }));
    }
    for (const [id, selector] of [
      ["hop-plan-recommendation", ".recommendation"],
      ["hop-plan-limit", ".recommendation"],
      ["hop-plan-partial-range", ".current-range"],
      ["hop-plan-updating", ".range-pending"],
      ["hop-plan-outdated", ".hop-summary"],
    ]) {
      await page.goto(route(id, "", "&lang=ru&theme=dark&width=360&size=28"));
      await page.reload();
      const card = page.locator(cardSelector);
      await page.locator(`html[data-scene="${id}"]`).waitFor();
      await card.locator(selector).waitFor();
      if (id === "hop-plan-limit") {
        await assertLimit(card, true);
        await assertReadOnlyBoot(card, id);
        await card.getByRole("button", { name: "Применить навески", exact: true }).click();
        await card
          .locator(".current-range")
          .filter({ hasText: /25,6.*27,1/ })
          .waitFor();
        await card.locator(".bitterness").getByText("26,4 IBU", { exact: true }).waitFor();
        const applied = await card.evaluate(() => ({
          grams: fixture.hopCalculation.draft.additions.map(({ grams }) => grams),
          range: fixture.hopLimitRange,
          previewId: fixture.hopCalculation.confirmation_id,
          writes: calls.filter(({ type }) => type.endsWith("/save_hop_plan")).length,
        }));
        assert.ok(applied.previewId);
        assert.deepEqual(applied, {
          grams: [45, 15],
          range: {
            coverage: "27/27",
            bounds: { lower_ibu: 25.6, upper_ibu: 27.1 },
            preview_id: applied.previewId,
          },
          previewId: applied.previewId,
          writes: 0,
        });
        continue;
      }
      assert.equal(await card.evaluate((node) => getComputedStyle(node).fontSize), "28px");
      await assertReadOnlyBoot(card, id);
    }
    for (const [id, title] of [
      ["fermentation-empty", "Нет ферментеров"],
      ["hop-packages-empty", "Нет сохранённых упаковок"],
    ]) {
      await page.goto(route(id, "", "&lang=ru&theme=dark&width=360&size=28"));
      await page.reload();
      const card = page.locator(cardSelector);
      await card.getByRole("heading", { name: title, exact: true }).waitFor();
      await assertReadOnlyBoot(card, id);
    }
    const passportPage = await context.newPage();
    await passportPage.goto(
      new URL("?hopPassport&managePassports&emptyHopPackages&waitingFeedback", fixtureBase).href,
    );
    const passports = passportPage.locator("brewery-hop-packages-card");
    const noPackages = passports.getByRole("heading", { name: "No saved packages", exact: true });
    const add = passports.getByRole("button", { name: "New passport", exact: true });
    await noPackages.waitFor();
    await add.click();
    await passports
      .locator(".passport-editor")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await noPackages.waitFor();
    assert.equal(await add.evaluate((node) => node === node.getRootNode().activeElement), true);
    await passportPage.evaluate(() => fixture.setBrewViewer(true));
    await add.waitFor({ state: "detached" });
    await noPackages.waitFor();
    await passportPage.evaluate(() => {
      fixture.disconnect();
      fixture.holdPassportList();
      fixture.reconnect();
    });
    await noPackages.waitFor({ state: "detached" });
    await passportPage.evaluate(() => fixture.finishPassportList(true));
    await passports.getByRole("alert").waitFor();
    assert.equal(await noPackages.count(), 0);
    await passportPage.evaluate(() => {
      fixture.holdPassportList();
      fixture.reconnect();
      fixture.finishPassportList("empty");
    });
    await noPackages.waitFor();
    await assertReadOnlyBoot(passports, "hop-packages-empty");
    await passportPage.close();
    await checkHopFlow(page);
    await page.goto(route("priming-saved", "gallery/", "&lang=ru&theme=dark&width=360&size=28"));
    await page.reload();
    const primingFrame = page.frameLocator("iframe");
    const russianPriming = primingFrame.locator("fieldset.carbonation");
    await expectMetric(russianPriming, "Расчётная навеска", "104 г");
    await expectMetric(russianPriming, "Внесено", "0 г");
    assert.deepEqual(
      await primingFrame.locator('html[data-scene="priming-saved"]').evaluate((root) => ({
        width: innerWidth,
        lang: root.lang,
        dark: document.body.classList.contains("dark"),
        font: getComputedStyle(document.querySelector("brewery-card")).fontSize,
      })),
      { width: 360, lang: "ru", dark: true, font: "28px" },
    );
    await page.goto(route("dry-stout", "gallery/", "&lang=ru&theme=dark&width=320&size=28"));
    let frame = page.frameLocator("iframe");
    const recipe = frame.locator("brewery-card");
    await recipe.getByRole("heading", { name: "Dry stout" }).waitFor();
    await recipe.getByRole("heading", { name: "Профиль воды" }).waitFor();
    assert.deepEqual(
      await frame.locator("html").evaluate((root) => ({
        width: innerWidth,
        lang: root.lang,
        dark: document.body.classList.contains("dark"),
        font: getComputedStyle(document.querySelector("brewery-card")).fontSize,
      })),
      { width: 320, lang: "ru", dark: true, font: "28px" },
    );
    assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), 360);
    await openPanel(page, "settings");
    await page.locator("[name=width]").selectOption("760");
    await frame.locator('html[data-scene="dry-stout"]').waitFor();
    assert.equal(await frame.locator("html").evaluate(() => innerWidth), 760);
    await page.locator("[name=width]").selectOption("free");
    await frame.locator('html[data-scene="dry-stout"]').waitFor();
    assert.equal(await frame.locator("html").evaluate(() => innerWidth), 360);
    await openPanel(page, "catalog");
    await page.locator("#search").fill("priming");
    assert.equal(await page.locator("#scenes a").count(), 1);
    await page.locator("#search").clear();
    const direct = await page.locator("#direct").getAttribute("href");
    const bare = await context.newPage();
    const bareFailures = monitor(bare, base);
    await bare.goto(direct);
    await bare.locator(cardSelector).getByRole("heading", { name: "Dry stout" }).waitFor();
    assert.equal(await bare.locator("iframe").count(), 0);
    await bare.reload();
    await bare.locator(cardSelector).getByRole("heading", { name: "Dry stout" }).waitFor();
    // The bare link preserves the Russian profile. Exercise real History on an EN page.
    await bare.goto(route("dry-stout"));
    const recipeBack = bare.getByRole("button", { name: "Return to catalog" });
    await recipeBack.waitFor();
    assert.equal(await bare.evaluate(() => history.state), null);
    await recipeBack.click();
    assert.equal(await bare.evaluate(() => history.state), null);
    await bare.locator(".recipes").getByText("Dry stout", { exact: true }).click();
    await bare.getByRole("heading", { name: "Dry stout" }).waitFor();
    await bare.goBack();
    await bare.locator(".recipes").waitFor();
    await bare.goForward();
    await bare.getByRole("heading", { name: "Dry stout" }).waitFor();
    await bare.waitForLoadState("networkidle");
    assert.deepEqual(await bareFailures(), []);

    await page.goto(route("carbonation-new", "gallery/"));
    frame = page.frameLocator("iframe");
    await assertScene(frame, "carbonation-new");
    assert.equal(await frame.locator("html").evaluate(() => history.state), null);
    const input = frame
      .locator("fieldset.carbonation form")
      .getByRole("textbox", { name: "Portion or vessel" });
    await input.fill("Transient portion");
    const beforePanels = await page.evaluate(() => history.length);
    await openPanel(page, "catalog");
    await page.locator("#search").fill("carbonation-new");
    await pickScene(page, "carbonation-new");
    await openPanel(page, "catalog");
    await page.locator("#clear").click();
    await page.keyboard.press("Escape");
    await openPanel(page, "info");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 365, height: 800 });
    assert.equal(await input.inputValue(), "Transient portion");
    assert.equal(await page.evaluate(() => history.length), beforePanels);
    await openPanel(page, "settings");
    await page.locator("#reset").click();
    await page.locator("#settings-close").click();
    await assertScene(frame, "carbonation-new");
    assert.equal(await input.inputValue(), "");
    await pickScene(page, "forced-active");
    await assertScene(frame, "forced-active");
    await frame.getByRole("button", { name: "Back to carbonation sessions" }).click();
    await frame.locator("fieldset.carbonation ha-list-item-button").nth(1).waitFor();
    await pickScene(page, "priming-saved");
    await assertScene(frame, "priming-saved");
    const priming = frame.locator("fieldset.carbonation");
    await priming.evaluate(() => fixture.holdCarbonationSave());
    await priming.getByRole("button", { name: "Correct added mass" }).click();
    await priming.getByRole("textbox", { name: "Added", exact: true }).fill("42");
    await priming.getByRole("button", { name: "Save", exact: true }).click();
    await frame.locator("html").evaluate(
      () =>
        new Promise((resolve, reject) => {
          const deadline = performance.now() + 3000;
          function check() {
            if (fixture.carbonationWrites.length) resolve();
            else if (performance.now() > deadline)
              reject(Error("Priming write did not reach fixture"));
            else requestAnimationFrame(check);
          }
          check();
        }),
    );
    assert.equal(
      await priming.evaluate(() => fixture.carbonationWrites[0].session.priming.actual_mass_g),
      42,
    );
    assert.equal(await priming.evaluate(() => fixture.carbonationAckCount), 0);
    // The mock has accepted the write and is holding its response. A fresh iframe
    // starts from the original projection while that request is still pending.
    await pickScene(page, "carbonation");
    await assertScene(frame, "carbonation");
    await pickScene(page, "priming-saved");
    await assertScene(frame, "priming-saved");
    assert.equal(await priming.evaluate(() => fixture.carbonationWrites.length), 0);
    await page.waitForLoadState("networkidle");
    assert.deepEqual(await failures(), []);

    await page.goto(route("unknown", "gallery/"));
    await page.getByRole("alert").getByText("Unknown scenario: unknown", { exact: true }).waitFor();
    await page.route("**/measurement-states.json", (request) => request.fulfill({ status: 503 }));
    await page.goto(route("boiling"));
    await page
      .getByRole("alert")
      .filter({ hasText: /measurement-states/ })
      .waitFor();

    await checkShell(browser);
    await parity(browser, fixtureBase, "dry-stout", "?pocRecipe=stout", ".screen-content");
    await parity(
      browser,
      fixtureBase,
      "hop-packages",
      "?hopPassport&managePassports",
      ".passport-card",
    );
    console.log(
      JSON.stringify({
        chromium: browser.version(),
        scenes: registration.length,
        profiles: "320/360/760/free, en/ru, light/dark, 28px",
        reset: true,
        heldWriteIsolation: true,
        directReload: true,
        invalidScene: true,
        failedFixture: true,
      }),
    );
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
