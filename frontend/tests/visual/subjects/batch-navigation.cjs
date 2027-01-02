const assert = require("node:assert/strict");
const checkWorkLayout = require("./carbonation-work-layout.cjs");

async function visibleSelection(page, tab, width, focused = false) {
  await page.waitForFunction(
    ({ node, width, focused }) => {
      const base = node.shadowRoot?.querySelector('[part~="base"]');
      const nav = node.parentElement.shadowRoot?.querySelector(".nav");
      if (!base || !nav || node.getAttribute("aria-selected") !== "true") return false;
      const label = [...node.childNodes].find(
        (child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim(),
      );
      if (!label) return false;
      const range = document.createRange();
      range.setStart(label, label.textContent.search(/\S/));
      range.setEnd(label, label.textContent.trimEnd().length);
      const text = range.getBoundingClientRect();
      const bounds = base.getBoundingClientRect();
      const band = nav.getBoundingClientRect();
      const card = node.getRootNode().host;
      const style = getComputedStyle(base);
      return (
        (!focused || node.matches(":focus")) &&
        style.fontSize === "28px" &&
        style.whiteSpace === "nowrap" &&
        range.getClientRects().length === 1 &&
        text.width > 0 &&
        text.left >= bounds.left - 1 &&
        text.right <= bounds.right + 1 &&
        text.top >= bounds.top - 1 &&
        text.bottom <= bounds.bottom + 1 &&
        bounds.left >= band.left - 1 &&
        bounds.right <= band.right + 1 &&
        card.getBoundingClientRect().width === width &&
        card.scrollWidth <= card.clientWidth + 1
      );
    },
    { node: await tab.elementHandle(), width, focused },
  );
}

async function styleCard(card) {
  await card.evaluate((node) => {
    document.documentElement.style.fontSize = node.style.fontSize = "28px";
    node.style.setProperty("--ha-font-size-m", "28px");
  });
}

async function checkReportReturn(page, url, width, language) {
  await page.setViewportSize({ width: width + 24, height: 540 });
  await page.goto(
    new URL(
      "?" +
        new URLSearchParams({
          batch: "completed",
          hopReport: "",
          fermentationPortion: "",
          ...(width === 360 && { fermentationPair: "" }),
          lang: language,
        }),
      url,
    ).href,
  );
  const card = page.locator("brewery-card");
  await styleCard(card);
  const ru = language === "ru";
  let name = ru ? "Ферментер с длинным названием" : "Fermenter with a long name";
  if (width === 360) {
    await page.evaluate(() => sessionStorage.removeItem("fixture-fermentation-linked"));
    const openPair = async () => {
      await page.waitForFunction(() => window.fixture);
      await page.evaluate(() => window.fixture.setAdmin(true));
      await card.locator(".batches ha-list-item-button").first().click();
      await card.locator("#batch-tab-fermentation").click();
    };
    const pair = card.locator("#batch-panel-fermentation .fermentation-row");
    const create = pair.getByRole("button", {
      name: ru ? "Создать ферментацию" : "Create fermentation",
    });
    assert.equal(await card.locator(".fermentation-line").count(), 0);
    await openPair();
    await create.nth(1).waitFor();
    assert.equal(await create.count(), 2);
    assert.equal(await pair.getByText(ru ? "Без связи" : "Unlinked", { exact: true }).count(), 0);
    await page.evaluate(() => {
      sessionStorage.setItem("fixture-fermentation-linked", "1");
      history.replaceState(null, "", window.location.pathname + window.location.search);
    });
    await page.reload();
    await styleCard(card);
    const line = card.locator(".batches ha-list-item-button").first().locator(".fermentation-line");
    await line.getByText(ru ? "Нет данных" : "No data", { exact: true }).waitFor();
    await openPair();
    await create.waitFor();
    assert.equal(await create.count(), 1);
    assert.equal(
      await pair
        .first()
        .getByText(ru ? "Нет данных" : "No data", { exact: true })
        .count(),
      1,
    );
    assert.equal(
      await pair
        .last()
        .getByRole("button", { name: ru ? "Создать ферментацию" : "Create fermentation" })
        .count(),
      1,
    );
    name = ru ? "Корнелиус №1" : "Cornelius #1";
    assert.equal(
      await pair.first().locator("strong").innerText(),
      `${name} · 14 ${ru ? "л" : "L"}`,
    );
    assert.equal(
      await pair.last().locator("strong").innerText(),
      ru ? "Корнелиус №2 · 13 л" : "Cornelius #2 · 13 L",
    );
    assert.equal(await pair.locator(".portion-readings").count(), 0);
    assert.equal(await pair.getByText(ru ? "Без связи" : "Unlinked", { exact: true }).count(), 0);
  } else {
    await card.locator(".batches ha-list-item-button").first().click();
  }
  const brewing = card.locator("#batch-tab-technology");
  const overview = card.locator("#batch-tab-overview");
  const brewingPanel = card.locator("#batch-panel-technology");
  const openReport = brewingPanel.locator(".batch-actions > ha-button").getByRole("button");
  const report = card.locator(".report");
  const fermentation = card.locator("#batch-tab-fermentation");
  await fermentation.click();
  await visibleSelection(page, fermentation, width);
  const portion = card.locator("#batch-panel-fermentation .fermentation-row").first();
  await portion.waitFor();
  assert.ok((await portion.innerText()).includes(name));
  await portion.evaluate((row) => {
    const label = row.querySelector("strong");
    const readings = row.querySelector(".portion-readings");
    const range = document.createRange();
    range.selectNodeContents(label);
    const card = row.getRootNode().host;
    const bounds = card.getBoundingClientRect();
    for (const rect of [
      ...range.getClientRects(),
      ...(readings ? [readings.getBoundingClientRect()] : []),
    ]) {
      if (rect.left < bounds.left || rect.right > bounds.right || rect.width <= 0) {
        throw new Error("Fermentation portion is clipped");
      }
    }
    if (getComputedStyle(label).fontSize !== "28px")
      throw new Error("Fermenter label is not enlarged");
  });
  await brewing.click();
  await openReport.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => window.scrollY > 0);
  const scroll = await page.evaluate(() => window.scrollY);
  await openReport.click();
  await report.waitFor();
  await card.locator(".navigation > ha-button").first().getByRole("button").click();
  await brewingPanel.waitFor();
  await page.waitForFunction((previous) => Math.abs(window.scrollY - previous) <= 1, scroll);
  // Reveal the tab strip vertically, without focusing or horizontally scrolling any tab.
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await visibleSelection(page, brewing, width);

  await openReport.click();
  await report.waitFor();
  const history = await page.evaluate(() => window.history.length);
  const details = language === "ru" ? "Детали партии" : "Batch details";
  await card.getByRole("button", { name: details, exact: true }).click();
  await visibleSelection(page, overview, width);
  await page.waitForFunction(() => window.scrollY === 0);
  assert.equal(
    await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return window.scrollY;
    }),
    0,
  );
  assert.equal(await page.evaluate(() => window.history.length), history);
  assert.ok(await brewingPanel.isHidden());
}

