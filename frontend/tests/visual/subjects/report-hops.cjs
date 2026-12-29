const assert = require("node:assert/strict");

async function openReport(page, card) {
  const reportButton = card.getByRole("button", {
    name: await page.evaluate(() => fixture.message("brew.report.title")),
    exact: true,
  });
  const brewingReport = card.locator("#batch-panel-technology .batch-actions > ha-button");
  await card.locator(".batch-actions > ha-button").first().waitFor({ state: "attached" });
  if (await brewingReport.count()) await card.locator("#batch-tab-technology").click();
  await reportButton.click();
}

async function open(
  page,
  url,
  language,
  dark,
  enlarged = false,
  calendar = false,
  refinement = false,
) {
  const params = new URLSearchParams({ batch: "completed", hopReport: "", lang: language });
  if (enlarged) params.set("precisionSummary", "");
  if (dark) params.set("dark", "");
  if (calendar) params.set("hopCalendar", "");
  if (calendar === "regional") params.set("regionalHopClock", "");
  if (refinement) params.set("hopRefinementReport", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  if (enlarged)
    await card.evaluate(
      (node, size) => {
        document.documentElement.style.fontSize = node.style.fontSize = size;
        node.style.setProperty("--ha-font-size-m", size);
      },
      typeof enlarged === "number" ? enlarged + "px" : "20px",
    );
  await card.locator(".batches ha-list-item-button").first().click();
  await openReport(page, card);
  const section = card.locator(".report-hops");
  const button = section.locator("ha-button").getByRole("button");
  const details = section.locator("ha-expansion-panel #summary");
  if (refinement) {
    await details.click();
    async function check() {
      const expected = language === "ru" ? ["35 г", "12 г"] : ["35 g", "12 g"];
      const planned = section.locator("tbody tr td:first-of-type");
      assert.deepEqual(await planned.allTextContents(), expected);
      assert.match(await section.locator(":scope > dl dd").first().innerText(), /25[,.]3/);
      const startLabel = await page.evaluate(() => fixture.message("brew.report.hops.at_start"));
      assert.match(
        await section
          .getByText(startLabel, { exact: true })
          .evaluate((node) => node.nextElementSibling.textContent),
        /26[,.]1/,
      );
      assert.ok(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    }
    await section.locator("tbody tr").first().waitFor();
    return { card, check };
  }
  if (calendar) {
    await details.click();
    const forecasts = section.locator(".fermenter-forecast");
    async function check() {
      assert.deepEqual(
        (await forecasts.locator("dd").allTextContents()).map((value) =>
          parseFloat(value.replace(",", ".")),
        ),
        [28.1, 24.7, 22.8],
      );
      assert.equal(await forecasts.count(), 3);
      assert.ok(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    }
    await forecasts.first().waitFor();
    return { card, section, check };
  }
  await button.waitFor();
  async function check() {
    assert.equal(await button.isEnabled(), true);
    assert.deepEqual(await section.locator("tbody tr td:last-child").allTextContents(), [
      enlarged ? (language === "ru" ? "31,5 г" : "31.5 g") : language === "ru" ? "0 г" : "0 g",
      "—",
    ]);
    if (enlarged) {
      const firstPlan = section.locator("tbody tr").first().locator("td").first();
      assert.equal(await firstPlan.innerText(), language === "ru" ? "30,7 г" : "30.7 g");
    }
    assert.ok(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  }
  return { card, section, button, details, check, enlarged, language };
}

async function behavior(page, state) {
  const { button, details, section, check } = state;
  await check();
  await details.click();
  const author = await page.evaluate(() => fixture.message("brew.report.hops.author"));
  assert.equal(
    await section
      .getByText(author, { exact: true })
      .evaluate((node) => node.nextElementSibling.textContent.trim()),
    "25 IBU",
  );
  if (state.enlarged) {
    const ru = state.language === "ru";
    const portion = section.locator(".portion").first();
    for (const value of [ru ? "0,9773" : "0.9773", ru ? "31,5 г" : "31.5 g"])
      await portion.getByText(value, { exact: true }).waitFor();
    assert.ok(
      await section
        .locator("tbody td")
        .first()
        .evaluate(
          (node) =>
            parseFloat(getComputedStyle(node).fontSize) >= 20 &&
            node.scrollWidth <= node.clientWidth + 1,
        ),
    );
    const box = await button.boundingBox();
    assert.ok(box.width >= 24 && box.height >= 24);
  }
  const detailsHeader = await details.elementHandle();
  const calculate = section.locator("ha-button");
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
  await calculate.evaluate((node) => node.click());
  assert.equal(await page.evaluate(() => typeof fixture.finishFactualIbu), "function");
  await page.clock.runFor(499);
  assert.deepEqual(await calculate.evaluate((node) => [node.disabled, node.loading]), [
    true,
    false,
  ]);
  await page.clock.runFor(1);
  assert.deepEqual(await calculate.evaluate((node) => [node.disabled, node.loading]), [true, true]);
  await page.clock.resume();
  await details.evaluate((node) => node.focus({ preventScroll: true }));
  const before = await page.evaluate(() => {
    window.scrollTo(0, Math.min(window.scrollY, 180));
    return window.scrollY;
  });
  await page.evaluate(() => fixture.finishFactualIbu());
  await button.waitFor({ state: "detached" });
  await page.waitForFunction(() =>
    document
      .querySelector("brewery-card")
      .shadowRoot.querySelector(".report-hops > dl dd:last-child")
      .textContent.includes("0"),
  );
  const forecasts = section.locator(".fermenter-forecast");
  await forecasts.first().waitFor();
  assert.deepEqual(await forecasts.locator("strong").allTextContents(), [
    "Cornelius A",
    "Cornelius B",
    "Legacy",
  ]);
  assert.equal(await forecasts.nth(0).locator("dd").count(), 2);
  assert.match(await forecasts.nth(0).locator("dd").first().innerText(), /28[,.]1/);
  assert.equal(await forecasts.nth(1).locator("dd").count(), 1);
  assert.match(await forecasts.nth(1).locator("dt").innerText(), /105/);
  assert.equal(await forecasts.nth(2).locator("dd").count(), 0);
  assert.ok(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  assert.equal(
    await detailsHeader.evaluate((node) => node === node.getRootNode().activeElement),
    true,
  );
  assert.equal(await section.locator("ha-expansion-panel").evaluate((node) => node.expanded), true);
  assert.ok(Math.abs((await page.evaluate(() => window.scrollY)) - before) <= 1);
  assert.deepEqual(
    await page.evaluate(() =>
      calls.filter(({ type }) => type === "brewery/brews/calculate_factual_ibu"),
    ),
    [{ type: "brewery/brews/calculate_factual_ibu", batch_id: "batch-1", expected_revision: 5 }],
  );
  await page.evaluate(() =>
    fixture.refreshFermenters([
      { id: "first", name: "Cornelius A", today_ibu: 22.8, in_30_days_ibu: 21.3 },
    ]),
  );
  await forecasts.nth(1).waitFor({ state: "detached" });
  assert.equal(await forecasts.first().locator("dd").count(), 2);
  assert.match(await forecasts.first().locator("dd").first().innerText(), /22[,.]8/);
  const panel = section.locator("ha-expansion-panel");
  async function toggleDetails(expanded) {
    await details.click();
    await details.and(panel.locator(`[aria-expanded="${expanded}"]`)).waitFor();
    await panel.evaluate(async (host) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await Promise.allSettled(
        host.shadowRoot.getAnimations().map((animation) => animation.finished),
      );
    });
    assert.equal(await panel.evaluate((node) => node.expanded), expanded);
  }
  await toggleDetails(false);
  await toggleDetails(true);
  assert.match(await forecasts.first().locator("dd").first().innerText(), /22[,.]8/);
  const traceStart = await page.evaluate(() => calls.length);
  const observation = section.locator("time");
  const originalObservation = await observation.getAttribute("datetime");
  assert.equal(originalObservation, "2026-10-25T02:00:00Z");
  const oldLabel = await observation.innerText();
  const observationLabel = await page.evaluate(() =>
    fixture.message("brew.report.hops.at_observation"),
  );
  await page.clock.setFixedTime(new Date("2026-10-26T02:05:00Z"));
  await page.evaluate(() =>
    fixture.holdCalendarReport("2026-10-26T02:00:00Z", [
      { id: "first", name: "Cornelius A", today_ibu: 21.3 },
    ]),
  );
  await page.waitForFunction(() => typeof fixture.releaseCalendarReport === "function");
  assert.equal(await observation.getAttribute("datetime"), originalObservation);
  assert.equal(await observation.innerText(), oldLabel);
  assert.equal(await forecasts.first().locator("dt").first().innerText(), observationLabel);
  assert.match(await forecasts.first().locator("dd").first().innerText(), /22[,.]8/);
  assert.equal(await forecasts.first().locator("dd").count(), 2);
  assert.equal(await section.locator("ha-expansion-panel").evaluate((node) => node.expanded), true);

  await page.evaluate(() => fixture.releaseCalendarReport());
  await section.locator('time[datetime="2026-10-26T02:00:00Z"]').waitFor();
  assert.notEqual(await observation.innerText(), oldLabel);
  assert.match(await forecasts.first().locator("dd").innerText(), /21[,.]3/);
  assert.match(await forecasts.first().locator("dt").innerText(), /105/);
  assert.equal(await section.locator("ha-expansion-panel").evaluate((node) => node.expanded), true);

  await page.clock.setFixedTime(new Date("2026-10-27T02:05:00Z"));
  await page.evaluate(() =>
    fixture.holdCalendarReport("2026-10-27T02:00:00Z", [
      { id: "late", name: "Late fermenter", today_ibu: 19 },
    ]),
  );
  await page.waitForFunction(() => typeof fixture.releaseCalendarReport === "function");
  await state.card.locator(".navigation ha-button").first().click();
  await state.card.locator(".navigation ha-button").first().click();
  await state.card.locator(".batches ha-list-item-button").nth(1).click();
  await openReport(page, state.card);
  await details.click();
  await forecasts.getByText("Other fermenter", { exact: true }).waitFor();
  assert.deepEqual(await forecasts.locator("strong").allTextContents(), ["Other fermenter"]);
  assert.equal(await forecasts.locator("dd").count(), 0);
  await page.evaluate(async () => {
    fixture.releaseCalendarReport();
    await new Promise(requestAnimationFrame);
  });
  assert.deepEqual(await forecasts.locator("strong").allTextContents(), ["Other fermenter"]);
  assert.deepEqual(
    await page.evaluate(
      (from) =>
        [...new Set(calls.slice(from).map(({ type }) => type))].filter(
          (type) =>
            ![
              "brewery/batches/list",
              "brewery/batches/get",
              "brewery/brews/get",
              "brewery/brews/report",
              "brewery/recipes/list",
              "brewery/recipes/get",
              "brewery/recipes/water",
              "brewery/brews/subscribe",
            ].includes(type),
        ),
      traceStart,
    ),
    [],
  );
}

module.exports = {
  open,
  behavior,
  targets: {
    section: { selector: ".report-hops", properties: ["width", "font-size"] },
    doses: { selector: ".report-hops table", properties: ["width", "table-layout"] },
  },
};

module.exports.calendar = {
  open: (page, url, language, dark) => open(page, url, language, dark, false, true),
  targets: {
    section: { selector: ".report-hops", properties: ["width", "font-size"] },
    first: { selector: ".fermenter-forecast:first-of-type", properties: ["width", "font-size"] },
  },
};

module.exports.refinement = {
  open: (page, url, language, dark) => open(page, url, language, dark, false, false, true),
  targets: module.exports.targets,
};
