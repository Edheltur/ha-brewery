const assert = require("node:assert/strict");

async function open(page, url, language, dark, mode) {
  const unavailable = mode === "unavailable";
  const unknown = mode === "unknown";
  const noPackages = mode === "no-packages";
  const params = new URLSearchParams({
    batch: "planned",
    hopRange: "",
    assignedHopRange: "",
    nativeControlFont: "",
    lang: language,
  });
  if (mode === "recommendation") params.set("fixedHopDose", "");
  if (dark) params.set("dark", "");
  if (unavailable) params.set("unavailableHopResult", "");
  params.set("refreshHopBasis", "");
  if (unknown) params.set("unknownRangeF", "");
  if (noPackages) params.set("noHopPackages", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  const ru = language === "ru";
  const edit = card.getByRole("button", { name: ru ? "Изменить план охмеления" : "Edit hop plan" });
  await edit.click();
  if (unavailable || noPackages) {
    const result = card.locator(".calculation");
    const check = async () => {
      await result
        .locator(".editor-metrics")
        .getByText(ru ? /Авторская оценка.*28 IBU/ : /Author's estimate.*28 IBU/)
        .waitFor();
      const reasons = noPackages
        ? [ru ? /Выберите пачки для внесений/ : /Select hop packages for the additions/]
        : ru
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
            ];
      for (const reason of reasons) assert.equal(await result.getByText(reason).count(), 1);
      const target = noPackages ? (ru ? "15,8 IBU" : "15.8 IBU") : "—";
      assert.deepEqual(await result.locator(".bitterness strong").allTextContents(), [target, "—"]);
      assert.equal(await result.getByRole("button", { name: /Apply|Применить/ }).count(), 0);
      assert.equal(await result.locator(".forecasts, .dose-comparison").count(), 0);
      assert.equal(
        await result
          .getByText(
            /резервн|reserve set|Подбор навесок ещё не запускался|Dose search has not been run/i,
          )
          .count(),
        0,
      );
      assert.equal(
        await card
          .getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true })
          .evaluate((node) => node.disabled),
        false,
      );
    };
    await check();
    await result.locator(".forecast-heading").scrollIntoViewIfNeeded();
    return {
      card,
      check: async () => {
        await check();
        const calls = () =>
          page.evaluate(() =>
            window.calls
              .filter(({ type }) => type.endsWith("_hop_calculation"))
              .map(({ type }) => type.split("/").at(-1)),
          );
        const search = card.getByRole("button", {
          name: ru ? "Подобрать навески" : "Find hop doses",
        });
        if (noPackages) {
          await result.locator(".current-range").waitFor();
          assert.doesNotMatch(await result.innerText(), /0\/\?/);
          assert.equal(
            await card
              .getByRole("button", {
                name: ru ? "Рассчитать диапазон IBU" : "Calculate IBU range",
              })
              .count(),
            0,
          );
        }
        assert.deepEqual(await calls(), ["preview_hop_calculation"]);
        await search.click();
        await result
          .getByText(ru ? "Нет рекомендации по навескам" : "No dose recommendation")
          .waitFor();
        await check();
        await page.waitForFunction(
          () =>
            window.calls.filter(({ type }) => type.endsWith("/preview_hop_calculation")).length ===
            2,
        );
        assert.deepEqual(await calls(), [
          "preview_hop_calculation",
          "search_hop_calculation",
          "preview_hop_calculation",
        ]);
        assert.equal(await result.locator(".scale").count(), 0);
        const draft = await page.evaluate(() => window.fixture.hopCalculation.draft);
        assert.deepEqual(
          draft.additions.map(({ grams }) => grams),
          noPackages ? [16, 12] : [20, 15],
        );
        if (noPackages) {
          assert.deepEqual(draft.packages, {});
          const dose = card.locator(".editor .dose .decimal input").first();
          await dose.fill(ru ? "16,000001" : "16.000001");
          await page.waitForFunction(
            () => window.fixture.hopCalculation?.draft.additions[0].grams === 16.000001,
          );
          assert.equal(await dose.inputValue(), ru ? "16,000001" : "16.000001");
          await dose.fill("16");
        }
      },
    };
  }
  const calculation = card.locator(".calculation");
  const search = card.getByRole("button", {
    name: ru ? "Подобрать навески" : "Find hop doses",
  });
  const saveButton = card.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true });
  const doseInputs = card.locator(".editor .dose .decimal input");
  const requests = (suffix) =>
    page.evaluate((name) => window.calls.filter(({ type }) => type.endsWith(name)), suffix);

  async function checkRows() {
    for (const row of await card.locator(".editor .dose").all()) {
      const field = row.locator(".decimal ha-input");
      if (await field.count()) {
        assert.equal(await field.getAttribute("appearance"), "outlined");
        assert.ok((await field.boundingBox()).height >= 44);
      }
      assert.ok(await row.evaluate((node) => node.scrollWidth <= node.clientWidth));
      assert.equal(await row.locator(".package-details ha-icon-button").count(), 1);
    }
    assert.equal(await calculation.locator("ha-expansion-panel, .dose-comparison").count(), 0);
  }

  await search.waitFor();
  await page.waitForFunction(() => window.fixture.hopCalculation);
  if (mode === "recommendation" || unknown) {
    if (mode === "recommendation") {
      await card.evaluate((node) => {
        document.documentElement.style.fontSize = node.style.fontSize = "28px";
        node.style.setProperty("--ha-font-size-m", "28px");
      });
    }
    await search.click();
    const status = calculation.locator(".recommendation");
    await status.waitFor();
    const proposed = unknown ? "35" : ru ? "20,3" : "20.3";
    const check = async () => {
      await checkRows();
      assert.equal(await doseInputs.nth(0).inputValue(), proposed);
      assert.equal(await doseInputs.nth(1).inputValue(), "15");
      assert.ok(
        await doseInputs.first().evaluate((field) => {
          const font = getComputedStyle(field);
          const context = document.createElement("canvas").getContext("2d");
          context.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
          return (
            context.measureText(field.value).width <=
            field.clientWidth - parseFloat(font.paddingLeft) - parseFloat(font.paddingRight) + 1
          );
        }),
      );
      assert.equal((await requests("/search_hop_calculation")).length, 1);
      assert.equal((await requests("/save_hop_plan")).length, 0);
      assert.equal(
        await card.getByRole("button", { name: /Apply doses|Применить навески/ }).count(),
        0,
      );
    };
    await check();
    if (unknown) {
      assert.match(await status.innerText(), ru ? /по этикетке/ : /using label AA/);
      assert.equal(await calculation.locator(".scale").count(), 0);
      return {
        card,
        check: async () => {
          await check();
          await saveButton.click();
          await edit.waitFor();
          const [write] = await requests("/save_hop_plan");
          assert.equal("confirmation_id" in write, false);
          assert.deepEqual(
            write.additions.map(({ grams }) => grams),
            [35, 15],
          );
        },
      };
    }
    const finishFreshRange = await page.waitForFunction(
      () =>
        window.fixture.hopCalculation?.draft.additions[0].grams === 20.3 &&
        window.calls.some(
          ({ type, preview_id }) =>
            type.endsWith("/calculate_current_hop_range") &&
            preview_id === window.fixture.hopCalculation.confirmation_id,
        ),
    );
    await finishFreshRange.dispose();
    await calculation.locator(".range-pending").waitFor();
    const values = calculation.locator(".bitterness > div > strong");
    assert.deepEqual(
      (await values.allTextContents()).slice(0, 2),
      ru ? ["16,3 IBU", "16,2 IBU"] : ["16.3 IBU", "16.2 IBU"],
    );
    assert.match(await calculation.locator(".editor-metrics").innerText(), /28 IBU/);
    return {
      card,
      check: async () => {
        await check();
        const preview = await page.evaluate(() => window.fixture.hopCalculation.confirmation_id);
        await saveButton.click(); // The current range is still held.
        await edit.waitFor();
        const [write] = await requests("/save_hop_plan");
        assert.equal(write.confirmation_id, preview);
        assert.equal(write.range_id, undefined);
        assert.deepEqual(
          write.additions.map(({ grams }) => grams),
          [20.3, 15],
        );
        await edit.click();
        assert.equal(await doseInputs.first().inputValue(), proposed);
      },
    };
  }

  await page.waitForFunction(() => window.fixture.finishRange);
  await page.evaluate(() => window.fixture.finishRange());
  const result = calculation.locator(".current-range");
  await result.waitFor();
  async function check() {
    await checkRows();
    const text = await result.innerText();
    assert.match(text, ru ? /Неполный диапазон/ : /Partial range/);
    assert.doesNotMatch(text, /3\/27|Checked 3/);
    const marks = await result.evaluate((node) => ({
      color: getComputedStyle(node).getPropertyValue("--hop-range-color").trim().toUpperCase(),
      outside: node.querySelectorAll(".legend span").length,
      forecast: Boolean(node.querySelector(".mark.forecast")),
      target: Boolean(node.querySelector(".mark.target")),
    }));
    assert.equal(marks.color, dark ? "#8EC678" : "#397332");
    assert.ok(marks.forecast && !marks.target && marks.outside);
    const before = (await requests("/preview_hop_calculation")).length;
    await page.evaluate(() => window.fixture.updateHopHass(5));
    assert.equal((await requests("/preview_hop_calculation")).length, before);
  }
  async function save() {
    await saveButton.click();
    await edit.waitFor();
    const [range] = await requests("/calculate_current_hop_range");
    const [write] = await requests("/save_hop_plan");
    assert.equal(write.confirmation_id, range.preview_id);
    assert.ok(write.range_id);
    const plan = await page.evaluate(() => window.fixture.rangeReadback);
    assert.deepEqual(plan.forecast.range, {
      lower_ibu: 21.3,
      upper_ibu: 22.8,
      coverage: "3/27",
      reason: "budget",
    });
    const summary = card.locator(".hop-summary");
    assert.equal(await summary.locator("ha-expansion-panel").count(), 0);
    assert.match(
      await summary.locator(".legend").innerText(),
      ru ? /за диапазоном/ : /outside range/,
    );
    await card.locator("#batch-tab-overview").click();
    await card.locator("#batch-panel-overview").waitFor();
    await card.locator("#batch-tab-technology").click();
    const accepted = summary.locator(".range-result");
    await accepted.waitFor();
    assert.match(await accepted.innerText(), ru ? /Неполный диапазон/ : /Partial range/);
    await edit.click();
    await checkRows();
  }
  return { card, check, save };
}