module.exports = async function batchNavigation(page, url, width, language) {
  await page.route("**/*", (route) => route.continue());
  const params = new URLSearchParams({
    batch: "planned",
    blockers: "",
    spacingStart: "",
    batchNavigation: "",
    lang: language,
  });
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await styleCard(card);
  await card.locator(".batches ha-list-item-button").click();
  const tabs = card.locator(".batch-tabs ha-tab-group-tab");
  const overview = tabs.nth(0);
  const ingredients = tabs.nth(1);
  const brewing = tabs.nth(2);
  const primary = card.locator("#batch-panel-technology .batch-actions > ha-button");
  await overview.waitFor();
  assert.deepEqual(await tabs.evaluateAll((nodes) => nodes.map((node) => node.panel)), [
    "overview",
    "ingredients",
    "technology",
    "fermentation",
    "carbonation",
  ]);
  await visibleSelection(page, overview, width);
  assert.ok(await primary.isHidden());
  const actions = card.locator("#batch-panel-overview .batch-actions");
  assert.equal(await actions.locator("> ha-button").count(), 0);
  const requests = await page.evaluate(() => window.calls.length);
  const history = await page.evaluate(() => window.history.length);
  await overview.click();
  await page.keyboard.press("ArrowRight");
  await visibleSelection(page, ingredients, width, true);
  await page.keyboard.press("ArrowRight");
  await primary.waitFor();
  await visibleSelection(page, brewing, width, true);
  assert.equal(await page.evaluate(() => window.calls.length), requests);
  assert.equal(await page.evaluate(() => window.history.length), history);
  await primary.getByRole("button").press("Enter");
  const cancel = card.locator("form").getByRole("button", {
    name: language === "ru" ? "Отмена" : "Cancel",
    exact: true,
  });
  await cancel.press("Enter");
  await primary.waitFor();
  assert.ok(await primary.evaluate((node) => node.matches(":focus")));
  assert.equal(await page.evaluate(() => window.calls.length), requests);
  await primary.getByRole("button").press("Enter");
  await cancel.waitFor();
  await overview.click();
  assert.ok(await cancel.isHidden());
  await card.evaluate((node) => {
    const parent = node.parentElement;
    node.remove();
    parent.append(node);
  });
  await cancel.waitFor();
  await visibleSelection(page, brewing, width);
  await cancel.press("Enter");
  assert.ok(await primary.evaluate((node) => node.matches(":focus")));
  await page.reload();
  await primary.waitFor();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await visibleSelection(page, brewing, width);
  const fermentation = tabs.nth(3);
  const carbonation = tabs.nth(4);
  await brewing.click();
  await page.keyboard.press("ArrowRight");
  await visibleSelection(page, fermentation, width, true);
  await card.locator("#batch-panel-fermentation p").waitFor();
  await page.keyboard.press("ArrowRight");
  await visibleSelection(page, carbonation, width, true);
  const stripScroll = (node) => node.parentElement.shadowRoot.querySelector(".nav").scrollLeft;
  assert.ok((await carbonation.evaluate(stripScroll)) > 0);
  await carbonation.evaluate((node) => {
    node.parentElement.shadowRoot.querySelector(".nav").scrollLeft = 0;
    const card = node.getRootNode().host;
    const parent = card.parentElement;
    card.remove();
    parent.append(card);
  });
  await visibleSelection(page, carbonation, width);
  assert.ok((await carbonation.evaluate(stripScroll)) > 0);
  await overview.click();
  await visibleSelection(page, overview, width);
  const strip = card.locator(".batch-tabs .nav");
  const beforeScroll = await carbonation.evaluate(stripScroll);
  const scrollHistory = await page.evaluate(() => [history.length, history.state]);
  await strip.hover();
  await page.mouse.wheel(1200, 0);
  await page.waitForFunction(
    ({ node, before }) => {
      const strip = node.parentElement.shadowRoot.querySelector(".nav");
      const band = strip.getBoundingClientRect();
      const bounds = node.getBoundingClientRect();
      return (
        strip.scrollLeft > before && bounds.left >= band.left - 1 && bounds.right <= band.right + 1
      );
    },
    { node: await carbonation.elementHandle(), before: beforeScroll },
  );
  assert.equal(await overview.getAttribute("aria-selected"), "true");
  assert.deepEqual(await page.evaluate(() => [history.length, history.state]), scrollHistory);
  const target = await carbonation.boundingBox();
  assert.ok(target);
  await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
  await visibleSelection(page, carbonation, width);
  await checkReportReturn(page, url, width, language);
};

