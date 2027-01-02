const assert = require("node:assert/strict");

module.exports = async function recipeNotes(page, url, options = {}) {
  const {
    lang = "ru",
    mode = "full",
    batch,
    scale,
    ordinary = false,
    unavailable = false,
    beforeStart = false,
    touch = false,
  } = options;
  const labels =
    lang === "ru"
      ? {
          root: "Примечания рецепта",
          general: "Общие",
          boil: "Кипячение и охлаждение",
          packaging: "Розлив",
          close: "Свернуть раздел",
        }
      : {
          root: "Recipe notes",
          general: "General",
          boil: "Boil and cooling",
          packaging: "Packaging",
          close: "Collapse section",
        };
  const query = new URLSearchParams({ lang, recipeNotes: mode });
  if (batch) query.set("batch", batch);
  if (scale !== undefined) query.set("scale", scale);
  if (ordinary) query.set("ordinaryCard", "");
  if (beforeStart) query.set("notesBeforeStart", "");
  if (unavailable) query.set("notesUnavailable", "");
  await page.goto(new URL("?" + query, url).href);
  const card = page.locator("brewery-card");
  const row = card.locator(`.${batch ? "batches" : "recipes"} ha-list-item-button`);
  await row.first().waitFor();
  assert.equal(await card.getByRole("button", { name: labels.root }).count(), 0);
  await row.first().click();

  const summary = (label) => card.getByRole("button", { name: label, exact: true });
  const root = summary(labels.root);
  if (unavailable || mode === "empty") {
    await card.locator(".screen-content").waitFor();
    assert.equal(await root.count(), 0);
    return;
  }
  await root.waitFor();
  assert.equal(await root.getAttribute("aria-expanded"), "false");
  const calls = await page.evaluate(() => window.calls.length);
  if (touch) await root.tap();
  else await root.press("Enter");
  await card.locator("ha-expansion-panel[expanded]").first().waitFor();
  const needsContext = batch && scale !== 1;
  const expectNoCalls = () => expectCalls(page, calls, []);
  if (mode === "single") {
    await checkLifecycle(page, card, row, summary, labels, calls);
  } else {
    const boil = summary(labels.boil);
    const packaging = summary(labels.packaging);
    if (touch) await packaging.tap();
    else await packaging.click();
    await card.getByText("Розлив изобарический.", { exact: true }).waitFor();
    assert.equal(await summary(labels.close).count(), 0);
    if (mode === "full")
      assert.equal(await summary(labels.general).getAttribute("aria-expanded"), "false");
    assert.equal(await card.locator(".notes-context:visible").count(), needsContext ? 1 : 0);

    if (mode === "full") await card.getByText("Подготовить тару.", { exact: true }).waitFor();
    await boil.click();
    for (const text of [
      "Поддерживать ровное кипение.",
      "Довести до кипения.",
      "Охладить погружным чиллером.",
    ]) {
      await card.getByText(text, { exact: true }).waitFor();
    }
    const steps = card.locator(".note").filter({ has: page.getByText("Переход", { exact: true }) });
    assert.deepEqual(await steps.locator("p").allTextContents(), [
      "Довести до кипения.",
      "Охладить погружным чиллером.",
    ]);
    assert.equal(
      await card.getByText("Крышку оставить открытой.", { exact: true }).isVisible(),
      mode === "full",
    );
    assert.equal(await card.locator(".notes-context:visible").count(), needsContext ? 2 : 0);

    const fermentation = summary(lang === "ru" ? "Ферментация" : "Fermentation");
    await fermentation.click();
    await card.getByText("Разделить на два кега.", { exact: true }).waitFor();
    assert.equal(
      await card
        .getByText("Поднять температуру после основного брожения.", { exact: true })
        .isVisible(),
      mode === "full",
    );
    if (mode === "full")
      await card.getByText("Проверить режим шпунтования.", { exact: true }).waitFor();
    await fermentation.click();
    if (mode === "full") {
      const mash = summary(lang === "ru" ? "Затирание" : "Mash");
      await mash.click();
      await card.getByText("Проверить pH затора.", { exact: true }).waitFor();
      await card.getByText("Йодная проба после паузы.", { exact: true }).waitFor();
      await card.getByText("Промывать до нужного объёма.", { exact: true }).waitFor();
      await mash.click();
      const general = summary(labels.general);
      await general.scrollIntoViewIfNeeded();
      const position = await general.boundingBox();
      await general.press("Space");
      const text = card.locator(".note p").filter({ hasText: "Лактоза 500 г." });
      await text.waitFor();
      const raw = await text.textContent();
      assert.ok(raw.includes("<img src=x onerror=alert(1)> javascript:alert(1)"));
      assert.ok(raw.includes("HA Brewery — batch plan\nПоследний абзац."));
      assert.equal(await text.locator("img").count(), 0);
      assert.equal(await text.locator("a").count(), 3);
      assert.ok(
        (await text.locator("a").first().getAttribute("href")).startsWith("https://example.com/"),
      );
      for (const href of [
        "https://en.wikipedia.org/wiki/Beer_(disambiguation)",
        "http://[2001:db8::1]",
      ]) {
        const link = text.locator(`a[href="${href}"]`);
        assert.equal(await link.textContent(), href);
        assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
      }
      assert.ok(raw.includes("(https://en.wikipedia.org/wiki/Beer_(disambiguation))."));
      assert.equal(await text.evaluate((p) => p.scrollWidth <= p.clientWidth), true);
      await closeAndCheck(page, general, summary(labels.close), position);
      assert.equal(await packaging.getAttribute("aria-expanded"), "true");
      assert.equal(await boil.getAttribute("aria-expanded"), "true");
      await expectNoCalls();
      if (batch === "active" || !batch) {
        await general.press("Enter");
        await text.waitFor();
        const link = text.locator("a").first();
        await settlePanels(card);
        await link.scrollIntoViewIfNeeded();
        await link.focus();
        const y = (await link.boundingBox()).y;
        await page.evaluate(() => {
          const note = document
            .querySelector("brewery-card")
            .shadowRoot.querySelector(".note a").parentElement;
          window.refreshRecipeNotes(note.textContent.replace("Лактоза 500 г.", "Лактоза 501 г."));
        });
        await card.locator(".screen-content").waitFor();
        if (!batch) await card.locator(".note p").filter({ hasText: "Лактоза 501 г." }).waitFor();
        await page.waitForFunction(
          ({ offset, type }) => window.calls.slice(offset).some((call) => call.type === type),
          { offset: calls, type: batch ? "brewery/batches/get" : "brewery/recipes/get" },
        );
        assert.equal(await general.getAttribute("aria-expanded"), "true");
        const visibleLink = card.locator(".note a").first();
        const newY = (await visibleLink.boundingBox()).y;
        assert.ok(Math.abs(newY - y) < 3, JSON.stringify({ batch, y, newY }));
        assert.equal(await visibleLink.evaluate((el) => el.matches(":focus")), true);
        assert.equal(await text.isVisible(), Boolean(batch));
      }
    } else await expectNoCalls();
  }
  const commands = await page.evaluate(() => window.calls.map(({ type }) => type));
  assert.ok(
    commands.every((type) => /^brewery\/(recipes|batches)\/(list|get)$/.test(type)),
    commands.join(", "),
  );
};

