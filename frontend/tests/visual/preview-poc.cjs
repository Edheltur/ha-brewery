const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

async function observe(browser, base, scenario) {
  const page = await browser.newPage({ viewport: { width: 360, height: 900 } });
  page.setDefaultTimeout(20000);
  await page.addInitScript(() => performance.setResourceTimingBufferSize(10000));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  const errors = [];
  const responses = [];
  const sockets = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (log) => {
    if (log.type() === "error" || log.type() === "warning") errors.push(log.text());
  });
  page.on("requestfailed", (request) =>
    errors.push(request.url() + " " + request.failure().errorText),
  );
  page.on("response", (response) => responses.push([response.status(), response.url()]));
  try {
    const url = new URL(base);
    let picker;
    const priorUrl = new URL("process.json", url).href;
    const card = page.locator("brewery-card");
    const detail = card.getByText("Pale malt", { exact: true });
    const readCalls = () => page.evaluate(() => calls.map(({ type }) => type));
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
    if (scenario === "recipe") {
      await page.goto(priorUrl);
      responses.length = 0;
      errors.length = 0;
    }
    await page.goto(url.href, { waitUntil: "domcontentloaded" });
    if (scenario === "selector") {
      const packages = page.locator("brewery-hop-packages-card");
      await packages.locator(".passport-choice").first().click();
      picker = packages.locator(".passport-editor ha-select").filter({
        has: page.getByText("Home packaging", { exact: true }),
      });
      await picker.locator("ha-picker-field").getByRole("button").click();
      await picker.locator("ha-dropdown-item").getByText("Unspecified", { exact: true }).waitFor();
      assert.equal(
        await picker.evaluate((node) => node.constructor === customElements.get("ha-select")),
        true,
      );
    } else if (scenario === "measurement") {
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-tab-technology").click();
      await card.getByText("Open brew", { exact: true }).click();
      await card.locator(".brew-controls").waitFor();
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
          (await readCalls()).filter((type) => type === "brewery/recipes/get").length,
          2,
        );
      }
      if (scenario === "missing") await card.locator(".recipes").waitFor();
      else if (scenario === "failure") await card.locator("ha-alert[alert-type=error]").waitFor();
      else await detail.waitFor();
      assert.ok((await readCalls()).includes("brewery/recipes/get"));
    }
    const scenarioReadyMs = await page.evaluate(() => Math.round(performance.now()));
    await page.waitForLoadState("networkidle");
    const network = await page.evaluate(() => {
      const entries = [
        ...performance.getEntriesByType("navigation"),
        ...performance.getEntriesByType("resource"),
      ];
      return {
        requests: entries.length,
        transferBytes: entries.reduce((sum, item) => sum + item.transferSize, 0),
        bodyBytes: entries.reduce((sum, item) => sum + item.encodedBodySize, 0),
        timingMs: Math.round(performance.now()),
      };
    });
    const result = {
      base,
      scenario,
      ...network,
      scenarioReadyMs,
      errors,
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
      result.coldBrowserBackForward = "leaves the fixture; Forward restores the same recipe";
      result.cardBackEnabledAfterForward = await back.isEnabled();
      await page.goto(new URL("?batchNavigation&lang=en&organic", url).href);
      await card.locator(".recipes").getByText("Dry stout", { exact: true }).click();
      await detail.waitFor();
      await page.goBack();
      await card.locator(".recipes").waitFor();
      await page.goForward();
      await detail.waitFor();
      result.organicBrowserBackForward = true;
    }
    assert.deepEqual(sockets, [], "the fixture uses in-page WS handlers");
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(
      JSON.stringify({
        base,
        scenario,
        errors,
        failures: responses.filter(([status]) => status >= 400),
      }),
    );
    throw error;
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
      for (const scenario of scenarios) await observe(browser, base, scenario);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