module.exports.visibleSelection = visibleSelection;

module.exports.carbonation = async (page, url, language, historyEnabled) => {
  const query = new URLSearchParams({
    batch: "completed",
    lang: language,
    primingVisual: "",
    carbonationActions: "",
    carbonationNavigation: "",
    forcedStartReceipts: "",
    ...(!historyEnabled && { carbonationHistoryOff: "" }),
  });
  await page.goto(new URL("?" + query, url).href);
  const card = page.locator("brewery-card");
  const back = card.locator(".navigation ha-button").first();
  const panel = card.locator("#batch-panel-carbonation");
  const tab = card.locator("#batch-tab-carbonation");
  const overview = card.locator("#batch-tab-overview");
  const rows = panel.locator("ha-list-item-button");
  const form = panel.locator("form");
  const label = (name) => page.evaluate((name) => fixture.message(`carbonation.${name}`), name);
  const button = async (name, root = panel) =>
    root.getByRole("button", { name: await label(name), exact: true });
  await page.waitForFunction(() => typeof window.fixture?.message === "function");
  const sessionMenu = panel.getByRole("button", {
    name: await page.evaluate(() => fixture.message("brew.messages.more_actions")),
    exact: true,
  });
  async function chooseStep(key) {
    await panel
      .locator('ha-list-item-button [slot="headline"]')
      .getByText(await label(key), { exact: true })
      .click();
  }
  async function prepareForced() {
    await chooseStep("forced");
    await chooseStep("process_continuous");
  }
  async function sessionAction(key) {
    await sessionMenu.press("Enter");
    await panel
      .locator("ha-dropdown-item")
      .getByText(await label(key), { exact: true })
      .click();
  }
  const marker = () => page.evaluate(() => history.state?.["ha-brewery/navigation"]);
  const waitKey = (key) =>
    page.waitForFunction((key) => history.state?.["ha-brewery/navigation"]?.key === key, key);
  const position = (key) =>
    page.evaluate((key) => {
      const storageKey = Object.keys(sessionStorage).find(
        (key) => key.startsWith("ha-brewery/navigation:") && !key.endsWith(":drafts"),
      );
      const saved = JSON.parse(sessionStorage.getItem(storageKey));
      return saved.entries.find((entry) => entry.key === key).screen.carbonation;
    }, key);
  const currentEntry = () =>
    page.evaluate(() => {
      const key = Object.keys(sessionStorage).find(
        (key) => key.startsWith("ha-brewery/navigation:") && !key.endsWith(":drafts"),
      );
      const saved = JSON.parse(sessionStorage.getItem(key));
      return saved.entries[saved.cursor];
    });
  const historyLength = () => page.evaluate(() => history.length);

  const viewport = page.viewportSize();
  if (historyEnabled) await page.setViewportSize({ width: viewport.width, height: 360 });
  const initialLength = await historyLength();
  await card.locator(".batches ha-list-item-button").first().click();
  await tab.click();
  await rows.nth(1).waitFor();
  const list = await marker();
  const listScroll = await rows.nth(1).evaluate((row) => {
    row.scrollIntoView({ block: "center", behavior: "instant" });
    return window.scrollY;
  });
  if (historyEnabled) assert.ok(listScroll > 0);
  await rows.nth(1).click();
  await panel.locator("h4").first().waitFor();
  if (!historyEnabled) {
    await sessionAction("edit");
    await (await button("cancel", form)).click();
    await form.waitFor({ state: "hidden" });
    await sessionAction("edit");
    await form.waitFor();
    await overview.click();
    await form.waitFor({ state: "hidden" });
    await tab.click();
    await rows.nth(1).waitFor();
    await (await button("new")).click();
    await panel.getByText(await label("choose_forced_hint"), { exact: true }).waitFor();
    const createEntry = await currentEntry();
    await prepareForced();
    await form.waitFor();
    await (await button("start", form)).click();
    await form.waitFor({ state: "hidden" });
    const id = await page.evaluate(() => fixture.carbonationWrites[0].session_id);
    const resolved = await currentEntry();
    assert.equal(resolved.key, createEntry.key);
    assert.deepEqual(resolved.screen.carbonation, { sessionId: id });
    assert.equal(await page.evaluate(() => fixture.carbonationWrites.length), 1);
    await back.click();
    await rows.nth(1).waitFor();
    await back.click();
    await card.locator(".batches ha-list-item-button").first().waitFor();
    assert.equal(await marker(), undefined);
    assert.equal(await historyLength(), initialLength);
    return;
  }
  const session = await marker();
  assert.equal((await position(session.key)).sessionId, "second-a");
  await page.evaluate(() => history.back());
  await waitKey(list.key);
  await rows.nth(1).waitFor();
  await page.waitForFunction((node) => node.matches(":focus"), await rows.nth(1).elementHandle());
  await page.waitForFunction((scroll) => Math.abs(window.scrollY - scroll) <= 1, listScroll);
  await page.evaluate(() => history.forward());
  await waitKey(session.key);
  await panel.locator("h4").first().waitFor();
  await page.setViewportSize(viewport);
  const length = await historyLength();
  await overview.click();
  await waitKey(list.key);
  await page.waitForFunction(
    (node) => node.getAttribute("aria-selected") === "true",
    await overview.elementHandle(),
  );
  assert.equal(await historyLength(), length);
  await page.evaluate(() => history.back());
  await card.locator(".batches ha-list-item-button").first().waitFor();
  await page.evaluate(() => history.forward());
  await waitKey(list.key);
  assert.equal(await overview.getAttribute("aria-selected"), "true");
  await page.evaluate(() => history.forward());
  await waitKey(session.key);
  await panel.locator("h4").first().waitFor();
  assert.equal(await tab.getAttribute("aria-selected"), "true");

  await sessionAction("edit");
  await form.waitFor();
  const editor = await marker();
  const destination = form
    .locator("ha-input")
    .getByRole("textbox", { name: await label("destination"), exact: true });
  await destination.fill("Unsubmitted draft");
  await overview.click();
  await waitKey(list.key);
  await form.waitFor({ state: "hidden" });
  await tab.click();
  await rows.nth(1).waitFor();
  if (language === "en") {
    const beforeBack = await page.evaluate(() => fixture.carbonationReads.length);
    await page.evaluate(() => fixture.holdNextCarbonationRead());
    await page.evaluate(() => history.go(2));
    await waitKey(editor.key);
    await page.waitForFunction((count) => fixture.carbonationReads.length > count, beforeBack);
    await page.evaluate(() => history.go(-2));
    await waitKey(list.key);
    await rows.nth(1).waitFor();
    await page.evaluate(() => fixture.releaseCarbonationRead());
    const readCount = await page.evaluate(() => fixture.carbonationReads.length);
    await page.evaluate(() => fixture.holdNextCarbonationRead());
    await page.evaluate(() => history.go(2));
    await waitKey(editor.key);
    await page.waitForFunction((count) => fixture.carbonationReads.length > count, readCount);
    await page.evaluate(() => fixture.reconnect());
    await form.waitFor();
    assert.equal((await position(editor.key)).sessionId, "second-a");
    const fresh = await destination.inputValue();
    assert.doesNotMatch(fresh, /Unsubmitted draft|Obsolete connection reply/);
    await page.evaluate(() => fixture.releaseCarbonationRead());
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await destination.inputValue(), fresh);
    await page.evaluate(() => history.back());
    await waitKey(session.key);
    await page.evaluate(() => history.back());
    await waitKey(list.key);
    assert.equal(await historyLength(), length + 1);
    assert.equal(await page.evaluate(() => fixture.carbonationWrites.length), 0);
  }
  await page.evaluate(() => history.go(2));
  await waitKey(editor.key);
  await form.waitFor();
  assert.notEqual(await destination.inputValue(), "Unsubmitted draft");
  await (await button("cancel", form)).click();
  await waitKey(session.key);
  await back.click();
  await waitKey(list.key);

  await (await button("new")).click();
  await panel.getByText(await label("choose_forced_hint"), { exact: true }).waitFor();
  const firstStep = await marker();
  await chooseStep("forced");
  const modeStep = await marker();
  const command = language === "en" ? "start_continuous" : "start_periodic";
  await chooseStep(language === "en" ? "process_continuous" : "process_periodic");
  await form.waitFor();
  const create = await marker();
  await destination.fill("Held create ACK");
  await page.evaluate(() => {
    fixture.holdCarbonationSave();
    fixture.loseNextCarbonationStartAck();
    window.carbonationPopKeys = [];
    addEventListener("popstate", (event) => {
      carbonationPopKeys.push(event.state?.["ha-brewery/navigation"]?.key);
    });
  });
  await (await button("start", form)).click();
  await page.waitForFunction(() => fixture.carbonationWrites.length === 1);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 550)));
  assert.equal(await form.getAttribute("aria-busy"), "true");
  assert.ok(await (await button("start", form)).isDisabled());
  await page.evaluate(() => history.back());
  await page.waitForFunction(
    ({ mode, create }) =>
      window.carbonationPopKeys.slice(-2).join() === [mode, create].join() &&
      history.state?.["ha-brewery/navigation"]?.key === create,
    { mode: modeStep.key, create: create.key },
  );
  assert.deepEqual(await marker(), create);
  assert.ok(await form.isVisible());
  await overview.scrollIntoViewIfNeeded();
  const bounds = await overview.boundingBox();
  assert.ok(bounds);
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  assert.equal(await tab.getAttribute("aria-selected"), "true");
  assert.deepEqual(await marker(), create);

  const creationCommands = () =>
    page.evaluate(() =>
      JSON.parse(
        JSON.stringify(
          calls.filter(({ type }) => /^brewery\/carbonation\/(execute|save)$/.test(type)),
        ),
      ),
    );
  const [write] = await creationCommands();
  const id = write.session_id;
  const entry = write.payload.entry_id;
  assert.match(id, /^[0-9a-f]{8}$/);
  assert.match(entry, /^[0-9a-f-]{36}$/);
  assert.deepEqual(write, {
    type: "brewery/carbonation/execute",
    command,
    batch_id: "batch-1",
    session_id: id,
    expected_revision: 5,
    confirm_skips: false,
    payload: {
      session: {
        id,
        method: "forced",
        destination: "Held create ACK",
        volume_l: 30,
        started_at: write.payload.session.started_at,
        spunding_assignments: [],
        temperature_assignments: [],
        facts: [],
      },
      entry_id: entry,
    },
  });
  assert.ok(Number.isFinite(Date.parse(write.payload.session.started_at)));
  assert.deepEqual(await creationCommands(), [write]);
  await page.evaluate(() => fixture.releaseCarbonationSave());
  const readback = await button("retry", card);
  await readback.waitFor();
  for (const kind of ["stale", language === "en" ? "different" : "missing"]) {
    await page.evaluate((kind) => fixture.nextForcedStartReadback(kind), kind);
    const count = await page.evaluate(() => fixture.carbonationReads.length);
    await readback.click();
    await page.waitForFunction((count) => fixture.carbonationReads.length === count + 1, count);
    await readback.locator('xpath=self::*[not(@aria-busy="true")]').waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.forcedStartReadback()), {
      revision: kind === "stale" ? 4 : 6,
      id,
      entries: kind === "missing" ? [] : [kind === "stale" ? entry : "different-entry"],
    });
    const diagnostic = await label(kind === "stale" ? "failed" : "reopen_conflict");
    assert.equal(
      await card.getByRole("alert").filter({ hasText: diagnostic }).innerText(),
      diagnostic,
    );
    assert.equal(await marker().then(({ key }) => key), create.key);
    assert.ok(await (await button("start", form)).isDisabled());
    assert.deepEqual(await creationCommands(), [write]);
  }
  await page.evaluate(() => fixture.nextForcedStartReadback("valid"));
  await readback.click();
  await panel.getByRole("heading", { name: /Held create ACK/ }).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.forcedStartReadback()), {
    revision: 6,
    id,
    entries: [entry],
  });
  await waitKey(firstStep.key);
  assert.deepEqual(await position(firstStep.key), { sessionId: id });
  await page.evaluate(() => history.back());
  await waitKey(list.key);
  await rows.filter({ hasText: "Held create ACK" }).waitFor();
  await page.evaluate(() => fixture.refuseNextCarbonationRead());
  await page.evaluate(() => history.forward());
  await waitKey(firstStep.key);
  const retry = await button("retry", card);
  await retry.waitFor();
  const reads = await page.evaluate(() => fixture.carbonationReads.length);
  await retry.click();
  await panel.getByRole("heading", { name: /Held create ACK/ }).waitFor();
  assert.equal(await page.evaluate(() => fixture.carbonationReads.length), reads + 1);
  assert.deepEqual(await creationCommands(), [write]);
  assert.deepEqual(await position(firstStep.key), { sessionId: id });

  // Change only the directed snapshot after both start/recovery paths have been verified.
  await page.evaluate((id) => {
    fixture.setForcedWorkGeometry(id);
    fixture.reconnect();
  }, id);
  const scope = panel.locator("fieldset.carbonation");
  const transitions = scope.locator(".transitions ha-button");
  await transitions.nth(2).waitFor();
  assert.deepEqual(
    await transitions.allTextContents().then((items) => items.map((item) => item.trim())),
    await Promise.all(
      ["process_finish", "process_continue_rest", "process_repeat_charge"].map(label),
    ),
  );
  assert.deepEqual(
    await transitions.evaluateAll((items) => items.map((node) => node.getAttribute("appearance"))),
    ["filled", "outlined", "outlined"],
  );
  await checkWorkLayout(scope, viewport.width - 24, [
    ".working-metrics dt",
    ".working-metrics dd",
    ".transitions ha-button",
  ]);
  assert.deepEqual(await creationCommands(), [write]);
  await page.evaluate(() => fixture.setForcedWorkGeometry(undefined));

  if (language === "en") {
    await back.click();
    await waitKey(list.key);
    await rows.nth(1).click();
    await panel.locator("h4").first().waitFor();
    const stable = await marker();
    await sessionAction("open_journal");
    await panel.getByRole("heading", { name: await label("history"), exact: true }).waitFor();
    let journalPosition = await marker();
    const factRow = panel.locator('[id="carbonation-fact-legacy-pressure"]');
    const factMenu = factRow.locator('ha-icon-button[slot="trigger"]');
    const editReading = async () => {
      await factMenu.click();
      await factRow
        .locator("ha-dropdown-item")
        .getByText(await label("edit_reading"), { exact: true })
        .click();
      await form.waitFor();
    };
    const focusedFact = async () => {
      await waitKey(journalPosition.key);
      await page.waitForFunction(
        (node) => node.matches(":focus-within"),
        await factMenu.elementHandle(),
      );
    };
    await editReading();
    await (await button("cancel", form)).click();
    await focusedFact();
    await back.click();
    await waitKey(stable.key);
    await factMenu.waitFor({ state: "hidden" });
    for (const [kind, labelKey] of [
      ["edit", "edit"],
      ["forced_mass", "forced_balance"],
      ["forced_actual", "forced_edit_actual"],
    ]) {
      if (kind === "edit") await sessionAction(labelKey);
      else await (await button(labelKey)).click();
      const cancel = await button("cancel");
      await cancel.waitFor();
      const ordinary = await marker();
      assert.deepEqual(await position(ordinary.key), {
        sessionId: "second-a",
        editor: { kind },
      });
      if (kind === "forced_mass") await page.goBack();
      else await cancel.click();
      await waitKey(stable.key);
      await page.waitForFunction(
        (node) => node.matches(":focus"),
        await panel.locator("h4").elementHandle(),
      );
      assert.equal(await factMenu.isVisible(), false);
    }
    await sessionAction("open_journal");
    journalPosition = await marker();
    await editReading();
    const factEditor = await marker();
    assert.deepEqual(await position(factEditor.key), {
      sessionId: "second-a",
      editor: { kind: "fact", factId: "legacy-pressure", factKind: "pressure_reading" },
    });
    await page.goBack();
    await focusedFact();
    const readsBeforeFact = await page.evaluate(() => fixture.carbonationReads.length);
    await page.evaluate(() => fixture.holdNextCarbonationRead());
    await page.goForward();
    await waitKey(factEditor.key);
    await page.waitForFunction((count) => fixture.carbonationReads.length > count, readsBeforeFact);
    await page.evaluate(() => fixture.reconnect());
    await form.waitFor();
    await page.evaluate(() => fixture.releaseCarbonationRead());
    await page.goBack();
    await focusedFact();
    assert.deepEqual(await creationCommands(), [write]);
    await back.click();
    await waitKey(stable.key);
    await sessionAction("delete");
    await page.waitForFunction(() => history.state?.dialog === "brewery-delete-dialog");
    await page.evaluate(() => history.back());
    await waitKey(stable.key);
    await page.locator("brewery-delete-dialog").waitFor({ state: "detached" });
    await page.waitForFunction((node) => node.matches(":focus"), await sessionMenu.elementHandle());

    await sessionAction("edit");
    await form.waitFor();
    await destination.fill("Saved while detached");
    const detachedEditor = await marker();
    await page.evaluate(() => fixture.holdCarbonationSave());
    await (await button("save", form)).click();
    await page.waitForFunction(() => fixture.carbonationWrites.length === 2);
    await card.evaluate((node) => {
      const parent = node.parentElement;
      node.remove();
      window.reattachCarbonation = () => parent.append(node);
      fixture.releaseCarbonationSave();
    });
    await page.waitForFunction(() => fixture.carbonationAckCount === 1);
    assert.deepEqual(await marker(), detachedEditor);
    await page.evaluate(() => window.reattachCarbonation());
    await waitKey(stable.key);
    await panel.getByRole("heading", { name: /Saved while detached/ }).waitFor();

    await sessionAction("edit");
    await form.waitFor();
    await destination.fill("Cold editor draft");
    const storedMarker = () =>
      page.evaluate(() => {
        const storageKey = Object.keys(sessionStorage).find(
          (key) => key.startsWith("ha-brewery/navigation:") && !key.endsWith(":drafts"),
        );
        return JSON.parse(sessionStorage.getItem(storageKey)).writes.some(
          (write) => write.kind === "batch-carbonation" && write.id === "batch-1",
        );
      });
    async function reloadInterrupted(failRead = false) {
      await page.evaluate((failRead) => {
        const storageKey = Object.keys(sessionStorage).find(
          (key) => key.startsWith("ha-brewery/navigation:") && !key.endsWith(":drafts"),
        );
        const saved = JSON.parse(sessionStorage.getItem(storageKey));
        saved.writes.push({ kind: "batch-carbonation", id: "batch-1" });
        sessionStorage.setItem(storageKey, JSON.stringify(saved));
        if (failRead) sessionStorage.setItem("fail-carbonation-on-reload", "1");
      }, failRead);
      await reloadWithoutCache();
    }
    async function reloadWithoutCache() {
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Network.enable");
        await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
        await page.reload();
      } finally {
        await cdp.detach();
      }
    }
    await reloadInterrupted(true);
    await waitKey(stable.key);
    const verified = card.getByRole("button", { name: "I checked the result", exact: true });
    const retry = await button("retry", card);
    await retry.waitFor();
    assert.ok(await storedMarker());
    assert.equal(await verified.count(), 0);
    await retry.click();
    await panel.locator("h4").first().waitFor();
    await verified.waitFor();
    assert.equal((await position(stable.key)).sessionId, "second-a");
    assert.ok(await storedMarker());
    assert.ok(await panel.locator("fieldset").evaluate((node) => node.disabled));
    await page.evaluate(() => fixture.reconnect());
    await verified.waitFor({ state: "hidden" });
    assert.ok(await storedMarker());
    await retry.click();
    await verified.click();
    await verified.waitFor({ state: "hidden" });
    assert.equal(await storedMarker(), false);
    assert.equal(await page.evaluate(() => fixture.carbonationWrites.length), 0);

    async function openFreshList() {
      await page.evaluate(() => sessionStorage.clear());
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Network.enable");
        await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
        await page.goto(new URL("?" + query, url).href);
      } finally {
        await cdp.detach();
      }
      await card.locator(".batches ha-list-item-button").first().click();
      await tab.click();
      await rows.first().waitFor();
    }
    await openFreshList();
    await rows.first().click();
    await panel.locator("h4").first().waitFor();
    const nativeSession = await marker();
    const openPressure = async () => {
      await (await button("pressure_reading")).click();
      const native = form.getByRole("checkbox", { name: await label("live_pressure") });
      assert.ok(await native.isChecked());
      await form.getByRole("textbox", { name: /^Gauge pressure$/ }).fill("0.5");
    };
    await openPressure();
    await page.evaluate(() => fixture.refuseNextPressureReadback());
    await (await button("save", form)).click();
    await waitKey(nativeSession.key);
    const unavailable = card.locator("ha-alert").filter({
      hasText: await label("saved_readback_unavailable"),
    });
    await unavailable.waitFor();
    const beforeRetry = await page.evaluate(() => fixture.carbonationReads.length);
    await retry.click();
    await unavailable.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => fixture.carbonationReads.length), beforeRetry + 1);
    assert.equal(await page.evaluate(() => fixture.pressureWrites.length), 1);
    assert.equal((await position(nativeSession.key)).sessionId, "session-a");

    await openPressure();
    const uncertainEditor = await marker();
    await page.evaluate(() => fixture.loseNextPressureAck());
    await (await button("save", form)).click();
    await retry.waitFor();
    assert.ok(await storedMarker());
    await page.evaluate(() => {
      window.carbonationPopKeys = [];
      window.addEventListener("popstate", (event) => {
        window.carbonationPopKeys.push(event.state?.["ha-brewery/navigation"]?.key);
      });
      history.back();
    });
    await page.waitForFunction(
      ({ session, editor }) =>
        window.carbonationPopKeys.slice(-2).join() === [session, editor].join(),
      { session: nativeSession.key, editor: uncertainEditor.key },
    );
    await waitKey(uncertainEditor.key);
    assert.ok(await form.isVisible());
    assert.ok(await overview.evaluate((node) => node.disabled));
    await retry.click();
    await waitKey(nativeSession.key);
    await form.waitFor({ state: "hidden" });
    assert.equal(await storedMarker(), false);
    assert.equal(await page.evaluate(() => fixture.pressureWrites.length), 2);
    assert.equal(await page.evaluate(() => fixture.carbonationWrites.length), 0);

    for (const step of ["method", "mode"]) {
      await openFreshList();
      const parent = await marker();
      await (await button("new")).click();
      if (step === "mode") await chooseStep("forced");
      await panel.locator(`[data-choice="${step === "mode" ? "continuous" : "forced"}"]`).waitFor();
      assert.deepEqual(await creationCommands(), []);
      await reloadWithoutCache();
      await waitKey(parent.key);
      await rows.first().waitFor();
      assert.equal((await currentEntry()).screen.carbonation, undefined);
      assert.equal(await panel.locator("[data-choice]").count(), 0);
      assert.deepEqual(await creationCommands(), []);
    }

    for (const kind of ["new", "historical"]) {
      await openFreshList();
      if (kind === "new") {
        await (await button("new")).click();
        await prepareForced();
      } else {
        const more = await page.evaluate(() => fixture.message("brew.messages.more_actions"));
        await panel.getByRole("button", { name: more, exact: true }).click();
        await panel.getByText(await label("historical"), { exact: true }).click();
      }
      await form.waitFor();
      await reloadInterrupted();
      await rows.first().waitFor();
      assert.equal((await currentEntry()).screen.carbonation, undefined);
      assert.equal(await form.count(), 0);
      assert.ok(await storedMarker());
      assert.equal(await verified.count(), 0);
      await retry.click();
      await verified.click();
      assert.equal(await storedMarker(), false);
      assert.equal(await page.evaluate(() => fixture.carbonationWrites.length), 0);
    }
  }
};