async function settlePanels(card) {
  await card.evaluate(async (host) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const animations = [
      ...host.shadowRoot.querySelectorAll("ha-expansion-panel[expanded]"),
    ].flatMap((panel) => panel.shadowRoot.getAnimations());
    await Promise.allSettled(animations.map((animation) => animation.finished));
  });
}

async function expectCalls(page, since, expected) {
  assert.deepEqual(
    await page.evaluate((offset) => window.calls.slice(offset).map(({ type }) => type), since),
    expected,
  );
}

async function checkLifecycle(page, card, rows, summary, labels, afterOpeningRecipe) {
  const general = summary(labels.general);
  const close = summary(labels.close);
  const root = summary(labels.root);
  await general.waitFor();
  assert.equal(await general.getAttribute("aria-expanded"), "false");
  await general.scrollIntoViewIfNeeded();
  const anchor = await general.boundingBox();
  await general.press("Space");
  await close.waitFor();
  await settlePanels(card);
  const text = card.locator(".note p");
  const link = text.locator("a").first();
  const note = await text.textContent();

  // Refresh while the reader is focused inside the open group.
  await link.scrollIntoViewIfNeeded();
  await link.focus();
  const position = await link.boundingBox();
  const focusedLink = await link.elementHandle();
  const originalGroup = await general.elementHandle();
  await expectCalls(page, afterOpeningRecipe, []);
  for (const packaging of ["Новая группа розлива.", null]) {
    const reads = await page.evaluate(() => window.calls.length);
    await page.evaluate(({ note, packaging }) => window.refreshRecipeNotes(note, packaging), {
      note,
      packaging,
    });
    if (packaging) {
      await summary(labels.packaging).waitFor();
      assert.equal(await summary(labels.packaging).getAttribute("aria-expanded"), "false");
    } else await summary(labels.packaging).waitFor({ state: "detached" });
    await expectCalls(page, reads, ["brewery/recipes/get"]);
    assert.equal(await general.getAttribute("aria-expanded"), "true");
    assert.equal(await general.evaluate((el, original) => el === original, originalGroup), true);
    assert.equal(
      await link.evaluate((el, original) => el === original && el.matches(":focus"), focusedLink),
      true,
    );
    assert.ok(Math.abs((await link.boundingBox()).y - position.y) < 4);
  }

  const reconnect = await page.evaluate(() => window.calls.length);
  await page.evaluate(() => window.setRecipeNotesConnected(false));
  assert.equal(await link.evaluate((el) => el.matches(":focus")), true);
  await page.evaluate(() => window.setRecipeNotesConnected(true));
  await page.waitForFunction(
    (offset) => window.calls.slice(offset).some(({ type }) => type === "brewery/recipes/get"),
    reconnect,
  );
  await settlePanels(card);
  assert.equal(await general.getAttribute("aria-expanded"), "true");
  assert.equal(
    await link.evaluate((el, original) => el === original && el.matches(":focus"), focusedLink),
    true,
  );
  assert.ok(Math.abs((await link.boundingBox()).y - position.y) < 4);
  const afterReconnect = await page.evaluate(() => window.calls.length);

  const mobile = page.viewportSize();
  await page.setViewportSize({
    width: mobile.width,
    height: Math.ceil((await text.boundingBox()).height) + 60,
  });
  await close.waitFor({ state: "hidden" });
  assert.equal(await general.getAttribute("aria-expanded"), "true");
  await page.setViewportSize(mobile);
  await closeAndCheck(page, general, close, anchor);
  await expectCalls(page, afterReconnect, []);

  // When the second group disappears, a closed first group stays closed.
  await page.evaluate(
    (note) => window.refreshRecipeNotes(note, "Розлив перед исчезновением."),
    note,
  );
  await summary(labels.packaging).waitFor();
  await page.evaluate((note) => window.refreshRecipeNotes(note), note);
  await summary(labels.packaging).waitFor({ state: "detached" });
  assert.equal(await general.getAttribute("aria-expanded"), "false");

  await general.press("Enter");
  await link.waitFor();
  await card.locator(".navigation ha-button").first().click();
  await rows.filter({ hasText: "Other recipe" }).click();
  await root.waitFor();
  assert.equal(await root.getAttribute("aria-expanded"), "false");
  assert.equal(await focusedLink.evaluate((el) => el.isConnected), false);
  const afterSecondRecipe = await page.evaluate(() => window.calls.length);
  await root.press("Enter");
  await general.waitFor();
  assert.equal(await general.getAttribute("aria-expanded"), "false");
  await general.press("Enter");
  await card.getByText("Текст второго рецепта.", { exact: true }).waitFor();
  assert.equal(await card.getByText("Лактоза 500 г.").count(), 0);
  assert.equal(await close.count(), 0);
  await expectCalls(page, afterSecondRecipe, []);
}

