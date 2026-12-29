const assert = require("node:assert/strict");

async function observe(panel, allowRetry = false) {
  await panel.evaluate((node, allowRetry) => {
    const waiting =
      /\b(?:loading|saving|calculating)(?:\s|…|\.{3})|(?:Загрузка|Сохранение|Расчёт)(?:\s|…|\.{3})/iu;
    const flashes = [];
    const indicator = "ha-spinner, wa-spinner, [role=progressbar]";
    function excluded(element) {
      if (!allowRetry) return false;
      while (element) {
        const button = element.closest("ha-button");
        if (button) return button.textContent.trim() === "Read current passports";
        element = element.getRootNode().host;
      }
      return false;
    }
    function visible(element) {
      if (
        !element?.isConnected ||
        !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      )
        return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1 && getComputedStyle(element).clipPath === "none";
    }
    function inspect(candidate, anchor, permitted = false) {
      if (candidate.nodeType === Node.TEXT_NODE) {
        if (
          visible(candidate.parentElement?.isConnected ? candidate.parentElement : anchor) &&
          waiting.test(candidate.data)
        )
          flashes.push(candidate.data);
        return;
      }
      if (!(candidate instanceof Element)) return;
      const surface = candidate.isConnected ? candidate : anchor;
      if (!visible(surface) || candidate.matches("[hidden], .sr, .visually-hidden")) return;
      const permittedIndicator = permitted || excluded(candidate) || excluded(anchor);
      if (candidate.matches(indicator) && !permittedIndicator) flashes.push(candidate.localName);
      for (const child of candidate.childNodes) inspect(child, surface, permittedIndicator);
      if (candidate.shadowRoot)
        for (const child of candidate.shadowRoot.childNodes)
          inspect(child, surface, permittedIndicator);
    }
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const anchor =
          record.target instanceof Element ? record.target : record.target.parentElement;
        if (visible(anchor) && record.oldValue && waiting.test(record.oldValue))
          flashes.push(record.oldValue);
        if (record.type === "characterData" || record.type === "attributes")
          inspect(record.target, anchor);
        for (const child of [...record.addedNodes, ...record.removedNodes]) inspect(child, anchor);
      }
    });
    observer.observe(node, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "style", "class", "loading"],
      characterData: true,
      characterDataOldValue: true,
    });
    window.waitingFlashes = flashes;
  }, allowRetry);
}

async function open(page, url, params) {
  page.setDefaultTimeout(15000);
  await page.goto(
    new URL("?" + new URLSearchParams({ batch: "planned", waitingFeedback: "", ...params }), url)
      .href,
  );
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();

  await card.locator("#batch-tab-technology").click();
  return card;
}

async function cooling(page, url) {
  const card = await open(page, url, { waterPlanning: "target", technologyInline: "", lang: "ru" });
  const panel = card.locator("#batch-panel-technology");
  const prechiller = panel.locator('[data-form-field="use_prechiller"] ha-switch');
  const hops = panel.getByRole("heading", { name: "Охмеление", exact: true });
  await prechiller.waitFor();
  await hops.waitFor();

  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await prechiller.scrollIntoViewIfNeeded();
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

  await observe(panel);
  const hopTop = () => hops.evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
  const bounds = await hopTop();
  assert.ok(Number.isFinite(bounds));
  await page.evaluate(() => window.fixture.holdCooling());
  await prechiller.evaluate((element) =>
    element.shadowRoot.querySelector("button, input, .switch").click(),
  );
  await page.clock.runFor(350);
  const writes = () =>
    page.evaluate(() =>
      window.calls.filter(({ type }) => type === "brewery/batches/patch_cooling"),
    );
  assert.equal((await writes()).length, 1);
  assert.deepEqual(await hopTop(), bounds);
  await page.clock.runFor(650);
  assert.deepEqual(await hopTop(), bounds);
  assert.deepEqual(await page.evaluate(() => window.waitingFlashes), []);
  await prechiller.evaluate((element) =>
    element.shadowRoot.querySelector("button, input, .switch").click(),
  );
  await page.evaluate(() => window.fixture.finishCooling());
  await page.clock.runFor(1000);
  assert.deepEqual(
    (await writes()).map(({ expected_revision, changes }) => [expected_revision, changes]),
    [
      [5, { use_prechiller: false }],
      [6, { use_prechiller: true }],
    ],
  );
  assert.deepEqual(await hopTop(), bounds);
  assert.deepEqual(await page.evaluate(() => window.waitingFlashes), []);
  await page.clock.resume();
  await card.locator(".navigation ha-button").first().click();
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  await prechiller.waitFor();
  assert.equal(await prechiller.evaluate((node) => node.checked), true);
}

