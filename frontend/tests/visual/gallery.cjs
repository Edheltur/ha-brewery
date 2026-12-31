const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const [base, fixtureBase] = process.argv.slice(2);
const cardSelector = "brewery-card, brewery-hop-packages-card";

const signatures = {
  catalog: (card) => card.locator(".recipes").getByText("Other recipe", { exact: true }),
  "dry-stout": (card) => card.getByText("Pale malt", { exact: true }),
  "water-plan": (card) => card.locator(".water-total").filter({ hasText: "40" }),
  boiling: (card) =>
    card.locator("form").getByRole("textbox", { name: "Temperature", exact: true }),
  journal: (card) => card.locator(".timeline .entry .facts").first(),
  report: (card) => card.locator("article.report"),
  "hop-packages": (card) => card.locator(".passport-choice").first(),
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

async function assertReadOnlyBoot(card) {
  const requests = await card.evaluate(() => calls.map(({ type, action }) => ({ type, action })));
  for (const { type, action } of requests) {
    if (type === "brewery/brews/fermentation") {
      assert.equal(action, "status");
      continue;
    }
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
    await assertReadOnlyBoot(card);
  } catch (error) {
    throw Error(`${id}: ${error.message}\n${await card.innerText().catch(() => "")}`);
  }
}

async function parity(browser, reference, id, query, selector) {
  const context = await browser.newContext({ viewport: { width: 360, height: 900 } });
  try {
    const gallery = await context.newPage();
    const existing = await context.newPage();
    await gallery.goto(route(id));
    await existing.goto(new URL(query, reference).href);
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
    await page.locator("#scenes a").first().waitFor();
    const registration = await page
      .locator("#scenes a")
      .evaluateAll((links) => links.map((link) => new URL(link.href).searchParams.get("scene")));
    assert.equal(registration.length, 16);
    assert.deepEqual([...registration].sort(), Object.keys(signatures).sort());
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
    await page.locator("[name=width]").selectOption("760");
    await frame.locator('html[data-scene="dry-stout"]').waitFor();
    assert.equal(await frame.locator("html").evaluate(() => innerWidth), 760);
    await page.locator("[name=width]").selectOption("free");
    await frame.locator('html[data-scene="dry-stout"]').waitFor();
    assert.equal(await frame.locator("html").evaluate(() => innerWidth), 360);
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
    await page.locator("#reset").click();
    await assertScene(frame, "carbonation-new");
    assert.equal(await input.inputValue(), "");
    await page.locator('#scenes a[href*="scene=forced-active"]').click();
    await assertScene(frame, "forced-active");
    await frame.getByRole("button", { name: "Back to carbonation sessions" }).click();
    await frame.locator("fieldset.carbonation ha-list-item-button").nth(1).waitFor();
    await page.locator('#scenes a[href*="scene=priming-saved"]').click();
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
    await page.getByRole("link", { name: "Carbonation sessions", exact: true }).click();
    await assertScene(frame, "carbonation");
    await page.locator('#scenes a[href*="scene=priming-saved"]').click();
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
