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
          closeAll: "Свернуть примечания",
        }
      : {
          root: "Recipe notes",
          general: "General",
          boil: "Boil and cooling",
          packaging: "Packaging",
          close: "Collapse section",
          closeAll: "Collapse notes",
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
  await row.waitFor();
  assert.equal(await card.getByRole("button", { name: labels.root }).count(), 0);
  await row.click();

  const summary = (label) => card.getByRole("button", { name: label, exact: true });
  const root = summary(labels.root);
  if (unavailable || mode === "empty") {
    await card.locator(".navigation").waitFor();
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
  if (mode === "single") {
    await closeAndCheck(page, root, summary(labels.closeAll), await root.boundingBox());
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

    await boil.click();
    for (const text of [
      "Поддерживать ровное кипение.",
      "Довести до кипения.",
      "Охладить погружным чиллером.",
    ]) {
      await card.getByText(text, { exact: true }).waitFor();
    }
    assert.equal(await card.getByText("Переход", { exact: true }).count(), 2);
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
    await fermentation.click();
    if (mode === "full") {
      const mash = summary(lang === "ru" ? "Затирание" : "Mash");
      await mash.click();
      await card.getByText("Проверить pH затора.", { exact: true }).waitFor();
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
      assert.equal(await text.locator("a").count(), 1);
      assert.ok((await text.locator("a").getAttribute("href")).startsWith("https://example.com/"));
      assert.equal(await text.evaluate((p) => p.scrollWidth <= p.clientWidth), true);
      await closeAndCheck(page, general, summary(labels.close), position);
      assert.equal(await packaging.getAttribute("aria-expanded"), "true");
      assert.equal(await boil.getAttribute("aria-expanded"), "true");
      assert.deepEqual(await page.evaluate((offset) => window.calls.slice(offset), calls), []);
      if (batch === "active" || !batch) {
        await general.press("Enter");
        await text.waitFor();
        const link = text.locator("a");
        await card.evaluate(async (host) => {
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          const animations = [
            ...host.shadowRoot.querySelectorAll("ha-expansion-panel[expanded]"),
          ].flatMap((panel) => panel.shadowRoot.getAnimations());
          await Promise.allSettled(animations.map((animation) => animation.finished));
        });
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
        const visibleLink = card.locator(".note a");
        const newY = (await visibleLink.boundingBox()).y;
        assert.ok(Math.abs(newY - y) < 3, JSON.stringify({ batch, y, newY }));
        assert.equal(await visibleLink.evaluate((el) => el.matches(":focus")), true);
        assert.equal(await text.isVisible(), Boolean(batch));
      }
    }
  }
};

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