const editorQa = {
  async open(page, url, language, dark, fontSize) {
    const params = new URLSearchParams({
      batch: "planned",
      hopRange: "",
      assignedHopRange: "",
      hopEditorQa: "",
      technologyInline: "",
      lang: language,
    });
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    if (page.viewportSize().width === 384 && language === "ru") {
      await page.waitForFunction(() => window.fixture);
      await page.evaluate(() => {
        window.fixture.hopWaterRequired = true;
      });
    }
    await card.locator(".batches ha-list-item-button").click();
    await card.locator("#batch-tab-technology").click();
    await card
      .getByRole("button", {
        name: language === "ru" ? "Изменить план охмеления" : "Edit hop plan",
      })
      .click();
    if (fontSize) {
      await card.evaluate((node, size) => {
        document.documentElement.style.fontSize = node.style.fontSize = size;
        node.style.setProperty("--ha-font-size-m", size);
      }, `${fontSize}px`);
    }
    const rows = card.locator(".editor .dose");
    await card
      .locator(".editor-metrics")
      .getByText(/28 IBU/)
      .waitFor();
    const result = card.locator(".calculation");
    await result
      .getByText(
        language === "ru"
          ? /Выберите пачки для внесений/i
          : /Select hop packages for the additions/i,
      )
      .waitFor();
    assert.deepEqual(await result.locator(".bitterness strong").allTextContents(), [
      language === "ru" ? "36,1 IBU" : "36.1 IBU",
      "—",
    ]);
    const save = card.getByRole("button", {
      name: language === "ru" ? "Сохранить" : "Save",
      exact: true,
    });
    assert.equal(await save.evaluate((node) => node.disabled), false);
    const check = async () => {
      assert.equal(await rows.locator(".original strong").count(), 0);
      assert.deepEqual(await rows.locator(".package-name").allTextContents(), [
        "East Kent Golding",
      ]);
      assert.equal(
        await rows
          .getByText(language === "ru" ? "Без упаковки" : "No package", { exact: true })
          .count(),
        0,
      );
      const first = rows.first();
      const last = rows.last();
      const ru = language === "ru";
      const variety = first.getByRole("textbox", { name: ru ? /^Сорт/ : /^Variety/ });
      const dose = first.getByRole("textbox", { name: ru ? "Навеска" : "Dose", exact: true });
      const assigned = last.getByRole("textbox", { name: ru ? "Навеска" : "Dose", exact: true });
      assert.equal(await variety.inputValue(), "Magnum");
      assert.equal(await dose.inputValue(), ru ? "32,1" : "32.1");
      const lastPreview = () =>
        page.evaluate(
          () =>
            window.calls.findLast(({ type }) => type.endsWith("/preview_hop_calculation"))
              ?.additions[0].grams,
        );
      assert.equal(await lastPreview(), 32.06521739130434);
      assert.equal(await assigned.inputValue(), "15");
      assert.equal(await last.getByRole("textbox").count(), 1);
      assert.equal(await rows.locator(".decimal ha-input[appearance=outlined]").count(), 2);
      await variety.focus();
      await variety.fill("Long Magnum name to check an enlarged editable field");
      assert.ok(
        await variety.evaluate((control) => control.getRootNode().activeElement === control),
      );
      await variety.fill("Magnum");
      await dose.focus();
      assert.ok(await dose.evaluate((control) => control.getRootNode().activeElement === control));
      assert.equal(await dose.inputValue(), ru ? "32,1" : "32.1");
      assert.equal(await lastPreview(), 32.06521739130434);
      const layout = await first.locator(".dose-fields").evaluate((fields) =>
        [...fields.querySelectorAll("ha-input")].map((host) => {
          const control = host.shadowRoot.querySelector("wa-input").shadowRoot;
          const input = control.querySelector("input");
          const bounds = control.querySelector('[part~="base"]').getBoundingClientRect();
          const style = getComputedStyle(input);
          const context = document.createElement("canvas").getContext("2d");
          context.font = `${style.fontSize} ${style.fontFamily}`;
          return {
            x: bounds.x,
            top: bounds.top,
            bottom: bounds.bottom,
            font: style.fontSize,
            fits: context.measureText(input.value).width <= input.clientWidth,
          };
        }),
      );
      assert.equal(layout.length, 2);
      assert.ok(
        layout.every(({ fits }) => fits),
        JSON.stringify(layout),
      );
      assert.equal(layout[1].font, `${fontSize}px`);
      assert.ok(
        layout.every(({ top, bottom }) => bottom - top >= 44),
        JSON.stringify(layout),
      );
      const [detail, massColumn] = await first
        .locator(".dose-fields")
        .evaluate((fields) =>
          [...fields.children].map((element) => element.getBoundingClientRect().toJSON()),
        );
      if (massColumn.left > detail.left) {
        assert.equal(detail.top, massColumn.top);
        assert.ok(detail.right <= massColumn.left);
      } else {
        assert.ok(massColumn.top >= detail.bottom);
      }
      for (const control of [variety, dose, assigned]) {
        const box = await control.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width);
      }
      assert.ok(
        await rows.evaluateAll((elements) =>
          elements.every((row) => row.scrollWidth <= row.clientWidth),
        ),
      );
      await save.and(card.locator("button:enabled")).waitFor();
      if (page.viewportSize().width === 384 && ru) {
        const commands = (suffix) =>
          page.evaluate((name) => window.calls.filter(({ type }) => type.endsWith(name)), suffix);
        const previewAfter = async (count, grams) => {
          await page.waitForFunction(
            ({ count, grams }) => {
              const previews = window.calls.filter(({ type }) =>
                type.endsWith("/preview_hop_calculation"),
              );
              return previews.length > count && previews.at(-1).additions[0].grams === grams;
            },
            { count, grams },
          );
        };
        await variety.focus();
        await page.evaluate(() => window.fixture.setHopLanguage("en"));
        await card.getByRole("textbox", { name: "Dose", exact: true }).first().waitFor();
        const mass = card.getByRole("textbox", { name: "Dose", exact: true }).first();
        assert.equal(await mass.inputValue(), "32.1");
        const assertNestedGate = async () => {
          assert.equal(
            await card.getByText("Finish the technology settings", { exact: true }).count(),
            0,
          );
          assert.equal(
            await card
              .getByRole("button", { name: "Start brew", exact: true })
              .evaluate((node) => node.disabled),
            true,
          );
          assert.equal(
            await card
              .getByText("Water mineralization has not been saved", { exact: true })
              .count(),
            1,
          );
        };
        await assertNestedGate();
        const previewCount = (await commands("/preview_hop_calculation")).length;
        await first.getByRole("button", { name: "Choose package" }).click();
        await assertNestedGate();
        const choice = card.locator(".passport-choice").filter({ hasText: "Magnum" }).first();
        await choice.locator("..").locator("ha-icon-button").click();
        const passport = card.locator(".passport-editor");
        await passport.waitFor();
        await assertNestedGate();
        await passport.getByRole("button", { name: "Cancel", exact: true }).click();
        await choice.waitFor();
        await assertNestedGate();
        await choice.click();
        await assertNestedGate();
        await previewAfter(previewCount, 32.06521739130434);
        const saveEn = card.getByRole("button", { name: "Save", exact: true });
        const editEn = card.getByRole("button", { name: "Edit hop plan" });
        const persist = async (grams, count) => {
          await saveEn.click();
          await editEn.waitFor();
          const start = card.getByRole("button", { name: "Start brew", exact: true });
          assert.equal(await start.evaluate((node) => node.disabled), count === 1);
          assert.equal(
            await card
              .getByText("Water mineralization has not been saved", { exact: true })
              .count(),
            count === 1 ? 1 : 0,
          );
          await page.waitForFunction(
            (value) => window.fixture.rangeReadback?.additions[0].grams === value,
            grams,
          );
          const writes = await commands("/save_hop_plan");
          assert.equal(writes.length, count);
          assert.equal(writes.at(-1).additions[0].grams, grams);
          assert.ok(writes.at(-1).additions[0].package_id);
          const previews = (await commands("/preview_hop_calculation")).length;
          await editEn.click();
          await previewAfter(previews, grams);
        };
        await persist(32.06521739130434, 1);
        await page.evaluate(() => {
          window.fixture.hopWaterRequired = false;
        });
        await mass.fill("20.125");
        await persist(20.125, 2);
        await mass.fill("19.75");
        await card.getByRole("button", { name: "Cancel", exact: true }).click();
        const previews = (await commands("/preview_hop_calculation")).length;
        await editEn.click();
        await previewAfter(previews, 20.125);
        assert.equal((await commands("/save_hop_plan")).length, 2);
        return;
      }
      if (page.viewportSize().width !== 384 || ru) {
        const cancel = card.getByRole("button", { name: ru ? "Отмена" : "Cancel", exact: true });
        await cancel.click();
        await card.locator(".hop-summary").waitFor();
        await card
          .getByRole("button", { name: ru ? "Изменить план охмеления" : "Edit hop plan" })
          .and(card.locator(":focus-within"))
          .waitFor();
        return;
      }
      await page.evaluate(() => (window.fixture.hopReadConflict = true));
      await dose.fill("20,125");
      const checkBatch = card.getByRole("button", { name: "Check batch state", exact: true });
      await checkBatch.waitFor();
      assert.equal(await save.evaluate((node) => node.disabled), true);
      const recovery = card.locator(".recovery");
      const button = recovery.locator("ha-button").filter({ hasText: "Check batch state" });
      await page.evaluate(() => (window.fixture.holdHopRead = Promise.withResolvers()));
      await checkBatch.click();
      await recovery.and(card.locator("[aria-busy=true]")).waitFor();
      await page.evaluate(() => {
        window.fixture.holdHopRead.reject({ code: "unauthorized" });
        delete window.fixture.holdHopRead;
      });
      const failure = recovery.getByText("Could not read the batch. Try checking again.");
      await failure.waitFor();
      const bounds = await failure.boundingBox();
      const reads = () =>
        page.evaluate(
          () => window.calls.filter(({ type }) => type === "brewery/batches/get").length,
        );
      const previousReads = await reads();
      await page.evaluate(() => (window.fixture.holdHopRead = Promise.withResolvers()));
      await checkBatch.click();
      await recovery.and(card.locator("[aria-busy=true]")).waitFor();
      assert.equal(await button.evaluate((node) => node.disabled), true);
      assert.deepEqual(await failure.boundingBox(), bounds);
      await button.evaluate((node) => node.click());
      assert.equal(await reads(), previousReads + 1);
      await page.evaluate(() => {
        window.fixture.holdHopRead.resolve();
        delete window.fixture.holdHopRead;
      });
      const keep = card.getByRole("button", { name: "Keep draft with current batch", exact: true });
      await keep.waitFor();
      await keep.and(card.locator(":focus-within")).waitFor();
      await keep.click();
      assert.equal(await dose.inputValue(), "20,125");
      assert.deepEqual(
        await page.evaluate(() =>
          window.calls.filter(({ type }) =>
            /\/(?:search|range)_hop_calculation$|\/save_hop_plan$/.test(type),
          ),
        ),
        [],
      );
    };
    return { card, check };
  },
  targets: {
    editor: { selector: ".rows", properties: ["width", "font-size"] },
    firstForecast: { selector: ".bitterness", properties: ["width", "font-size"] },
  },
};

