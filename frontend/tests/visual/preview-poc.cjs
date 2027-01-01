const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

async function observe(context, base, scenario, profile, cache) {
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  await page.addInitScript(() => performance.setResourceTimingBufferSize(10000));
  if (cache === "disabled") {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  }
  const requests = [];
  const consoleMessages = [];
  const pageErrors = [];
  const requestFailed = [];
  const expectedWsDiagnostics = [];
  const responses = [];
  const sockets = [];
  page.on("request", (request) => requests.push(request.url()));
  page.on("websocket", (socket) => sockets.push(socket.url()));
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (log) => {
    const message = { level: log.type(), text: log.text() };
    if (
      scenario === "failure" &&
      message.text === "Brewery WebSocket request failed {code: unauthorized}"
    ) {
      expectedWsDiagnostics.push(message);
    } else if (message.level === "error" || message.level === "warning") {
      consoleMessages.push(message);
    }
  });
  page.on("requestfailed", (request) =>
    requestFailed.push({ url: request.url(), error: request.failure().errorText }),
  );
  page.on("response", (response) => responses.push([response.status(), response.url()]));
  try {
    const url = new URL(base);
    let picker;
    // Give Back a previous document without fetching a site resource.
    const priorUrl = "data:text/html," + encodeURIComponent('<link rel="icon" href="data:,">');
    const card = page.locator("brewery-card");
    const detail = card.getByText("Pale malt", { exact: true });
    const readCalls = () =>
      page.evaluate(() =>
        calls.map(({ type, recipe_id }) => ({ type, ...(recipe_id && { recipe_id }) })),
      );
    const observations = {};
    const recipeRead = (recipe_id) => ({ type: "brewery/recipes/get", recipe_id });
    if (scenario === "selector") {
      url.search = "hopPassport&managePassports&lang=en";
    } else if (scenario === "measurement") {
      url.search = "brew&measurements&measurementStage=boil&lang=en";
    } else {
      url.search = "batchNavigation&lang=en";
      if (scenario === "late") url.searchParams.set("previewPocLateRecipe", "");
      if (scenario === "failure") url.searchParams.set("previewPocRejectRecipe", "");
      if (process.env.BREW_POC_EXPLICIT) {
        url.searchParams.set("pocRecipe", scenario === "missing" ? "preview-poc-missing" : "stout");
      } else {
        // Probe the existing decoder with an isolated, synthetic saved session.
        await page.addInitScript(
          (recipeId) => {
            if (!new URLSearchParams(location.search).has("batchNavigation")) return;
            if (new URLSearchParams(location.search).has("organic")) {
              sessionStorage.clear();
              return;
            }
            if (sessionStorage.getItem("preview-poc-seeded")) return;
            const identity =
              "ha-brewery/navigation:" +
              JSON.stringify([1, "fixture-user", location.pathname, "brewery-card", null]);
            sessionStorage.setItem(
              identity,
              JSON.stringify({
                version: 1,
                identity,
                entries: [
                  { key: 0, screen: { name: "catalog" } },
                  { key: 1, screen: { name: "recipe", id: recipeId } },
                ],
                cursor: 1,
                nextKey: 2,
                writes: [],
              }),
            );
            sessionStorage.setItem("preview-poc-seeded", "1");
          },
          scenario === "missing" ? "preview-poc-missing" : "stout",
        );
      }
    }
    url.searchParams.set("lang", profile.language);
    if (process.env.BREW_POC_STANDALONE_THEME) url.searchParams.set("standaloneTheme", "");
    if (profile.dark) url.searchParams.set("dark", "");
    if (scenario === "recipe") {
      await page.goto(priorUrl);
      responses.length = 0;
      consoleMessages.length = 0;
      pageErrors.length = 0;
      requestFailed.length = 0;
    }
    await page.goto(url.href, { waitUntil: "domcontentloaded" });
    if (scenario === "selector") {
      const label = profile.language === "ru" ? "Упаковка дома" : "Home packaging";
      const choice = profile.language === "ru" ? "Не указано" : "Unspecified";
      const packages = page.locator("brewery-hop-packages-card");
      await packages.locator(".passport-choice").first().click();
      picker = packages.locator(".passport-editor ha-select").filter({
        has: page.getByText(label, { exact: true }),
      });
      await picker.locator("ha-picker-field").getByRole("button").click();
      await picker.locator("ha-dropdown-item").getByText(choice, { exact: true }).waitFor();
      assert.equal(
        await picker.evaluate((node) => node.constructor === customElements.get("ha-select")),
        true,
      );
      observations.selector = `${label} → ${choice} (registered ha-select)`;
    } else if (scenario === "measurement") {
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-tab-technology").click();
      await card.getByText("Open brew", { exact: true }).click();
      const stage = card.locator(".stage h3");
      await stage.getByText("Boiling", { exact: true }).waitFor();
      await card.getByRole("button", { name: "Measure wort", exact: true }).click();
      await card.getByRole("radio", { name: "Record post-boil volume" }).click();
      const temperature = card
        .locator("form")
        .getByRole("textbox", { name: "Temperature", exact: true });
      await temperature.waitFor();
      const value = await temperature.inputValue();
      assert.equal(value, "100");
      observations.measurement = {
        stage: await stage.innerText(),
        postBoilTemperatureC: Number(value),
      };
      assert.ok(
        responses.some(
          ([status, href]) => status === 200 && href.endsWith("/measurement-states.json"),
        ),
      );
    } else {
      if (scenario === "late") {
        await page.waitForFunction(() => Boolean(window.fixture?.releasePreviewRecipe));
        await page.evaluate(() => {
          fixture.disconnect();
          fixture.reconnect();
        });
        await detail.waitFor();
        await page.evaluate(async () => {
          fixture.releasePreviewRecipe();
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        });
        assert.equal(await card.getByText("Stale recipe", { exact: true }).count(), 0);
        assert.equal(
          await card.getByRole("heading", { name: "Dry stout", exact: true }).isVisible(),
          true,
        );
        assert.equal(await detail.isVisible(), true);
        const reads = await readCalls();
        assert.deepEqual(reads, [recipeRead("stout"), recipeRead("stout")]);
        observations.afterStaleRelease = {
          heading: "Dry stout",
          recipeId: reads[1].recipe_id,
          ingredient: "Pale malt",
        };
      }
      if (scenario === "missing") await card.locator(".recipes").waitFor();
      else if (scenario === "failure") await card.locator("ha-alert[alert-type=error]").waitFor();
      else await detail.waitFor();
      const calls = await readCalls();
      if (scenario === "recipe" || scenario === "failure") {
        assert.deepEqual(calls, [recipeRead("stout")]);
        if (scenario === "recipe") {
          await card.getByRole("heading", { name: "Dry stout", exact: true }).waitFor();
          observations.recipe = {
            heading: "Dry stout",
            recipeId: "stout",
            ingredient: "Pale malt",
          };
        } else {
          assert.equal(expectedWsDiagnostics.length, 1);
          observations.failure = "visible error alert";
        }
      } else if (scenario === "missing") {
        assert.deepEqual(calls, [
          recipeRead("preview-poc-missing"),
          { type: "brewery/recipes/list" },
          { type: "brewery/batches/list" },
        ]);
        observations.missing = "catalog";
      }
    }
    assert.equal(await page.locator("html").getAttribute("lang"), profile.language);
    assert.equal(
      await page.locator("body").evaluate((body) => body.classList.contains("dark")),
      profile.dark,
    );
    const scenarioReadyMs = await page.evaluate(() => Math.round(performance.now()));
    await page.waitForLoadState("networkidle");
    const network = await page.evaluate(() => {
      const entries = [
        ...performance.getEntriesByType("navigation"),
        ...performance.getEntriesByType("resource"),
      ];
      return {
        timingEntries: entries.length,
        transferSize: entries.reduce((sum, item) => sum + item.transferSize, 0),
        encodedBodySize: entries.reduce((sum, item) => sum + item.encodedBodySize, 0),
        timingMs: Math.round(performance.now()),
      };
    });
    const result = {
      base,
      scenario,
      profile,
      cache,
      ...network,
      scenarioReadyMs,
      observations,
      consoleMessages: consoleMessages.slice(),
      pageErrors: pageErrors.slice(),
      requestFailed: requestFailed.slice(),
      expectedWsDiagnostics: expectedWsDiagnostics.slice(),
      failedResponses: responses.filter(([status]) => status >= 400),
      outsidePrefix: responses.filter(([, href]) => !href.startsWith(base)),
      calls: await readCalls(),
    };
    if (scenario === "recipe") {
      result.initialHistory = await page.evaluate(() => ({
        length: history.length,
        state: history.state,
      }));
      assert.equal(result.initialHistory.state, null);
      const back = card.getByRole("button", { name: "Return to catalog" });
      result.cardBackEnabled = await back.isEnabled();
      await page.goBack();
      assert.equal(page.url(), priorUrl);
      await page.goForward();
      await detail.waitFor();
      await page.waitForLoadState("networkidle");
      result.coldBrowserBackForward = "leaves the fixture; Forward restores the same recipe";
      result.cardBackEnabledAfterForward = await back.isEnabled();
      if (process.env.BREW_POC_EXPLICIT) {
        assert.equal(result.cardBackEnabled, true);
        assert.equal(result.cardBackEnabledAfterForward, true);
        await back.click();
        await card.locator(".recipes").waitFor();
        assert.equal(await page.evaluate(() => history.state), null);
      }
      await page.goto(new URL("?batchNavigation&lang=en&organic", url).href);
      await card.locator(".recipes").getByText("Dry stout", { exact: true }).click();
      await detail.waitFor();
      await page.waitForLoadState("networkidle");
      await page.goBack();
      await card.locator(".recipes").waitFor();
      await page.waitForLoadState("networkidle");
      await page.goForward();
      await detail.waitFor();
      await page.waitForLoadState("networkidle");
      result.organicBrowserBackForward = true;
    }
    if (process.env.BREW_PREVIEW_MATRIX && scenario === "selector") {
      const dialogUrl = new URL(url);
      dialogUrl.searchParams.set("passportDeletion", "");
      await page.goto(dialogUrl.href);
      const packages = page.locator("brewery-hop-packages-card");
      await packages
        .locator("li")
        .filter({ hasText: /5[,.]01/ })
        .locator(".passport-choice")
        .click();
      await packages.getByRole("button", { name: "Удалить", exact: true }).click();
      const dialog = page.locator("brewery-delete-dialog");
      await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
      await dialog.waitFor({ state: "detached" });
      assert.ok(!(await readCalls()).some(({ type }) => type === "brewery/hop_packages/delete"));
    }
    if (process.env.BREW_PREVIEW_MATRIX && scenario === "measurement") {
      await page.goto(new URL("?batchNavigation&staleHopStart=current", url).href);
      await page.waitForFunction(() => Boolean(window.fixture?.request));
      await assert.rejects(
        page.evaluate(() => fixture.request({ type: "brewery/preview_unknown" })),
        /brewery\/preview_unknown/,
      );
    }
    await page.waitForLoadState("networkidle");
    assert.deepEqual(sockets, [], "the fixture uses in-page WS handlers");
    if (!process.env.BREW_POC_RAW) {
      assert.deepEqual(
        requests.filter((href) => !href.startsWith(base)),
        [],
        "external requests",
      );
      assert.deepEqual(
        responses.filter(([status]) => status >= 400),
        [],
        "failedResponses",
      );
      assert.deepEqual(
        responses.filter(([, href]) => !href.startsWith(base)),
        [],
        "outsidePrefix",
      );
      assert.deepEqual(requestFailed, [], "requestFailed");
      assert.deepEqual(consoleMessages, [], "consoleMessages");
      assert.deepEqual(pageErrors, [], "pageErrors");
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(
      JSON.stringify({
        base,
        scenario,
        consoleMessages,
        pageErrors,
        requestFailed,
        expectedWsDiagnostics,
        failures: responses.filter(([status]) => status >= 400),
      }),
    );
    throw error;
  } finally {
    await page.close();
  }
}

