const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark, large = false, precision = false) {
    const params = new URLSearchParams({
      brew: "",
      brewHopRefinement: "",
      standaloneTheme: "",
      lang: language,
    });
    if (dark) params.set("dark", "");
    if (large) params.set("large", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    const translate = (key) => page.evaluate((name) => fixture.message(name), key);
    const button = async (key) =>
      card.getByRole("button", { name: await translate(key), exact: true });
    await card.locator(".batches ha-list-item-button").click();
    const openAction = card.getByText(language === "ru" ? "Открыть варку" : "Open brew", {
      exact: true,
    });
    await openAction.waitFor({ state: "attached" });
    if (!(await openAction.isVisible())) await card.locator("#batch-tab-technology").click();
    await openAction.click();
    const panel = card.locator(".refinement");
    await panel.waitFor();
    const removed = panel.locator("ha-expansion-panel, .basis");
    assert.equal(await removed.count(), 0);
    const counts = () =>
      page.evaluate(() =>
        calls
          .filter(({ type }) =>
            /\/brews\/(get|calculate_hop_refinement|apply_hop_refinement|reset_hop_refinement)$/.test(
              type,
            ),
          )
          .map(({ type }) => type),
      );
    const verifyFormRoundTrip = async () => {
      const before = await counts();
      const measure = card.locator('ha-button[id$="-measurement:sample"]');
      await measure.click();
      await panel.waitFor({ state: "hidden" });
      await card
        .getByRole("button", { name: await translate("ui.actions.cancel"), exact: true })
        .click();
      await panel.waitFor();
      assert.deepEqual(await counts(), before);
    };
    const search = await button("brew.hop_refinement.search");
    const forecast = await translate("brew.hop_refinement.current_forecast");
    const fresh = panel.locator("#brew-hop-refinement-search .command-detail").filter({
      hasText: forecast,
    });
    await fresh.waitFor();
    assert.match(await fresh.innerText(), /25[,.]3/);
    const bounds = await fresh.evaluate((node) => {
      const row = node.closest("#brew-hop-refinement-search").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects()).every(
        (rect) =>
          rect.width > 0 &&
          rect.height > 0 &&
          rect.left >= row.left - 1 &&
          rect.right <= row.right + 1 &&
          rect.top >= row.top - 1 &&
          rect.bottom <= row.bottom + 1,
      );
    });
    assert.ok(bounds, "Current forecast fits within the search row");
    const beforeOrder = await counts();
    const originalOrder = await page.evaluate(() => fixture.hopSnapshot().commands);
    const order = () =>
      card.locator(".commands").evaluate((container) => {
        const sample = container.querySelector('ha-button[id$="-measurement:sample"]');
        const refinement = container.querySelector("#brew-hop-refinement-search");
        return refinement.compareDocumentPosition(sample);
      });
    assert.equal(await search.count(), 1);
    assert.ok((await order()) & 2, "Pinned refinement follows the measurement");
    await page.evaluate((commands) => {
      const row = commands.find(({ action_type }) => action_type === "hop_refinement");
      fixture.hopContext({ commands: [row, ...commands.filter((item) => item !== row)] });
    }, originalOrder);
    assert.ok(
      (await order()) & 4,
      "An earlier pinned command moves the refinement before the measurement",
    );
    assert.equal(await search.count(), 1);
    assert.equal(await search.isEnabled(), true);
    await page.evaluate((commands) => fixture.hopContext({ commands }), originalOrder);
    assert.ok((await order()) & 2);
    assert.deepEqual(await counts(), beforeOrder);
    const leave = await button("brew.hop_refinement.leave");
    const apply = await button("brew.hop_refinement.apply");
    const transition = card.locator(".transition").getByRole("button");
    const active = (locator) =>
      locator.evaluate((node) => node.getRootNode().activeElement === node);
    if (precision) {
      const original = await page.evaluate(() => fixture.hopSnapshot());
      const target = await translate("brew.hop_refinement.target");
      const accepted = await translate("brew.hop_refinement.accepted");
      const saved = await translate("brew.hop_refinement.saved_forecast");
      const detail = panel.locator("#brew-hop-refinement-search .command-detail");
      const values = panel.locator("dl.forecasts dd");
      const savedStatus = panel.locator(".refinement-focus > p[role=status]");
      const regional = language === "en" ? "decimal_comma" : "comma_decimal";
      const decimal = language === "en" ? "," : ".";
      for (const [value, display] of [
        [0, "0"],
        [0.04, `<0${decimal}1`],
        [0.05, `0${decimal}1`],
        [24.94, `24${decimal}9`],
      ]) {
        await page.evaluate(
          ({ original, value, regional }) => {
            fixture.setHopForecasts({ current: 0.04, proposed: 0.05 }, regional);
            fixture.hopContext(
              {
                hop_refinement: { ...original.hop_refinement, target_ibu_42: value },
                hop_correction: { forecast: { baseline_ibu: 24.94 } },
              },
              true,
            );
          },
          { original, value, regional },
        );
        await detail.getByText(`${target} · ${display}`, { exact: true }).waitFor();
        assert.equal(await savedStatus.innerText(), `${accepted} · ${saved} · 24${decimal}9`);
        await search.click();
        await apply.waitFor();
        assert.deepEqual(await values.allTextContents(), [
          `<0${decimal}1`,
          `0${decimal}1`,
          display,
        ]);
        assert.equal(await savedStatus.innerText(), `${accepted} · ${saved} · 24${decimal}9`);
        await leave.click();
        await panel.locator("dl.forecasts").waitFor({ state: "detached" });
        await detail.getByText(`${target} · ${display}`, { exact: true }).waitFor();
      }
      const before = await counts();
      await page.evaluate(() => fixture.hopContext({ hop_refinement: undefined }, true));
      await panel.waitFor({ state: "detached" });
      assert.deepEqual(await counts(), before);
      await page.evaluate((original) => {
        fixture.setHopForecasts(undefined, "language");
        fixture.hopContext(
          { hop_refinement: original.hop_refinement, hop_correction: undefined },
          true,
        );
      }, original);
      await search.waitFor();
    }
    await search.focus();
    await search.press("Enter");
    await apply.waitFor();
    await page.waitForFunction(() => {
      const root = document.querySelector("brewery-card").shadowRoot;
      return root.activeElement === root.querySelector(".proposal-card .actions ha-button");
    });
    await fresh.waitFor({ state: "detached" });
    assert.equal(await search.count(), 0);
    assert.equal(await removed.count(), 0);
    assert.equal(await panel.locator(".diagnostics").count(), 0);
    assert.deepEqual(
      await panel.locator(".forecasts dt").allTextContents(),
      await Promise.all(
        ["before", "after", "goal"].map((key) => translate(`brew.hop_refinement.${key}`)),
      ),
    );
    await verifyFormRoundTrip();
    await apply.waitFor();
    await card.locator(".expandable-section.moving").waitFor({ state: "detached" });
    await leave.evaluate((node) => node.focus({ preventScroll: true }));
    const scroll = await page.evaluate(() => window.scrollY);
    const beforeLeave = await counts();
    const beforeDoses = await page.evaluate(() => fixture.hopSnapshot().hop_refinement.rows);
    await leave.press("Enter");
    await search.waitFor();
    assert.deepEqual(await counts(), beforeLeave);
    assert.deepEqual(
      await page.evaluate(() => fixture.hopSnapshot().hop_refinement.rows),
      beforeDoses,
    );
    assert.equal(await active(search), true, "Leaving must return focus to Search");
    const { afterLeave, maxScroll } = await page.evaluate(() => ({
      afterLeave: window.scrollY,
      maxScroll: document.documentElement.scrollHeight - window.innerHeight,
    }));
    const expectedScroll = Math.min(scroll, Math.max(0, maxScroll));
    assert.ok(
      Math.abs(afterLeave - expectedScroll) <= 35,
      `Leaving changed scroll from ${scroll} to ${afterLeave}, with page limit ${maxScroll}`,
    );
    await search.press("Enter");
    await apply.waitFor();
    return {
      card,
      async checkWrites() {
        const heading = panel.locator(".refinement-focus");
        const reset = await button("brew.hop_refinement.reset");
        async function write(control, conflict = false) {
          await control.focus();
          const before = await page.evaluate(() => window.scrollY);
          await control.press("Enter");
          await page.waitForFunction(() => typeof fixture.finishHopWrite === "function");
          assert.equal(await active(heading), true);
          assert.equal(await transition.isEnabled(), true);
          await page.evaluate((conflict) => fixture.finishHopWrite(conflict), conflict);
          const after = await page.evaluate(() => ({
            top: window.scrollY,
            max: document.scrollingElement.scrollHeight - window.innerHeight,
          }));
          assert.ok(Math.abs(after.top - Math.min(before, after.max)) <= 35);
          assert.equal(await active(heading), true);
        }
        await write(apply);
        await reset.waitFor();
        await write(reset, true);
        await search.click();
        await apply.waitFor();
        assert.equal(await panel.locator(".dose-before").first().innerText(), "35");
        await leave.click();
        await write(reset);
        await reset.waitFor({ state: "detached" });
        assert.equal(
          await page.evaluate(() => fixture.hopSnapshot().hop_refinement.rows[0].grams),
          31.5,
        );
        await page.evaluate(() => fixture.noHopProposal(true));
        await search.click();
        await panel.getByText(await translate("brew.hop_refinement.reasons.unreachable")).waitFor();
        assert.equal(await apply.count(), 0);
        assert.equal(await removed.count(), 0);
        assert.equal(await panel.locator(".proposal-card").count(), 0);
        await page.evaluate(() => fixture.noHopProposal(false));
        await search.click();
        await apply.waitFor();
        await page.evaluate(() => fixture.hopContext({}, true));
        await apply.waitFor({ state: "detached" });
      },
      async checkRecovery(resetWrite = false) {
        const original = await page.evaluate(() => fixture.hopSnapshot());
        const reset = await button("brew.hop_refinement.reset");
        const check = await button("brew.hop_refinement.check");
        const stop = await button("brew.hop_refinement.stop_waiting");
        if (resetWrite) {
          await apply.click();
          await page.waitForFunction(() => typeof fixture.finishHopWrite === "function");
          await page.evaluate(() => fixture.finishHopWrite());
          await reset.waitFor();
          await search.click();
          await apply.waitFor();
          assert.match(await panel.innerText(), /24[,.]9/);
          assert.match(await panel.innerText(), /26[,.]1/);
          await leave.click();
          await page.evaluate(() =>
            fixture.hopContext(
              { hop_refinement: { ...fixture.hopSnapshot().hop_refinement, reason: "no_control" } },
              true,
            ),
          );
        }
        const before = await counts();
        await (resetWrite ? reset : apply).click();
        await page.waitForFunction(() => typeof fixture.finishHopWrite === "function");
        assert.equal(await transition.isEnabled(), true);
        await page.evaluate(() => fixture.finishHopWrite("lost"));
        await check.waitFor();
        await verifyFormRoundTrip();
        await page.evaluate(() => {
          const state = fixture.hopSnapshot();
          const deadline = new Date(Date.parse(state.observed_at) + 10).toISOString();
          fixture.hopContext({ hop_refinement: { ...state.hop_refinement, deadline } });
        });
        await search.waitFor({ state: "detached" });
        await reset.waitFor({ state: "detached" });
        assert.equal(await check.isEnabled(), true);
        assert.equal(await transition.isEnabled(), true);
        const mutation = resetWrite ? "reset" : "apply";
        assert.deepEqual((await counts()).slice(before.length), [
          `brewery/brews/${mutation}_hop_refinement`,
        ]);
        await page.evaluate(() => fixture.failHopRead());
        await check.click();
        await panel.getByText(await translate("brew.hop_refinement.check_failed")).waitFor();
        assert.equal(await stop.count(), 0);
        await check.click();
        await stop.waitFor();
        await page.evaluate(() => {
          fixture.hopConnection(false);
          fixture.hopConnection(true);
        });
        await stop.waitFor({ state: "detached" });
        await check.click();
        await stop.waitFor();
        if (resetWrite) {
          await page.evaluate(() =>
            fixture.hopContext({ hop_refinement: undefined, hop_correction: undefined }, true),
          );
          await check.waitFor({ state: "detached" });
        } else {
          await stop.click();
          await check.waitFor({ state: "detached" });
          await panel.getByText(await translate("brew.hop_refinement.abandoned")).waitFor();
        }
        assert.equal(
          (await counts()).filter((type) => type.endsWith(`/${mutation}_hop_refinement`)).length,
          1,
        );
        assert.ok(original.hop_refinement.basis.ph_source === "sample");
      },
      async check() {
        assert.equal(await panel.count(), 1);
        assert.equal(await transition.count(), 1);
        assert.equal(await transition.isEnabled(), true);
        assert.deepEqual(
          (await panel.locator(".dose-before, .dose-after").allTextContents()).map((value) =>
            value.trim().split(/\s/)[0].replace(",", "."),
          ),
          ["31.5", "35", "12.3", "12.3"],
        );
        assert.equal(await panel.locator(".dose-after.accent").count(), 1);
        const alignment = await panel
          .locator(".dose-row")
          .evaluateAll((rows) =>
            rows.map((row) =>
              [".dose-before", ".dose-after"].map(
                (selector) => row.querySelector(selector).getBoundingClientRect().right,
              ),
            ),
          );
        assert.deepEqual(alignment[0], alignment[1]);
        const bounds = await panel.evaluate((node) => {
          const card = node.getRootNode().host;
          const shell = card.getBoundingClientRect();
          const order = node.compareDocumentPosition(
            node.getRootNode().querySelector(".transition"),
          );
          const overflow = [];
          for (const element of node.querySelectorAll(
            "h3, h4, .dose-name, .secondary, .dose-values span, dt, dd, .command-label, .command-detail, ha-button",
          )) {
            for (const child of element.childNodes) {
              if (child.nodeType !== Node.TEXT_NODE || !child.textContent.trim()) continue;
              const range = document.createRange();
              range.selectNode(child);
              for (const rect of range.getClientRects()) {
                const container = (
                  element.shadowRoot?.querySelector('[part~="label"]') ?? element
                ).getBoundingClientRect();
                if (
                  rect.left < Math.max(shell.left, container.left) - 1 ||
                  rect.right > Math.min(shell.right, container.right) + 1
                )
                  overflow.push(child.textContent.trim());
              }
            }
          }
          return { width: node.scrollWidth <= node.clientWidth + 1, overflow, order };
        });
        assert.equal(bounds.width, true);
        assert.deepEqual(bounds.overflow, []);
        assert.ok(bounds.order & 4, "Refinement precedes the transition");
      },
    };
  },
  targets: {
    section: { selector: ".refinement", properties: ["width", "font-size"] },
    doses: { selector: ".refinement .dose-list", properties: ["width", "font-size"] },
  },
};
