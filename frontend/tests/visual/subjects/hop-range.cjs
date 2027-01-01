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
          await result.getByText(/0\/\?/).filter({ visible: true }).waitFor();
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
        const range = card.getByRole("button", {
          name: ru ? "Рассчитать диапазон IBU" : "Calculate IBU range",
        });
        assert.equal(await range.count(), 0);
        assert.deepEqual(await calls(), ["preview_hop_calculation", "search_hop_calculation"]);
        const draft = await page.evaluate(() => window.fixture.hopCalculation.draft);
        assert.deepEqual(
          draft.additions.map(({ grams }) => grams),
          noPackages ? [16, 12] : [20, 15],
        );
        if (noPackages) {
          assert.deepEqual(draft.packages, {});
          const dose = card
            .locator(".editor .dose")
            .first()
            .getByRole("textbox", {
              name: ru ? "Навеска" : "Dose",
              exact: true,
            });
          await dose.fill(ru ? "16,000001" : "16.000001");
          await result.locator(".dose-comparison").waitFor({ state: "attached" });
          assert.deepEqual(
            await result
              .locator(".dose-comparison tbody tr")
              .first()
              .locator("td > span:last-child")
              .evaluateAll((cells) => cells.map((cell) => cell.textContent.trim())),
            Array(2).fill(ru ? "16 г" : "16 g"),
          );
          await dose.fill("16");
          await result.locator(".dose-comparison").waitFor({ state: "detached" });
        }
      },
    };
  }
  const range = card.getByRole("button", {
    name: ru ? "Рассчитать диапазон IBU" : "Calculate IBU range",
  });
  const search = card.getByRole("button", {
    name: ru ? "Подобрать навески" : "Find hop doses",
  });
  const apply = card.getByRole("button", {
    name: ru ? "Применить навески" : "Apply doses",
  });
  const basis = card.locator(".calculation ha-expansion-panel");
  await basis.getByText(/smph-1/).waitFor({ state: "attached" });
  if (mode === "recommendation") {
    await card.locator(".editor .dose .decimal input").nth(1).fill("18");
    await page.waitForFunction(
      () => window.fixture.hopCalculation?.draft.additions[1].grams === 18,
    );
  }
  if (mode === "recommendation" || unknown) {
    await search.click();
    const searchResult = await page.waitForFunction(
      () => window.fixture.hopCalculation?.comparison_id === "search-comparison",
    );
    await searchResult.dispose();
  }
  if (mode === "recommendation") {
    const proposal = card.locator(".recommendation");
    const save = card.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true });
    const check = async () => {
      await card.evaluate((node) => {
        document.documentElement.style.fontSize = node.style.fontSize = "28px";
        node.style.setProperty("--ha-font-size-m", "28px");
      });
      await apply.waitFor();
      assert.equal(await proposal.getByRole("button").count(), 1);
      const geometry = await proposal.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const lines = [...node.querySelectorAll("p, li, ha-button")];
        return {
          font: getComputedStyle(node.querySelector("p")).fontSize,
          fits: lines.every((line) => {
            const rect = line.getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(line);
            return (
              rect.width > 0 &&
              rect.left >= bounds.left - 1 &&
              rect.right <= bounds.right + 1 &&
              [...text.getClientRects()].every(
                (part) => part.left >= rect.left - 1 && part.right <= rect.right + 1,
              )
            );
          }),
          ordered: [...node.children].every(
            (child, index, siblings) =>
              !index ||
              child.getBoundingClientRect().top >=
                siblings[index - 1].getBoundingClientRect().bottom - 1,
          ),
        };
      });
      assert.deepEqual(geometry, { font: "28px", fits: true, ordered: true });
      const calls = () =>
        page.evaluate(() =>
          window.calls.filter(({ type }) =>
            /\/(?:preview_hop_calculation|search_hop_calculation|save_hop_plan)$/.test(type),
          ),
        );
      assert.equal(
        (await calls()).filter(({ type }) => type.endsWith("/search_hop_calculation")).length,
        1,
      );
      assert.equal(
        (await calls()).some(({ type }) => type.endsWith("/save_hop_plan")),
        false,
      );
      const rangeCount = () =>
        window.calls.filter(({ type }) => type.endsWith("/calculate_current_hop_range")).length;
      const beforeApply = await page.evaluate(rangeCount);
      await apply.click();
      await proposal.waitFor({ state: "detached" });
      assert.equal(
        await card
          .locator(".forecast-heading")
          .evaluate((node) => node.getRootNode().activeElement === node),
        true,
      );
      await page.waitForFunction(
        () => window.fixture.hopCalculation?.draft.additions[0].grams === 31.8,
      );
      assert.equal(
        (await calls()).some(({ type }) => type.endsWith("/save_hop_plan")),
        false,
      );
      await page.waitForFunction(
        (count) =>
          window.calls.filter(({ type }) => type.endsWith("/calculate_current_hop_range"))
            .length ===
          count + 1,
        beforeApply,
      );
      await page.evaluate(() => window.fixture.finishRange());
      await card.locator(".current-range").waitFor();
      await save.click();
      await edit.waitFor();
      const writes = (await calls()).filter(({ type }) => type.endsWith("/save_hop_plan"));
      assert.deepEqual(
        writes.map(({ additions }) => additions.map(({ grams }) => grams)),
        [[31.8, 18]],
      );
      await edit.click();
      const fields = card.locator(".editor .dose .decimal input");
      const doses = await fields.evaluateAll((nodes) => nodes.map((node) => node.value));
      assert.deepEqual(doses, [ru ? "31,8" : "31.8", "18"]);
      await fields.nth(1).fill("11");
      await card.getByRole("button", { name: ru ? "Отмена" : "Cancel", exact: true }).click();
      await edit.waitFor();
      assert.equal((await calls()).filter(({ type }) => type.endsWith("/save_hop_plan")).length, 1);
      await edit.click();
      assert.deepEqual(await fields.evaluateAll((nodes) => nodes.map((node) => node.value)), [
        ru ? "31,8" : "31.8",
        "18",
      ]);
    };
    return { card, check };
  }
  if (unknown) {
    await apply.waitFor();
    assert.equal(await range.count(), 0);
    const result = await page.evaluate(() => window.fixture.hopCalculation);
    const first = result.draft.additions[0];
    assert.equal(first.grams, 31.5);
    assert.equal("aging" in result.draft.packages[first.package_id], false);
    assert.equal("confirmation_id" in result, false);
    assert.equal(result.target.ibu_42, 36.1);
    assert.equal(result.label.scenario_forecast.ibu_42, 36.1);
    for (const forecast of [result.original, result.current, result.label.forecast]) {
      assert.deepEqual(forecast, { status: "missing_input" });
    }
    const display = card.locator(".calculation");
    const fmt = ru ? "36,1 IBU" : "36.1 IBU";
    assert.deepEqual(await display.locator(".bitterness strong").allTextContents(), [fmt, "—"]);
    assert.equal(await display.locator(".dose-comparison td.aged").count(), 0);
    await display
      .getByText(
        ru ? "Нужен год урожая или дата упаковки." : "Harvest year or a packing date is needed.",
        { exact: true },
      )
      .filter({ visible: true })
      .waitFor();
    await display.locator(".forecast-heading").scrollIntoViewIfNeeded();
    return {
      card,
      check: async () => {
        assert.ok(
          await display
            .locator(".dose-comparison")
            .evaluate((node) => node.scrollWidth <= node.clientWidth),
        );
        await apply.click();
        await page.waitForFunction(
          () => window.fixture.hopCalculation.draft.additions[0].grams === 35,
        );
        await card.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true }).click();
        await edit.waitFor();
        const writes = await page.evaluate(() =>
          window.calls.filter(({ type }) => type.endsWith("/save_hop_plan")),
        );
        assert.equal(writes.length, 1);
        assert.equal("confirmation_id" in writes[0], false);
        assert.deepEqual(
          writes[0].additions.map(({ grams }) => grams),
          [35, 15],
        );
      },
    };
  }
  const result = card
    .getByText(ru ? /По сценариям сырья:.*3\/27/ : /Raw material scenarios:.*3\/27/)
    .filter({ visible: true });
  const expandedCalls = () =>
    page.evaluate(
      () =>
        window.calls.filter((call) => call.type.endsWith("/calculate_current_hop_range")).length,
    );
  const fore = card.locator(".forecasts");
  const heading = basis.locator("[part=summary]");
  const countPreviews = () =>
    page.evaluate(
      () => window.calls.filter(({ type }) => type.endsWith("/preview_hop_calculation")).length,
    );
  const initialPreviews = await countPreviews();
  assert.equal(initialPreviews, 1);
  assert.equal(await expandedCalls(), 0);
  await card.locator(".calculation[aria-busy=true]").waitFor();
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
    assert.deepEqual(before.disabled, [!forecastVisible && pending, pending]);
    for (const snapshot of state) assert.deepEqual(snapshot, before);
    for (const handle of handles) await handle?.dispose();
  }
  await stableChurn(true, true);
  await page.evaluate(() => window.fixture.finishRange());
  await result.waitFor();
  assert.equal(await card.getByText(ru ? /Условный диапазон:/ : /Conditional range:/).count(), 0);
  assert.equal(await expandedCalls(), 1);
  assert.ok(await fore.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await stableChurn(false, true);
  assert.equal(await countPreviews(), initialPreviews);
  await result.waitFor();

  const expectedPackages = [
    {
      id: "e2f765c2-8732-44c8-be52-70738d619bb1",
      name: "Magnum · Northern growing region with a long package description",
      purchase: { precision: "day", value: "2026-11-15", source: "reported" },
      evaluated: "2026-12-01",
      factor: 0.9773345336599928,
      displayPurchase: ru ? "15.11.2026" : "11/15/2026",
      displayDay: ru ? "01.12.2026" : "12/01/2026",
      displayFactor: ru ? "0,9773" : "0.9773",
      grams: 31.5,
      adjust: true,
    },
    {
      id: "4ea490ce-d719-4965-960c-4c811d8fbb03",
      name: "East Kent Golding · Long English retail label for the aroma addition",
      purchase: { precision: "day", value: "2026-11-15", source: "reported" },
      evaluated: "2026-12-02",
      factor: 0.9803940892907503,
      displayPurchase: ru ? "15.11.2026" : "11/15/2026",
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
      const redesigned = await row.locator(".dose-fields").count();
      const evaluated = redesigned
        ? card
            .locator(".calculation ha-expansion-panel > section")
            .filter({ hasText: expected.name })
        : row.locator(".package > small").nth(1);
      assert.equal(await row.locator(".package-name").innerText(), expected.name);
      assert.equal((await assigned.innerText()).includes(expected.displayPurchase), !redesigned);
      if (redesigned) {
        await evaluated
          .locator("li")
          .filter({ hasText: expected.displayDay })
          .waitFor({ state: "attached" });
        assert.ok((await evaluated.textContent()).includes(expected.displayPurchase));
      }
      assert.ok((await evaluated.textContent()).includes(expected.displayDay));
      assert.ok((await evaluated.textContent()).includes(`F ${expected.displayFactor}`));
      if (redesigned) {
        assert.equal(await row.locator("ha-input[appearance=outlined]").count(), 0);
        const decimal = row.locator(".decimal");
        const material = decimal.locator("ha-input");
        if (await material.count()) {
          assert.equal(await material.getAttribute("appearance"), "material");
          assert.ok((await material.boundingBox()).height >= 44);
        } else {
          assert.equal(await decimal.locator("input").count(), 1);
          assert.ok((await decimal.boundingBox()).height >= 44);
        }
        assert.equal(await row.locator(".variety-field").count(), 0);
      }
      assert.ok(!(await row.innerText()).includes(expected.id));
      assert.ok(await row.evaluate((node) => node.scrollWidth <= node.clientWidth));
    }
  }
  await checkRows();

  async function save() {
    const summary = card.locator(".hop-summary");
    const focusReturned = () => edit.and(card.locator(":focus-within")).waitFor();
    await card.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true }).click();
    await focusReturned();
    await summary.getByText(ru ? "Горечь на 42-е сутки" : "Day-42 bitterness").waitFor();
    const beforeViewing = await page.evaluate(() => window.calls.length);
    assert.deepEqual(
      await summary.locator(".summary-bitterness strong").allTextContents(),
      ru ? ["22,8 IBU", "36,1 IBU"] : ["22.8 IBU", "36.1 IBU"],
    );
    assert.equal(await summary.locator(".summary-line strong").count(), 4);
    assert.deepEqual(
      await summary
        .locator(".summary-line > div:first-child > small:first-of-type")
        .allTextContents(),
      ru
        ? ["За 60 мин до конца", "За 10 мин до конца · Длительность: 120 мин"]
        : ["60 min before the end", "10 min before the end · Duration: 120 min"],
    );
    assert.match(await summary.locator(".summary-line").nth(1).innerText(), /20 [гg]/);
    assert.match(
      await summary.locator(".legend").innerText(),
      ru ? /за диапазоном/ : /outside range/,
    );
    const expansion = summary.locator("ha-expansion-panel [part=summary]");
    await expansion.focus();
    await expansion.press("Enter");
    await expansion.and(summary.locator('[aria-expanded="true"]')).waitFor();
    await page.evaluate(() => window.fixture.updateHopHass(5));
    assert.ok(
      await expansion.evaluate(
        (node) =>
          node.getRootNode().activeElement === node &&
          node.getAttribute("aria-expanded") === "true",
      ),
    );
    for (const expected of expectedPackages) {
      const row = summary.locator("ha-expansion-panel p").filter({ hasText: expected.name });
      await row.waitFor();
      assert.match(await row.innerText(), new RegExp(expected.displayDay.replaceAll(".", "\\.")));
      assert.ok((await row.innerText()).includes(`F ${expected.displayFactor}`));
    }
    const geometry = await summary.evaluate((node) => {
      const rowRect = (target) => target.getBoundingClientRect();
      const within = [node, ...node.querySelectorAll(".summary-line, .range-result")].every(
        (element) => element.scrollWidth <= element.clientWidth,
      );
      const rows = [...node.querySelectorAll(".summary-line")]
        .map((row) => {
          const [left, right] = row.children;
          if (!right) return null;
          const name = left.querySelector("strong");
          const timing = left.querySelector("small");
          const lines = (element) => {
            if (!element) return 0;
            const range = document.createRange();
            range.selectNodeContents(element);
            return range.getClientRects().length;
          };
          return {
            separated: rowRect(left).right <= rowRect(right).left,
            rightAligned:
              getComputedStyle(right).textAlign === "end" &&
              Math.abs(rowRect(right).right - rowRect(row).right) < 1,
            nameBeforeTiming: !timing || rowRect(name).bottom <= rowRect(timing).top,
            nameLines: lines(name),
            timingLines: lines(timing),
          };
        })
        .filter(Boolean);
      const scale = rowRect(node.querySelector(".scale"));
      const marker = rowRect(node.querySelector(".mark.forecast"));
      return {
        within,
        rows,
        atUpperBound: Math.abs((marker.left + marker.right) / 2 - scale.right) < 1,
        outsideTargetAbsent: !node.querySelector(".mark.target"),
      };
    });
    assert.ok(geometry.within);
    assert.ok(
      geometry.rows.every(
        ({ separated, rightAligned, nameBeforeTiming }) =>
          separated && rightAligned && nameBeforeTiming,
      ),
    );
    if (page.viewportSize().width <= 384) {
      assert.ok(geometry.rows.some(({ nameLines }) => nameLines > 1));
      assert.ok(geometry.rows.some(({ timingLines }) => timingLines > 1));
    }
    assert.ok(geometry.atUpperBound && geometry.outsideTargetAbsent);
    assert.equal(await page.evaluate(() => window.calls.length), beforeViewing);
    const { forecast, packages, additions } = await page.evaluate(
      () => window.fixture.rangeReadback,
    );
    assert.deepEqual(forecast.range, {
      lower_ibu: 21.3,
      upper_ibu: 22.8,
      coverage: "3/27",
      reason: "budget",
    });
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
    await card.locator("#batch-tab-overview").click();
    const acceptedRange = card.locator("#batch-panel-overview .range-result");
    await acceptedRange.waitFor();
    assert.match(await acceptedRange.innerText(), ru ? /Неполный охват/ : /Partial coverage/);
    assert.equal(await expandedCalls(), 1);

    await card.locator("#batch-tab-technology").click();
    await edit.click();
    await checkRows();
    await heading.and(card.locator('[aria-expanded="false"]')).waitFor();
    await heading.press("Enter");
    await heading.and(card.locator('[aria-expanded="true"]')).waitFor();
    await basis.getByText(/smph-1/).waitFor();
    const previews = await countPreviews();
    const adjustment = card.locator(".editor .dose").first().locator("ha-checkbox");
    await adjustment.evaluate((node) => {
      node.checked = false;
      node.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await heading.focus();
    await page.waitForFunction(() => Boolean(window.fixture.finishBasisPreview));
    await basis.getByText(/smph-1/).waitFor({ state: "detached" });
    assert.equal(
      await heading.evaluate(
        (node) => node.isConnected && node.getRootNode().activeElement === node,
      ),
      true,
    );
    await stableChurn(true, false);
    await page.evaluate(() => window.fixture.finishBasisPreview());
    await basis.getByText(/smph-refresh/).waitFor();
    assert.equal(await heading.getAttribute("aria-expanded"), "true");
    assert.equal(
      await heading.evaluate(
        (node) => node.isConnected && node.getRootNode().activeElement === node,
      ),
      true,
    );
    assert.equal(await countPreviews(), previews + 1);
    await page.waitForFunction(
      () =>
        window.calls.filter(({ type }) => type.endsWith("/calculate_current_hop_range")).length ===
        2,
    );
    await page.evaluate(() => window.fixture.finishRange());
    if (page.viewportSize().width === 384 && !ru) {
      // Keep the successful result and disclosure across the old timeout boundary.
      await page.clock.install();
      await search.click();
      await card.locator(".calculation[aria-busy=false]").waitFor();
      const panel = await basis.elementHandle();
      const summary = await heading.elementHandle();
      await heading.focus();
      assert.equal(
        await summary.evaluate((node) => node.getRootNode().activeElement === node),
        true,
      );
      const heavyCalls = () =>
        page.evaluate(
          () =>
            window.calls.filter(({ type }) => /(?:search|range)_hop_calculation$/.test(type))
              .length,
        );
      const before = await heavyCalls();
      const agingFacts = await basis.locator("section").allTextContents();
      assert.match(agingFacts[0], /Magnum.*0\.9773/s);
      assert.match(agingFacts[1], /East Kent Golding.*0\.9804/s);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
      await page.clock.runFor(15_001);
      await page.clock.resume();
      await basis.getByText(/smph-refresh/).waitFor();
      assert.deepEqual(await basis.locator("section").allTextContents(), agingFacts);
      assert.equal(await heading.getAttribute("aria-expanded"), "true");
      assert.equal(
        await summary.evaluate((node) => node.getRootNode().activeElement === node),
        true,
      );
      assert.equal(await heavyCalls(), before);
      assert.equal(await countPreviews(), previews + 1);
      await search.click();
      await basis.getByText(/smph-refresh/).waitFor();
      assert.equal(await panel.evaluate((node) => node.isConnected), true);
      assert.equal(
        await summary.evaluate(
          (node) => node.isConnected && node.getAttribute("aria-expanded") === "true",
        ),
        true,
      );
      assert.equal(await heavyCalls(), before + 1);
      await panel.dispose();
      await summary.dispose();
    }
    const beforeCancel = await page.evaluate(() => window.calls.length);
    await card.getByRole("button", { name: ru ? "Отмена" : "Cancel", exact: true }).click();
    await focusReturned();
    assert.equal(await page.evaluate(() => window.calls.length), beforeCancel);
  }

  async function check() {
    await result.waitFor();
    for (const locator of [fore, card.locator(".dose-comparison"), card.locator(".bitterness")]) {
      assert.ok(await locator.evaluate((node) => node.scrollWidth <= node.clientWidth));
    }
    const rows = card.locator(".dose-comparison tbody tr");
    assert.equal(await rows.count(), 2);
    await rows.evaluateAll((elements) => {
      for (const row of elements) {
        const cells = [...row.cells].slice(1);
        const narrow = getComputedStyle(row).display === "grid";
        for (const cell of cells) {
          const label = cell.firstElementChild.getBoundingClientRect();
          const mass = cell.lastElementChild.getBoundingClientRect();
          if (narrow && (label.right > mass.left || Math.abs(label.top - mass.top) > 1))
            throw Error("Mobile dose label and mass do not line up");
          if (
            narrow &&
            Math.abs(mass.right - cells[0].lastElementChild.getBoundingClientRect().right) > 1
          )
            throw Error("Mobile doses have different right edges");
        }
        if (!narrow && cells.some((cell) => cell.offsetTop !== cells[0].offsetTop))
          throw Error("Desktop doses are not on the same row");
      }
    });
    const unit = ru ? "г" : "g";
    const cells = await rows.evaluateAll((elements) =>
      elements.map((row) =>
        [...row.cells].slice(1).map((cell) => cell.lastElementChild.firstChild.textContent.trim()),
      ),
    );
    assert.deepEqual(cells, [
      [`20 ${unit}`, `${ru ? "31,5" : "31.5"} ${unit}`],
      Array(2).fill(`15 ${unit}`),
    ]);
    await rows
      .nth(1)
      .getByText(ru ? "Вне группы коррекции" : "Outside the adjustment group")
      .waitFor();
    assert.match(await rows.nth(0).locator("th").innerText(), /60/);
    assert.match(await rows.nth(1).locator("th").innerText(), /10/);

    const viewport = page.viewportSize();
    if (viewport.width !== 384 || ru) return;
    const table = await rows.nth(0).elementHandle();
    const disclosure = await heading.elementHandle();
    const readResizeState = () =>
      page.evaluate(
        ([row, head]) => {
          let scroll = head.getRootNode().host;
          while (scroll && getComputedStyle(scroll).overflowY !== "auto") {
            scroll = scroll.parentElement ?? scroll.getRootNode().host;
          }
          return {
            connected: row.isConnected && head.isConnected,
            focus: head.getRootNode().activeElement === head,
            expanded: head.getAttribute("aria-expanded"),
            display: getComputedStyle(row).display,
            scroll: scroll.scrollTop,
          };
        },
        [table, disclosure],
      );
    await disclosure.evaluate((node) => {
      let scroll = node.getRootNode().host;
      while (getComputedStyle(scroll).overflowY !== "auto") {
        scroll = scroll.parentElement ?? scroll.getRootNode().host;
      }
      scroll.scrollTop = 100;
      node.focus({ preventScroll: true });
    });
    const before = await readResizeState();
    assert.deepEqual(before, {
      connected: true,
      focus: true,
      expanded: "true",
      display: "grid",
      scroll: 100,
    });
    await page.setViewportSize({ ...viewport, width: 792 });
    await page.waitForFunction((node) => getComputedStyle(node).display === "table-row", table);
    assert.deepEqual(await readResizeState(), { ...before, display: "table-row" });
    await page.setViewportSize(viewport);
    await page.waitForFunction((node) => getComputedStyle(node).display === "grid", table);
    assert.deepEqual(await readResizeState(), before);
    await table.dispose();
    await disclosure.dispose();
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
      assert.equal(await rows.locator("ha-input[appearance=material]").count(), 3);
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
      if (layout[1].x > layout[0].x) {
        assert.equal(layout[0].top, layout[1].top);
        assert.equal(layout[0].bottom, layout[1].bottom, JSON.stringify(layout));
      } else {
        assert.ok(layout[1].top >= layout[0].bottom);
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
    assert.match(await result.innerText(), /3\/27/);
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
    forecasts: { selector: ".forecasts", properties: ["width", "grid-template-columns"] },
  },
};