async function checkInitialCarbonation(browser, base) {
  const page = await browser.newPage();
  const url = new URL(
    "?batch=completed&lang=en&primingVisual&carbonationActions&initialCarbonation=session-a&initialCarbonationOverview",
    base,
  );
  const marker = () => page.evaluate(() => history.state?.["ha-brewery/navigation"]);
  const card = page.locator("brewery-card").first();
  const panel = card.locator("#batch-panel-carbonation");
  const tab = card.locator("#batch-tab-carbonation");
  const overview = card.locator("#batch-tab-overview");
  const back = card.locator(".navigation ha-button").first();
  const details = panel.locator("h4").first();
  const row = panel.locator('ha-list-item-button[data-session-id="session-a"]');
  const destination = "North cellar · Cornelius keg and serving vessel";
  try {
    await page.goto(new URL("process.json", base).href);
    const length = await page.evaluate(() => history.length);
    await page.goto(url.href);
    await details.waitFor();
    assert.ok((await details.innerText()).includes(destination));
    assert.deepEqual(await page.evaluate(() => fixture.carbonationReads), ["batch-1"]);
    assert.equal(await card.locator(".batches").count(), 0);
    assert.equal(await tab.getAttribute("aria-selected"), "true");
    assert.equal(await back.isEnabled(), true);
    assert.equal(await marker(), undefined);
    assert.equal(await page.evaluate(() => history.length), length + 1);
    await page.goBack();
    assert.equal(page.url(), new URL("process.json", base).href);
    await page.goForward();
    await details.waitFor();
    await back.click();
    assert.equal(await overview.getAttribute("aria-selected"), "true");
    assert.equal(await details.isVisible(), false);
    await tab.click();
    await row.waitFor();
    assert.equal(await marker(), undefined);
    await row.click();
    await details.waitFor();
    const opened = await marker();
    assert.equal(opened.base, 1);
    assert.equal(opened.key, 3);
    await overview.click();
    await page.waitForFunction(() => history.state?.["ha-brewery/navigation"]?.key === 1);
    await page.waitForFunction(
      (node) => node.getAttribute("aria-selected") === "true",
      await overview.elementHandle(),
    );
    await page.goForward();
    await details.waitFor();
    assert.deepEqual(await marker(), opened);
    assert.deepEqual(await page.evaluate(() => fixture.carbonationWrites), []);

    const missing = new URL(url);
    missing.searchParams.set("initialCarbonation", "missing-session");
    missing.searchParams.delete("initialCarbonationOverview");
    await page.goto(missing.href);
    await row.waitFor();
    assert.equal(await marker(), undefined);
    assert.deepEqual(await page.evaluate(() => fixture.carbonationWrites), []);
    const parent = new URL(url);
    parent.searchParams.set("initialCarbonationParent", "");
    await page.goto(parent.href);
    await overview.waitFor();
    assert.equal(await overview.getAttribute("aria-selected"), "true");
    assert.deepEqual(await page.evaluate(() => fixture.carbonationReads), []);
    assert.equal(await details.isVisible(), false);
    assert.equal(await marker(), undefined);
    await tab.click();
    await row.click();
    await details.waitFor();
    assert.equal((await marker()).key, 3);
    await page.goBack();
    await row.waitFor();
    await page.goForward();
    await details.waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.carbonationWrites), []);

    const held = new URL(url);
    held.searchParams.set("initialCarbonation", "second-a");
    held.searchParams.set("holdInitialCarbonation", "");
    held.searchParams.set("secondInitialCard", "");
    await page.goto(held.href);
    const second = page.locator("brewery-card").nth(1);
    const recipe = second.getByRole("heading", { name: "Dry stout", exact: true });
    await recipe.waitFor();
    await page.waitForFunction(() => fixture.carbonationReads.includes("batch-1"));
    const heldLength = await page.evaluate(() => history.length);
    assert.equal(await details.isVisible(), false);
    await back.click();
    assert.equal(await overview.getAttribute("aria-selected"), "true");
    await page.evaluate(async () => {
      fixture.releaseCarbonationRead();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await details.isVisible(), false);
    assert.equal(await card.getByText("Obsolete connection reply", { exact: false }).count(), 0);
    assert.equal(await recipe.isVisible(), true);
    await tab.click();
    await panel.locator('[data-session-id="second-a"]').click();
    await details.waitFor();
    assert.doesNotMatch(await details.innerText(), /Obsolete connection reply/);
    await second.getByRole("button", { name: "Return to catalog" }).click();
    await second.locator(".recipes").waitFor();
    assert.equal(await details.isVisible(), true);
    assert.equal((await marker()).key, 3);
    assert.equal(await page.evaluate(() => history.length), heldLength + 1);
    assert.deepEqual(await page.evaluate(() => fixture.carbonationWrites), []);
    console.log(
      "Explicit carbonation: both cursors, source tab, real Back/Forward, missing session, late GET and same-document isolation passed",
    );
  } finally {
    await page.close();
  }
}

