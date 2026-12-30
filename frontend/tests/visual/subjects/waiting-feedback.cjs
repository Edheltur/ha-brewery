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

async function cooling(page, url, width, lang) {
  const card = await open(page, url, { waterPlanning: "target", technologyInline: "", lang });
  const panel = card.locator("#batch-panel-technology");
  const translate = (key) => page.evaluate((name) => fixture.message(name), key);
  const title = await translate("hop_plan.title");
  const hops = panel.getByRole("heading", { name: title, exact: true });
  const select = panel.locator('[data-form-field="chiller_type"] ha-select');
  const prechiller = panel.locator('[data-form-field="use_prechiller"] ha-switch');
  const trigger = select.locator("ha-picker-field");
  const option = async (type) =>
    select.locator("ha-dropdown-item").filter({
      hasText: await translate(`batch.chiller_types.${type}.title`),
    });
  const switchState = () => prechiller.evaluate((node) => node.checked);
  async function reopen() {
    await card.locator(".navigation ha-button").first().click();
    await card.locator(".batches ha-list-item-button").click();
    await card.locator("#batch-tab-technology").click();
  }
  async function hiddenSwitch() {
    await prechiller.waitFor({ state: "attached" });
    assert.deepEqual(
      await prechiller.evaluate((node) => {
        const row = node.getRootNode().host.getRootNode().host.closest("[data-form-field]");
        return [
          node instanceof customElements.get("ha-switch"),
          Boolean(node.shadowRoot?.querySelector("button, input, .switch")),
          row.getClientRects().length,
          node.getClientRects().length,
        ];
      }),
      [true, true, 0, 0],
    );
  }
  const ice = panel.locator("ul.tasks li").filter({
    hasText: await translate("tasks.preparation_labels.freeze_prechiller_ice"),
  });
  const outdated = panel.getByText(await translate("hop_plan.summary_outdated"), { exact: true });
  const isFocused = (locator) => locator.evaluate((node) => node.matches(":focus-within"));
  const writes = () =>
    page.evaluate(() =>
      calls
        .filter(({ type }) => type === "brewery/batches/patch_cooling")
        .map(({ expected_revision, changes }) => [expected_revision, changes]),
    );
  const busy = () => card.locator("ha-card.card").getAttribute("aria-busy");

  assert.deepEqual(
    await card.evaluate(async (node) => {
      node.style.fontSize = "28px";
      node.style.setProperty("--ha-font-size-m", "28px");
      node.style.setProperty("--wa-font-size-m", "28px");
      await document.fonts.ready;
      return [node.getBoundingClientRect().width, getComputedStyle(node).fontSize];
    }),
    [width, "28px"],
  );
  await hops.waitFor();
  await hiddenSwitch();
  const originalSwitch = await prechiller.elementHandle();
  const immersion = await option("immersion");
  await trigger.locator('button, input, [tabindex="0"]').first().focus();
  assert.equal(await isFocused(trigger), true);
  // The HA picker can have several internal focus stops.
  for (let step = 0; step < 4 && (await isFocused(trigger)); step++) {
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(prechiller), false);
  }
  assert.equal(await isFocused(trigger), false);
  await page.keyboard.press("Shift+Tab");
  assert.equal(await isFocused(trigger), true);
  await trigger.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await observe(panel);
  await checkShadowProbe(select);
  const observeLayout = () =>
    panel.evaluate((node, title) => {
      const row = (name) => node.querySelector('[data-form-field="' + name + '"]');
      const heading = [...node.querySelectorAll("h3")].find(
        (item) => item.textContent.trim() === title,
      );
      const rect = (element) => {
        if (!element?.checkVisibility()) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      const switchNode = () =>
        row("use_prechiller")
          ?.querySelector("ha-selector")
          ?.shadowRoot?.querySelector("ha-selector-boolean")
          ?.shadowRoot?.querySelector("ha-switch");
      const measure = () => ({
        scroll: window.scrollY,
        chiller: rect(row("chiller_type")),
        prechiller: rect(row("use_prechiller")),
        switch: rect(switchNode()),
        hops: rect(heading),
      });
      const choice = () => {
        const node = switchNode();
        return [node?.checked, node?.matches(":focus-within")];
      };
      let frames;
      let choices;
      function frame() {
        frames?.push(measure());
        choices?.push(choice());
        if (node.isConnected) requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
      window.coolingLayout = {
        start() {
          frames = [measure()];
        },
        startChoices() {
          choices = [choice()];
        },
        stopChoices() {
          const result = choices;
          choices = undefined;
          return result;
        },
        stop() {
          const result = frames;
          frames = undefined;
          return result;
        },
      };
    }, title);
  await observeLayout();
  const start = () => page.evaluate(() => window.coolingLayout.start());
  const stop = () => page.evaluate(() => window.coolingLayout.stop());
  function stable(frames, expected, phase) {
    assert.ok(frames.length > 2, phase);
    for (const frame of frames) assert.deepEqual(frame, expected, phase);
  }

  await start();
  await trigger.tap();
  await immersion.waitFor();
  const menuFrames = await stop();
  stable(menuFrames, menuFrames[0], "Opening the HA menu");
  await page.evaluate(() => fixture.holdCooling());
  await start();
  await immersion.tap();
  await page.waitForTimeout(550);
  assert.deepEqual(await writes(), [[5, { chiller_type: "immersion" }]]);
  assert.equal(await busy(), "true");
  assert.equal(await outdated.count(), 0);
  const chillerFrames = await stop();
  const initial = chillerFrames[0];
  const revealed = chillerFrames.at(-1);
  assert.ok(revealed.switch?.height > 0);
  assert.equal(revealed.hops.y - initial.hops.y, revealed.prechiller.height + 16);
  function oneTransition(frames, from, to, phase) {
    const changedAt = frames.findIndex(
      (frame) => Boolean(frame.prechiller) !== Boolean(from.prechiller),
    );
    assert.ok(changedAt > 0 && changedAt < frames.length - 1, phase);
    for (const [index, frame] of frames.entries())
      assert.deepEqual(frame, index < changedAt ? from : to, phase);
  }
  oneTransition(chillerFrames, initial, revealed, "One complete pre-chiller row");
  assert.equal(await prechiller.evaluate((node, before) => node === before, originalSwitch), true);
  assert.equal(revealed.scroll, initial.scroll, "Closing the HA menu");
  assert.deepEqual(revealed.chiller, initial.chiller);
  assert.equal(await isFocused(trigger), true);
  await start();
  await page.evaluate(() => fixture.finishCooling());
  await outdated.waitFor();
  await page.waitForTimeout(80);
  stable(await stop(), revealed, "Chiller readback");
  assert.equal(await busy(), "false");
  assert.equal(await isFocused(trigger), true);

  await prechiller.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await start();
  await page.evaluate(() => fixture.holdCooling());
  await prechiller.tap();
  await page.waitForTimeout(550);
  assert.deepEqual((await writes()).at(-1), [6, { use_prechiller: true }]);
  assert.equal(await busy(), "true");
  assert.equal(await ice.count(), 0);
  const held = await stop();
  stable(held, held[0], "Pre-chiller held beyond 500 ms");
  assert.equal(await isFocused(prechiller), true);
  await start();
  await page.evaluate(() => fixture.finishCooling());
  await ice.waitFor({ state: "attached" });
  await page.waitForTimeout(80);
  stable(await stop(), held[0], "Pre-chiller readback adds ice");
  assert.equal(await isFocused(prechiller), true);
  assert.equal(await busy(), "false");

  await start();
  await prechiller.tap();
  await ice.waitFor({ state: "detached" });
  await page.waitForTimeout(550);
  stable(await stop(), held[0], "Fast pre-chiller readback removes ice");
  assert.deepEqual(await writes(), [
    [5, { chiller_type: "immersion" }],
    [6, { use_prechiller: true }],
    [7, { use_prechiller: false }],
  ]);
  assert.equal(await isFocused(prechiller), true);
  assert.deepEqual(await page.evaluate(() => window.waitingFlashes), []);

  // Reopen against a fixture plan confirmed for immersion with the pre-chiller off.
  await outdated.waitFor();
  await page.evaluate(() => fixture.confirmHopCoolingBasis());
  await reopen();
  await prechiller.waitFor();
  assert.equal(await select.evaluate((node) => node.value), "immersion");
  assert.equal(await switchState(), false);
  assert.equal(await outdated.count(), 0);

  // One representative case for overlapping writes and the reverse visibility transition.
  if (width !== 320) return;
  await observe(panel);
  await observeLayout();
  await prechiller.evaluate((node) => node.scrollIntoView({ block: "center" }));
  const requestStart = await page.evaluate(() => calls.length);
  const queuedRequests = () =>
    page.evaluate(
      (offset) =>
        calls
          .slice(offset)
          .filter(({ type }) => /\/batches\/(get|patch_cooling)$/.test(type))
          .map(({ type, expected_revision, changes }) =>
            type.endsWith("/get") ? "read" : [expected_revision, changes],
          ),
      requestStart,
    );
  const firstWrite = [8, { use_prechiller: true }];
  const lastWrite = [9, { use_prechiller: false }];
  await page.evaluate(() => fixture.holdCooling());
  await start();
  await prechiller.tap();
  assert.equal(await switchState(), true);
  await prechiller.tap();
  assert.equal(await switchState(), false);
  await page.waitForTimeout(550);
  assert.deepEqual(await queuedRequests(), [firstWrite]);
  assert.equal(await busy(), "true");
  assert.equal(await outdated.count(), 0);
  assert.equal(await ice.count(), 0);
  assert.equal(await isFocused(prechiller), true);

  await page.evaluate(() => window.coolingLayout.startChoices());
  await page.evaluate(() => fixture.finishCooling(true));
  await outdated.waitFor();
  await ice.waitFor({ state: "attached" });
  await page.waitForTimeout(80);
  assert.deepEqual(await queuedRequests(), [firstWrite, "read", lastWrite]);
  assert.equal(await busy(), "true");
  assert.equal(await switchState(), false);
  assert.equal(await isFocused(prechiller), true);
  await page.evaluate(() => fixture.finishCooling());
  await ice.waitFor({ state: "detached" });
  await outdated.waitFor({ state: "detached" });
  await page.waitForTimeout(80);
  assert.deepEqual(await queuedRequests(), [firstWrite, "read", lastWrite, "read"]);
  assert.equal(await busy(), "false");
  assert.equal(await switchState(), false);
  assert.equal(await isFocused(prechiller), true);
  const choiceFrames = await page.evaluate(() => window.coolingLayout.stopChoices());
  stable(choiceFrames, [false, true], "First readback keeps last choice and focus");
  const queuedFrames = await stop();
  stable(queuedFrames, queuedFrames[0], "Queued pre-chiller saves");

  await trigger.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await trigger.tap();
  const none = await option("none");
  await none.waitFor();
  await page.evaluate(() => fixture.holdCooling());
  await start();
  await none.tap();
  await page.waitForTimeout(550);
  const reverse = await stop();
  const collapsed = reverse.at(-1);
  oneTransition(reverse, reverse[0], collapsed, "Hide exactly one pre-chiller row");
  assert.equal(reverse[0].hops.y - collapsed.hops.y, reverse[0].prechiller.height + 16);
  assert.equal(collapsed.scroll, reverse[0].scroll, "Closing the HA menu");
  assert.deepEqual(collapsed.chiller, reverse[0].chiller);
  await hiddenSwitch();
  assert.equal(await isFocused(trigger), true);
  assert.equal(await busy(), "true");
  assert.deepEqual((await writes()).at(-1), [10, { chiller_type: "none" }]);
  assert.equal(await outdated.count(), 0);
  assert.equal(await ice.count(), 0);
  await start();
  await page.evaluate(() => fixture.finishCooling());
  await outdated.waitFor();
  await page.waitForTimeout(80);
  stable(await stop(), collapsed, "Readback without chiller");
  assert.equal(await busy(), "false");
  assert.equal(await isFocused(trigger), true);
  assert.equal(await ice.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.waitingFlashes), []);
  await reopen();
  await hiddenSwitch();
  assert.equal(await select.evaluate((node) => node.value), "none");
  assert.equal(await ice.count(), 0);
  await outdated.waitFor();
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
  const subscriptions = () =>
    page.evaluate(
      () => window.calls.filter(({ type }) => type === "brewery/hop_packages/subscribe").length,
    );
  const initialSubscriptions = await subscriptions();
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
  assert.equal(await reads(), before + 3);
  assert.equal(await subscriptions(), initialSubscriptions + 1);
}

module.exports = { cooling, passports };
