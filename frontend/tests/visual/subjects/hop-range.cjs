const assert = require("node:assert/strict");

async function open(page, url, language, dark, unavailable = false) {
  const params = new URLSearchParams({
    batch: "planned",
    hopRange: "",
    assignedHopRange: "",
    nativeControlFont: "",
    lang: language,
  });
  if (dark) params.set("dark", "");
  if (unavailable) params.set("unavailableHopResult", "");
  params.set("refreshHopBasis", "");
  const unknown = (await page.evaluate(() => innerWidth)) < 400;
  if (unknown) params.set("unknownRangeF", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  const ru = language === "ru";
  const edit = card.getByRole("button", { name: ru ? "Изменить план охмеления" : "Edit hop plan" });
  await edit.click();
  if (unavailable) {
    const result = card.locator(".calculation");
    const check = async () => {
      await result
        .getByText(ru ? /Авторская оценка.*28 IBU/ : /Author's estimate.*28 IBU/)
        .waitFor();
      for (const reason of ru
        ? [
            /Начальная плотность отсутствует/,
            /Нет параметров кипячения/,
            /Нет планового объёма/,
            /Не задан способ охлаждения/,
          ]
        : [
            /Original gravity is missing/,
            /Boil settings are missing/,
            /Planned pre-boil volume is missing/,
            /No cooling method/,
          ]) {
        assert.equal(await result.getByText(reason).count(), 1);
      }
      assert.equal(await result.locator(".bitterness").getByText("—", { exact: true }).count(), 2);
      assert.equal(await result.getByRole("button", { name: /Apply|Применить/ }).count(), 0);
      assert.ok(
        await result
          .locator(".dose-comparison")
          .evaluate((node) => node.scrollWidth <= node.clientWidth),
      );
      assert.equal(
        await card
          .getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true })
          .evaluate((node) => node.disabled),
        false,
      );
    };
    await check();
    await result.locator("h4").scrollIntoViewIfNeeded();
    return { card, check };
  }
  const range = card.getByRole("button", {
    name: ru ? "Рассчитать диапазон IBU" : "Calculate IBU range",
  });
  const search = card.getByRole("button", {
    name: ru ? "Подобрать навески" : "Find hop doses",
  });
  const result = card
    .getByText(ru ? /По сценариям сырья:.*3\/27/ : /Raw material scenarios:.*3\/27/)
    .filter({ visible: true });
  const expandedCalls = () =>
    page.evaluate(
      () => window.calls.filter((call) => call.type.endsWith("/range_hop_calculation")).length,
    );
  const fore = card.locator(".forecasts");
  const basis = card.locator(".calculation ha-expansion-panel");
  const heading = basis.locator("[part=summary]");
  const countPreviews = () =>
    page.evaluate(
      () => window.calls.filter(({ type }) => type.endsWith("/preview_hop_calculation")).length,
    );
  await basis.getByText(/^smph-1/).waitFor({ state: "attached" });
  const initialPreviews = await countPreviews();
  assert.equal(initialPreviews, 1);
  assert.equal(await expandedCalls(), 0);
  await range.click();
  await card
    .getByText(ru ? "Расчёт диапазона сценариев…" : "Calculating scenario range…")
    .waitFor();
  await heading.press("Enter");
  await heading.and(card.locator('[aria-expanded="true"]')).waitFor();

  async function stableChurn(pending, forecastVisible) {
    const handles = await Promise.all(
      [heading, search, range, fore].map(async (locator, index) =>
        index === 3 && !forecastVisible ? null : locator.elementHandle(),
      ),
    );
    const state = await page.evaluate(async ([head, find, calcRange, forecast]) => {
      const host = head.getRootNode().host;
      let scroll = host;
      while (scroll && getComputedStyle(scroll).overflowY !== "auto") {
        scroll = scroll.parentElement ?? scroll.getRootNode().host;
      }
      if (!scroll || scroll.scrollHeight <= scroll.clientHeight) throw Error("No scroll container");
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      await document.fonts.ready;
      await frame();
      await Promise.allSettled(
        host.shadowRoot.getAnimations().map((animation) => animation.finished),
      );
      scroll.scrollTop = scroll.scrollHeight;
      await frame();
      const rect = (node) => JSON.stringify(node.getBoundingClientRect().toJSON());
      const measure = () => ({
        connected: [head, find, calcRange, host, scroll, forecast].every(
          (node) => !node || node.isConnected,
        ),
        focus: head.getRootNode().activeElement === head,
        expanded: head.getAttribute("aria-expanded"),
        disabled: [find.disabled, calcRange.disabled],
        bounds: [head, host, find, calcRange, forecast].filter(Boolean).map(rect),
        scrollTop: scroll.scrollTop,
        scrollHeight: scroll.scrollHeight,
      });
      const snapshots = [measure()];
      for (let index = 0; index < 3; index++) {
        window.fixture.updateHopHass(index);
        await new Promise((resolve) => requestAnimationFrame(resolve));
        snapshots.push(measure());
        await new Promise((resolve) => setTimeout(resolve, 210));
        snapshots.push(measure());
      }
      return snapshots;
    }, handles);
    const [before] = state;
    assert.equal(before.connected, true);
    assert.equal(before.focus, true);
    assert.equal(before.expanded, "true");
    assert.ok(before.scrollTop > 0);
    assert.deepEqual(before.disabled, [pending, pending]);
    for (const snapshot of state) assert.deepEqual(snapshot, before);
    for (const handle of handles) await handle?.dispose();
  }
  await stableChurn(true, true);
  await page.evaluate(() => window.fixture.finishRange());
  await result.waitFor();
  const conditional = card.getByText(
    ru ? /Условный диапазон:.*9\/9.*F=1/ : /Conditional range:.*9\/9.*F=1/,
  );
  const labelColumn = conditional.locator("..");
  await conditional.waitFor();
  const lines = await labelColumn.locator("p").allTextContents();
  assert.ok(
    lines.findIndex((line) => line.includes("36")) <
      lines.findIndex((line) => line.includes("9/9")),
  );
  assert.ok(
    lines.findIndex((line) => line.includes("9/9")) <
      lines.findIndex((line) =>
        line.includes(ru ? "Прогноз на выбранном сырье" : "Forecast with selected hops"),
      ),
  );
  assert.match(lines.at(-1), unknown ? (ru ? /данн/i : /input/i) : /22[.,]8/);
  assert.equal(await expandedCalls(), 1);
  assert.ok(await fore.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await stableChurn(false, true);
  assert.equal(await countPreviews(), initialPreviews);
  await result.waitFor();

  const expectedPackages = [
    {
      id: "e2f765c2-8732-44c8-be52-70738d619bb1",
      name: "Magnum · Northern growing region with a long package description",
      purchase: { precision: "month", value: "2026-11", source: "reported" },
      evaluated: "2026-12-01",
      factor: 0.9773345336599928,
      displayPurchase: ru ? "11.2026" : "11/2026",
      displayDay: ru ? "01.12.2026" : "12/01/2026",
      displayFactor: ru ? "0,9773" : "0.9773",
      grams: 31.5,
      adjust: true,
    },
    {
      id: "4ea490ce-d719-4965-960c-4c811d8fbb03",
      name: "East Kent Golding · Long English retail label for the aroma addition",
      purchase: { precision: "month", value: "2026-11", source: "reported" },
      evaluated: "2026-12-02",
      factor: 0.9803940892907503,
      displayPurchase: ru ? "11.2026" : "11/2026",
      displayDay: ru ? "02.12.2026" : "12/02/2026",
      displayFactor: ru ? "0,9804" : "0.9804",
      grams: 15,
      adjust: false,
    },
  ];

  async function checkRows() {
    for (const [index, expected] of expectedPackages.entries()) {
      const row = card.locator(".editor .dose").nth(index);
      const assigned = row.locator(".package > small").first();
      const evaluated = row.locator(".package > small").nth(1);
      assert.equal(await assigned.locator(".package-name").innerText(), expected.name);
      assert.ok((await assigned.innerText()).includes(expected.displayPurchase));
      assert.ok((await evaluated.innerText()).includes(expected.displayDay));
      assert.ok((await evaluated.innerText()).includes(`F ${expected.displayFactor}`));
      assert.ok(!(await row.innerText()).includes(expected.id));
      assert.ok(await row.evaluate((node) => node.scrollWidth <= node.clientWidth));
    }
  }
  await checkRows();

  async function save() {
    await card.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true }).click();
    await edit.waitFor();
    for (const expected of expectedPackages) {
      await card
        .locator("section > div > p")
        .filter({ hasText: expected.name })
        .filter({ hasText: expected.displayDay, visible: true })
        .waitFor();
    }
    const { packages, additions } = await page.evaluate(() => window.fixture.rangeReadback);
    assert.deepEqual(
      packages,
      Object.fromEntries(
        expectedPackages.map((expected) => [
          expected.id,
          {
            passport: {
              id: expected.id,
              facts: { name: expected.name, declared_aa_pct: 5.7, purchased: expected.purchase },
            },
            evaluated_on: expected.evaluated,
            aging: { factor: expected.factor },
          },
        ]),
      ),
    );
    assert.deepEqual(
      additions,
      expectedPackages.map((expected, index) => ({
        recipe_addition_index: index,
        package_id: expected.id,
        variety: expected.name,
        grams: expected.grams,
        in_correction_group: expected.adjust,
      })),
    );
    assert.equal(
      await page.evaluate(
        () => window.calls.filter(({ type }) => type.endsWith("/save_hop_plan")).length,
      ),
      1,
    );
    await edit.and(card.locator(":focus-within")).waitFor();
    await card.locator("#batch-tab-overview").click();
    await result.waitFor();
    assert.match(await result.innerText(), ru ? /Неполный охват/ : /Partial coverage/);
    assert.equal(await expandedCalls(), 1);

    await card.locator("#batch-tab-technology").click();
    await edit.click();
    await checkRows();
    await heading.and(card.locator('[aria-expanded="false"]')).waitFor();
    await heading.press("Enter");
    await heading.and(card.locator('[aria-expanded="true"]')).waitFor();
    await basis.getByText(/^smph-1/).waitFor();
    const previews = await countPreviews();
    await card.locator(".editor .dose ha-checkbox").getByRole("checkbox").press("Space");
    await heading.focus();
    await page.waitForFunction(() => Boolean(window.fixture.finishBasisPreview));
    await basis.getByText(/^smph-1/).waitFor({ state: "detached" });
    assert.equal(
      await heading.evaluate(
        (node) => node.isConnected && node.getRootNode().activeElement === node,
      ),
      true,
    );
    await stableChurn(true, false);
    await page.evaluate(() => window.fixture.finishBasisPreview());
    await basis.getByText(/^smph-refresh/).waitFor();
    assert.equal(await heading.getAttribute("aria-expanded"), "true");
    assert.equal(
      await heading.evaluate(
        (node) => node.isConnected && node.getRootNode().activeElement === node,
      ),
      true,
    );
    assert.equal(await countPreviews(), previews + 1);
    assert.equal(await expandedCalls(), 1);
  }

  async function check() {
    await result.waitFor();
    for (const locator of [fore, card.locator(".dose-comparison"), card.locator(".bitterness")]) {
      assert.ok(await locator.evaluate((node) => node.scrollWidth <= node.clientWidth));
    }
    assert.equal(await card.locator(".dose-comparison tbody tr").count(), 2);
    await card
      .getByRole("button", {
        name: ru ? "Применить по этикетке" : "Apply label doses",
      })
      .waitFor();
  }

  return { card, check, save };
}

module.exports = {
  open,
  unavailable: {
    open: (page, url, language, dark) => open(page, url, language, dark, true),
    targets: {
      calculation: { selector: ".calculation", properties: ["width", "font-size"] },
      doses: { selector: ".dose-comparison", properties: ["width", "font-size"] },
    },
  },
  targets: {
    calculation: { selector: ".calculation", properties: ["width", "font-size"] },
    forecasts: { selector: ".forecasts", properties: ["width", "grid-template-columns"] },
  },
};