async function passports(page, url) {
  const card = await open(page, url, { hopPassport: "", lang: "en" });
  await card.getByRole("button", { name: "Edit hop plan" }).click();
  await page.evaluate(() => window.fixture.holdPassportList());
  await card.getByRole("button", { name: "Choose package" }).click();
  const section = card.locator("section.passports");
  await section.waitFor();
  await observe(section, true);
  const retry = section.locator("ha-button").filter({ hasText: "Read current passports" });
  const error = section.getByRole("alert");
  await page.evaluate(() => window.fixture.finishPassportList(true));
  await retry.waitFor();
  const rectangle = (item) =>
    item.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      const parent = node.closest("section.passports").getBoundingClientRect();
      return [x - parent.x, y - parent.y, width, height];
    });
  const boxes = [await rectangle(error), await rectangle(retry)];
  const reads = () =>
    page.evaluate(
      () => window.calls.filter(({ type }) => type === "brewery/hop_packages/list").length,
    );
  const before = await reads();
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

  for (const [wait, refusal] of [
    [499, true],
    [501, false],
  ]) {
    const previousError = await error.elementHandle();
    await page.evaluate(() => window.fixture.holdPassportList());
    await retry.evaluate((node) => node.click());
    await page.clock.runFor(wait);
    assert.equal(await retry.evaluate((node) => node.loading), wait >= 500);
    assert.equal(await retry.evaluate((node) => node.disabled), true);
    assert.deepEqual([await rectangle(error), await rectangle(retry)], boxes);
    assert.equal(await previousError.evaluate((node) => node.isConnected), true);
    assert.equal(
      await section
        .locator("ha-button")
        .filter({ hasText: "New passport" })
        .evaluate((node) => node.disabled),
      true,
    );
    await retry.evaluate((node) => node.click());
    await page.evaluate((refuse) => window.fixture.finishPassportList(refuse), refusal);
    await page.clock.runFor(5);
    assert.equal(await reads(), before + (refusal ? 1 : 2));
    assert.equal(await previousError.evaluate((node) => node.isConnected), false);
    await previousError.dispose();
    if (refusal) {
      assert.equal(await retry.evaluate((node) => node.loading || node.disabled), false);
      assert.deepEqual([await rectangle(error), await rectangle(retry)], boxes);
    }
  }
  await page.clock.resume();
  await section.locator(".passport-choice").first().waitFor();
  assert.equal(await section.getByText("No saved packages").count(), 0);
  assert.equal(await error.count(), 0);
  assert.equal(await retry.count(), 0);
  assert.equal(await section.getAttribute("aria-busy"), "false");
  assert.ok(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches));
  assert.deepEqual(await page.evaluate(() => window.waitingFlashes), []);
  await section.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.evaluate(() => window.fixture.holdPassportList());
  await card.getByRole("button", { name: "Choose package" }).click();
  await page.evaluate(() => window.fixture.finishPassportList(true));
  await retry.waitFor();
  await page.evaluate(() => window.fixture.holdPassportList());
  await retry.click();
  const empty = section.getByText("No saved packages", { exact: true });
  assert.equal(await empty.count(), 0);
  assert.equal(await error.isVisible(), true);
  await page.evaluate(() => window.fixture.finishPassportList("empty"));
  await empty.waitFor();
  assert.equal(await error.count(), 0);
  assert.equal(await section.locator(".passport-choice").count(), 0);
  assert.equal(await reads(), before + 4);
}

module.exports = { cooling, passports };
