const assert = require("node:assert/strict");

const { waitingMessages } = require("../../../libs/ha-css/waiting-text.cjs");

async function observe(panel, allowRetry = false) {
  const config = { allowRetry, phrases: [...waitingMessages] };
  await panel.evaluate((node, { allowRetry, phrases }) => {
    window.waitingObserver?.disconnect();
    const waiting = (text) => {
      const normalized = text.replaceAll("...", "…");
      return phrases.some((phrase) => normalized.includes(phrase));
    };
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
          waiting(candidate.data)
        )
          flashes.push(candidate.data);
        return;
      }
      if (!(candidate instanceof Element)) return;
      const surface = candidate.isConnected ? candidate : anchor;
      if (!visible(surface) || candidate.matches("[hidden], .sr, .visually-hidden")) return;
      const permittedIndicator = permitted || excluded(candidate) || excluded(anchor);
      if (candidate.matches(indicator) && !permittedIndicator) flashes.push("indicator");
      for (const child of candidate.childNodes) inspect(child, surface, permittedIndicator);
      if (candidate.shadowRoot)
        for (const child of candidate.shadowRoot.childNodes)
          inspect(child, surface, permittedIndicator);
    }
    const elementFor = (target) =>
      target instanceof ShadowRoot
        ? target.host
        : target instanceof Element
          ? target
          : target.parentElement;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const anchor = elementFor(record.target);
        if (visible(anchor) && record.oldValue && waiting(record.oldValue))
          flashes.push(record.oldValue);
        if (record.type === "characterData" || record.type === "attributes")
          inspect(record.target, anchor);
        for (const child of [...record.addedNodes, ...record.removedNodes]) inspect(child, anchor);
      }
    });
    const options = {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "style", "class", "loading"],
      characterData: true,
      characterDataOldValue: true,
    };
    observer.observe(node, options);
    const controls =
      "ha-button, ha-icon-button, ha-selector, ha-selector-boolean, ha-selector-select, ha-switch, ha-select, ha-input, wa-button, wa-switch, wa-spinner";
    function observeControls(scope) {
      for (const host of scope.querySelectorAll(controls)) {
        if (!host.shadowRoot) continue;
        observer.observe(host.shadowRoot, options);
        observeControls(host.shadowRoot);
      }
    }
    observeControls(node);
    window.waitingObserver = observer;
    window.waitingFlashes = flashes;
  }, config);
}

async function checkShadowProbe(control) {
  const logged = await control.evaluate(async (host) => {
    const shadow = host.shadowRoot;
    const insert = (message) => {
      const marker = document.createElement("span");
      marker.textContent = message;
      shadow.append(marker);
      return marker;
    };
    const hidden = insert("Подбор навесок…");
    hidden.hidden = true;
    const legal = insert("Использовать предохладитель");
    const visible = insert("Читаем актуальный отчёт…");
    visible.style.cssText = "position:fixed;top:8px;left:8px;display:block";
    const spinner = document.createElement("ha-spinner");
    spinner.style.cssText = "position:fixed;top:36px;left:8px;display:block;width:24px;height:24px";
    shadow.append(spinner);
    if (!visible.checkVisibility() || visible.getBoundingClientRect().width <= 1)
      throw Error("The shadow probe must be rendered");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    visible.remove();
    spinner.remove();
    hidden.remove();
    legal.remove();
    await Promise.resolve();
    return window.waitingFlashes.splice(0);
  });
  assert.deepEqual(new Set(logged), new Set(["Читаем актуальный отчёт…", "indicator"]));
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
  await observe(panel);
  await checkShadowProbe(prechiller);
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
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
  assert.deepEqual(await page.evaluate(() => window.waitingFlashes), []);
  await observe(section, true);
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
  await section.waitFor();
  await observe(section, true);
  await page.evaluate(() => window.fixture.finishPassportList(true));
  await retry.waitFor();
  assert.deepEqual(await page.evaluate(() => window.waitingFlashes), []);
  await observe(section, true);
  const capture = async () => ({
    boxes: [await rectangle(error), await rectangle(retry)],
    busy: await section.getAttribute("aria-busy"),
    loading: await retry.evaluate((node) => node.loading),
    disabled: await retry.evaluate((node) => node.disabled),
    empty: await section.getByText("No saved packages", { exact: true }).count(),
  });
  const initial = await capture();
  assert.deepEqual(initial, {
    boxes,
    busy: "false",
    loading: false,
    disabled: false,
    empty: 0,
  });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
  await page.evaluate(() => window.fixture.holdPassportList());
  await retry.evaluate((node) => node.click());
  const early = await capture();
  await page.clock.runFor(501);
  const held = await capture();
  assert.deepEqual(early, { ...initial, busy: "true", disabled: true });
  assert.deepEqual(held, { ...early, loading: true });
  await page.evaluate(() => window.fixture.finishPassportList("empty"));
  await page.clock.resume();
  await section.getByText("No saved packages", { exact: true }).waitFor();
  assert.equal(await error.count(), 0);
  assert.equal(await retry.count(), 0);
  assert.equal(await section.locator(".passport-choice").count(), 0);
  assert.equal(await section.getAttribute("aria-busy"), "false");
  assert.deepEqual(await page.evaluate(() => window.waitingFlashes), []);
  assert.equal(await reads(), before + 4);
}

module.exports = { cooling, passports };