async function closeAndCheck(page, header, close, position) {
  await close.waitFor();
  await close.click();
  await page.waitForFunction(
    (label) => {
      let focus = document.activeElement;
      while (focus?.shadowRoot?.activeElement) focus = focus.shadowRoot.activeElement;
      return focus?.getAttribute("aria-expanded") === "false" && focus.textContent.includes(label);
    },
    (await header.textContent()).trim(),
  );
  await close.waitFor({ state: "hidden" });
  assert.ok(Math.abs((await header.boundingBox()).y - position.y) < 4);
}

module.exports.activeBrewHeader = async (page, url, lang) => {
  const ru = lang === "ru";
  const title = ru ? "Варочный день" : "Brew day";
  const notesName = ru ? "Примечания рецепта" : "Recipe notes";
  const backName = ru ? "Вернуться к партии" : "Return to batch";
  await page.goto(
    new URL(`?scene=brew-preparation&lang=${lang}&width=360&theme=${ru ? "dark" : "light"}`, url)
      .href,
  );
  const card = page.locator("brewery-card");
  const header = card.locator(".adaptive-header > .navigation");
  const heading = header.getByRole("heading", { name: title, exact: true });
  const notes = header.getByRole("button", { name: notesName });
  const back = header.getByRole("button", { name: backName });
  await notes.waitFor();
  assert.equal(await notes.count(), 1);
  assert.equal(await heading.innerText(), title);
  const original = await back.elementHandle();
  await back.focus();

  const setWidth = (width, size) =>
    card.evaluate(
      (node, { width, size }) => {
        node.style.width = width + "px";
        node.style.setProperty("--ha-font-size-m", size + "px");
      },
      { width, size },
    );
  const labelHidden = () =>
    back.evaluate(
      (el) =>
        getComputedStyle(el.getRootNode().querySelector('[part~="label"]')).display === "none",
    );

  for (const [width, size, viewport] of [
    [360, 14, 384],
    [760, 14, 784],
    [320, 28, 344],
    [760, 28, 784],
  ]) {
    await page.setViewportSize({ width: viewport, height: 900 });
    await setWidth(width, size);
    assert.equal(
      await back.evaluate((el, original) => el === original && el.matches(":focus"), original),
      true,
    );
    await assertHeaderGeometry(header, heading, notes, back);
    assert.equal(await labelHidden(), width < 440);
  }

  if (ru) {
    // Change the query container under a fixed, wider viewport. Measure its actual content box.
    for (const width of [439, 440, 441, 439]) {
      const actual = await header.evaluate((row, width) => {
        const container = row.parentElement;
        container.style.boxSizing = "content-box";
        container.style.inlineSize = width + "px";
        const css = getComputedStyle(container);
        return container.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      }, width);
      assert.equal(actual, width);
      assert.equal(await labelHidden(), width < 440);
    }
    await page.setViewportSize({ width: 900, height: 900 });
    assert.equal(await labelHidden(), true);
    await header.evaluate((row) => {
      row.parentElement.style.removeProperty("box-sizing");
      row.parentElement.style.removeProperty("inline-size");
    });
  }

  await setWidth(360, 14);
  await page.setViewportSize({ width: 384, height: 900 });
  await page.keyboard.press("Tab");
  const originalNotes = await notes.elementHandle();
  const notesFocused = () =>
    notes.evaluate((el, original) => el === original && el.matches(":focus"), originalNotes);
  assert.equal(await notesFocused(), true);
  if (ru) {
    await page.setViewportSize({ width: 784, height: 900 });
    await setWidth(760, 14);
    assert.equal(await notesFocused(), true);
    await setWidth(360, 14);
    await page.setViewportSize({ width: 384, height: 900 });
    assert.equal(await notesFocused(), true);
    await page.keyboard.press("Enter");
  } else await notes.tap();
  assert.equal(await notes.getAttribute("aria-expanded"), "true");
  if (ru) assert.equal(await notesFocused(), true);
  await page.keyboard.press("Enter");
  assert.equal(await notes.getAttribute("aria-expanded"), "false");
  assert.equal(await notesFocused(), true);

  if (ru) {
    await card.getByRole("button", { name: "Засыпь готова", exact: true }).click();
    await card
      .getByRole("button", { name: "Подтвердить готовность · Засыпь готова", exact: true })
      .click();
    await page.waitForFunction(() => typeof window.fixture.settle === "function");
    await back.and(page.locator(":disabled")).waitFor();
    await back.evaluate((button) => button.click());
    assert.equal(await heading.innerText(), title);
    assert.equal(
      await page.evaluate(
        () => calls.filter(({ type }) => type === "brewery/brews/execute").length,
      ),
      1,
    );
    await page.evaluate(() => window.fixture.settle());
    await back.and(page.locator(":enabled")).waitFor();
  }
  await back.press("Enter");
  await header.waitFor({ state: "detached" });
  assert.equal(await card.locator(".adaptive-header").count(), 0);

  const longTitle = "QA-R5-A · Кармелита " + "Кармелита".repeat(12);
  const query = new URLSearchParams({
    brew: "",
    ordinaryCard: "",
    brewHeaderList: longTitle,
    lang,
  });
  if (ru) query.set("brewHeaderNotes", "long");
  await page.setViewportSize({ width: 344, height: 900 });
  await page.goto(new URL("?" + query, url).href);
  const active = page.locator("brewery-current-brew-card");
  const entry = active.getByRole("button", { name: new RegExp(longTitle) });
  await entry.click();
  const activeHeader = active.locator(".adaptive-header > .navigation");
  const longHeading = activeHeader.getByRole("heading", { name: longTitle, exact: true });
  const activeBack = activeHeader.getByRole("button", {
    name: ru ? "Вернуться к списку активных варок" : "Return to the list of active brews",
  });
  const activeNotes = activeHeader.getByRole("button", { name: notesName });
  await longHeading.waitFor();
  if (ru) {
    await active.evaluate((node) => node.style.setProperty("--ha-font-size-m", "28px"));
    await activeNotes.waitFor();
    await assertHeaderGeometry(activeHeader, longHeading, activeNotes, activeBack);
    const text = await longHeading.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = el.getBoundingClientRect();
      const lines = [...range.getClientRects()];
      return {
        size: getComputedStyle(el).fontSize,
        wraps: lines.length > 1,
        fits: lines.every(
          ({ left, right, top, bottom }) =>
            left >= box.left - 1 &&
            right <= box.right + 1 &&
            top >= box.top - 1 &&
            bottom <= box.bottom + 1,
        ),
      };
    });
    assert.deepEqual(text, { size: "28px", wraps: true, fits: true });
    await activeNotes.press("Enter");
    const finish = active.getByRole("button", { name: "Закончить чтение", exact: true });
    await finish.focus();
    assert.equal(await finish.evaluate((el) => el.matches(":focus")), true);
    await page.keyboard.press("Enter");
    await finish.waitFor({ state: "detached" });
    assert.equal(await activeNotes.getAttribute("aria-expanded"), "false");
    assert.equal(await activeNotes.evaluate((el) => el.matches(":focus")), true);
  } else assert.equal(await activeNotes.count(), 0);
  await activeBack.click();
  await entry.waitFor();
};

async function assertHeaderGeometry(header, heading, notes, back) {
  const [left, middle, right, row] = await Promise.all(
    [back, heading, notes, header].map((element) => element.boundingBox()),
  );
  for (const button of [left, right]) {
    assert.ok(button.width >= 44 && button.height >= 44, JSON.stringify(button));
    assert.ok(Math.abs(button.y + button.height / 2 - (row.y + row.height / 2)) <= 1);
  }
  assert.ok(left.x + left.width <= middle.x && middle.x + middle.width <= right.x);
  assert.ok(Math.abs(right.x + right.width - row.x - row.width) <= 1);
  assert.equal(await header.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
}