async function checkFixtureFailures(browser, base) {
  const page = await browser.newPage();
  try {
    await page.goto(base);
    await page.locator("brewery-card").waitFor();
    await page.evaluate(async () => {
      const { connection } = await import(new URL("connection.js", location.href).href);
      const stop = await connection.subscribeMessage(
        () => {
          throw Error("Unexpected catalog event");
        },
        { type: "brewery/catalog/subscribe" },
      );
      await stop();
    });
    await assert.rejects(
      page.evaluate(async () => {
        const { connection } = await import(new URL("connection.js", location.href).href);
        await connection.subscribeMessage(() => {}, { type: "brewery/preview_unknown" });
      }),
      /Unsupported fixture subscription: brewery\/preview_unknown/,
    );
    const focusStyle = new URL("ha-focus.css", base).href;
    await page.route(focusStyle, (route) =>
      route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Missing CSS</h1>" }),
    );
    const response = page.waitForResponse(focusStyle);
    const error = page.waitForEvent("pageerror");
    await page.goto(new URL("?buttonStyles", base).href);
    assert.equal((await response).status(), 404);
    assert.equal((await error).message, "Failed to load ha-focus.css: HTTP 404");
    assert.equal(await page.locator("brewery-card").count(), 0);
    console.log("Fixture smoke: catalog no-op, unknown subscription and focus CSS 404 passed");
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.BREW_CHROMIUM });
  try {
    console.log(browser.version());
    const scenarios = (
      process.env.BREW_POC_SCENARIOS ?? "recipe,selector,failure,missing,late"
    ).split(",");
    for (const base of process.argv.slice(2)) {
      if (process.env.BREW_PREVIEW_FAILURES) {
        await checkFixtureFailures(browser, base);
        continue;
      }
      if (process.env.BREW_POC_EXPLICIT && !process.env.BREW_PREVIEW_MATRIX)
        await checkInitialCarbonation(browser, base);
      const profiles = process.env.BREW_PREVIEW_MATRIX
        ? [
            { scenario: "recipe", width: 360, language: "en", dark: false },
            { scenario: "selector", width: 760, language: "ru", dark: true },
            { scenario: "measurement", width: 360, language: "en", dark: false },
          ]
        : scenarios.map((scenario) => ({ scenario, width: 360, language: "en", dark: false }));
      for (const { scenario, ...profile } of profiles) {
        const context = await browser.newContext({
          viewport: { width: profile.width, height: 900 },
        });
        try {
          if (process.env.BREW_PREVIEW_CACHE) {
            await observe(context, base, scenario, profile, "cold");
            await observe(context, base, scenario, profile, "warm");
          } else {
            await observe(context, base, scenario, profile, "disabled");
          }
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