async function currentRangeRace(page, url, language, dark, width, late) {
  const params = new URLSearchParams({
    batch: "planned",
    hopRange: "",
    assignedHopRange: "",
    nativeControlFont: "",
    lang: language,
  });
  if (dark) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  const ru = language === "ru";
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  await card
    .getByRole("button", { name: ru ? "Изменить план охмеления" : "Edit hop plan" })
    .click();
  await card.evaluate((node) => {
    document.documentElement.style.fontSize = node.style.fontSize = "28px";
    node.style.setProperty("--ha-font-size-m", "28px");
  });
  const calculation = card.locator(".calculation");
  const range = card.getByRole("button", {
    name: ru ? "Рассчитать диапазон IBU" : "Calculate IBU range",
  });
  const save = card.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true });
  const search = card.getByRole("button", { name: ru ? "Подобрать навески" : "Find hop doses" });
  const calls = () => page.evaluate(() => window.calls);
  await page.waitForFunction(() => Boolean(window.fixture.finishRange));
  assert.equal(
    (await calls()).filter(({ type }) => type.endsWith("/calculate_current_hop_range")).length,
    1,
  );
  await card.locator(".range-pending").waitFor();
  assert.equal(await range.count(), 0);
  assert.equal(await save.isEnabled(), true);
  assert.equal(await search.isEnabled(), true);
  assert.equal(await calculation.getAttribute("aria-busy"), "true");
  const geometry = await calculation.evaluate((node) => {
    const card = node.getRootNode().host;
    return [
      card.getBoundingClientRect().width,
      getComputedStyle(card).fontSize,
      node.scrollWidth <= node.clientWidth,
    ];
  });
  assert.deepEqual(geometry, [width, "28px", true]);
  if (!late) {
    await page.evaluate(() => window.fixture.finishRange());
    const result = card.locator(".current-range");
    await result.waitFor();
    assert.match(await result.innerText(), ru ? /Неполный диапазон/ : /Partial range/);
    // One ready result exercises Save alongside the separate late-result profile.
    if (width !== 360 || language !== "en" || dark) return;
  }
  await save.click();
  await card.locator(".hop-summary .summary-bitterness").waitFor();
  if (late) await page.evaluate(() => window.fixture.finishRange());
  const commands = await calls();
  const request = commands.find(({ type }) => type.endsWith("/calculate_current_hop_range"));
  const write = commands.find(({ type }) => type.endsWith("/save_hop_plan"));
  assert.equal(write.confirmation_id, request.preview_id);
  assert.equal(Boolean(write.range_id), !late);
  const readback = await page.evaluate(() => window.fixture.rangeReadback);
  assert.equal(Boolean(readback.forecast.range), !late);
}

module.exports = {
  open,
  editorQa,
  currentRangeRace,
  recommendation: {
    open: (page, url, language, dark) => open(page, url, language, dark, "recommendation"),
  },
  noPackages: {
    open: (page, url, language, dark) => open(page, url, language, dark, "no-packages"),
  },
  unavailable: {
    open: (page, url, language, dark) => open(page, url, language, dark, "unavailable"),
    targets: {
      calculation: { selector: ".calculation", properties: ["width", "font-size"] },
    },
  },
  unknown: {
    open: (page, url, language, dark) => open(page, url, language, dark, "unknown"),
    targets: { calculation: { selector: ".calculation", properties: ["width", "font-size"] } },
  },
  targets: {
    editor: { selector: ".rows", properties: ["width", "font-size"] },
    firstForecast: { selector: ".bitterness", properties: ["width", "font-size"] },
    calculation: { selector: ".calculation", properties: ["width", "font-size"] },
    range: { selector: ".current-range", properties: ["width"] },
  },
};
