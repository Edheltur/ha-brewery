const assert = require("node:assert/strict");
const checkWorkLayout = require("./carbonation-work-layout.cjs");

module.exports = {
  async open(page, url, language, dark, enlarged = false) {
    const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
    if (enlarged) params.set("primingPrecision", "");
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    if (enlarged)
      await card.evaluate((node) => {
        document.documentElement.style.fontSize = node.style.fontSize = "20px";
        node.style.setProperty("--ha-font-size-m", "20px");
      });
    await card.locator(".batches ha-list-item-button").first().click();
    await card.locator("#batch-tab-carbonation").click();
    const editor = card.locator("fieldset.carbonation");
    const messages = await page.evaluate(() =>
      Object.fromEntries(
        ["new", "priming", "priming_source_at", "priming_effective_temperature"].map((key) => [
          key,
          fixture.message(`carbonation.${key}`),
        ]),
      ),
    );
    await editor.getByRole("button", { name: messages.new, exact: true }).click();
    const method = editor.locator("ha-list-item-button").filter({
      has: page.locator('[slot="headline"]').getByText(messages.priming, { exact: true }),
    });
    assert.equal(
      await method.locator("ha-icon[slot=start]").evaluate((node) => node.icon),
      "mdi:bottle-soda-classic-outline",
    );
    await method.click();
    await editor.locator("form").waitFor();
    await page.evaluate(() => registerPrimingControls());

    async function choose(name, value) {
      const selector = editor
        .locator(".fields > ha-selector")
        .nth(["primer", "fermentation", "source"].indexOf(name));
      const control = selector.locator("ha-select");
      await control.locator("ha-picker-field").getByRole("button").click();
      const label = await control.evaluate(
        (node, value) => node.options.find((item) => item.value === value).label,
        value,
      );
      const item = control.locator("ha-dropdown-item").getByText(label, { exact: true });
      await item.click();
      await item.waitFor({ state: "hidden" });
    }
    await choose("primer", "dextrose_monohydrate");
    await choose("source", "atmospheric");
    await editor.getByLabel(language === "ru" ? "Объём" : "Volume", { exact: true }).fill("15");
    await editor.getByLabel(language === "ru" ? "Цель" : "Target", { exact: true }).fill("2.4");
    const evidence = editor.getByLabel(messages.priming_source_at, { exact: true });
    if (enlarged) {
      await evidence.fill("2026-10-25T04:05:17");
      const sourceError = editor.getByRole("alert").filter({ hasText: "2026-10-25 04:05:00" });
      await sourceError.waitFor();
      assert.equal(await evidence.getAttribute("aria-invalid"), "true");
      assert.equal(
        await evidence.getAttribute("aria-describedby"),
        await sourceError.getAttribute("id"),
      );
      const start = await page.evaluate(() => fixture.message("carbonation.start"));
      assert.ok(await editor.getByRole("button", { name: start, exact: true }).isDisabled());
    }
    await evidence.fill("2026-01-01T10:00");
    await editor.getByLabel(messages.priming_effective_temperature, { exact: true }).fill("20");
    const label = (name) => page.evaluate((name) => fixture.message("carbonation." + name), name);
    const line = async (name, value, within = editor) =>
      within.locator("p").getByText((await label(name)) + " · " + value, { exact: true });
    const metric = async (name, value) =>
      editor
        .locator(".metric-card")
        .filter({
          has: page.locator("dt").getByText(await label(name), { exact: true }),
        })
        .locator("dd")
        .first()
        .filter({ hasText: value });
    const action = async (name) =>
      editor.getByRole("button", { name: await label(name), exact: true });
    const ru = language === "ru";
    const small = (ru ? "< 0,1" : "< 0.1") + " vols";
    const less = await label("priming_below_step");
    if (enlarged) {
      await (
        await line(
          "priming_residual",
          (await label("atmospheric")) + " · " + small,
          editor.locator("form"),
        )
      ).waitFor();
      const limited = await label("priming_limited");
      const source = await label("atmospheric");
      await editor.locator("form p").getByText(limited, { exact: true }).waitFor();
      const expected = {
        started_at: "2026-10-25T04:05:00+02:00",
        volume_l: 15,
        target_vols: 2.4,
        priming: {
          primer: "dextrose_monohydrate",
          source: "atmospheric",
          fermentation: "unknown",
          source_at: "2026-01-01T10:00:00+02:00",
          temperature_c: 20,
        },
      };
      assert.deepEqual(
        await page.evaluate(() =>
          JSON.parse(
            JSON.stringify(
              calls.findLast(({ type }) => type === "brewery/carbonation/priming_preview"),
            ),
          ),
        ),
        { type: "brewery/carbonation/priming_preview", ...expected },
      );
      await editor.locator("form [role=status]").getByText(less, { exact: false }).waitFor();
      const bottle = editor.getByRole("textbox", {
        name: await label("priming_bottle_volume"),
        exact: true,
      });
      const localCalls = await page.evaluate(() => calls.length);
      assert.equal(await bottle.inputValue(), "");
      for (const preset of ["0.33", "0.5", "0.75", "1", "0.45"]) {
        const value = ru ? preset.replace(".", ",") : preset;
        await editor
          .getByRole("button", {
            name: `${value} ${ru ? "л" : "L"}`,
            exact: true,
          })
          .click();
        assert.equal(await bottle.inputValue(), value);
      }
      const dose = editor.locator(".bottle [aria-live=polite]");
      await dose.getByText(await label("priming_bottle_small"), { exact: false }).waitFor();
      await bottle.fill(ru ? "16,1" : "16.1");
      await dose.getByText(await label("priming_bottle_oversize"), { exact: true }).waitFor();
      await bottle.fill("");
      await dose.getByText(await label("priming_bottle_oversize"), { exact: true }).waitFor({
        state: "hidden",
      });
      const bottleLayout = await editor.locator(".bottle").evaluate((node) => ({
        focus: node.matches(":focus-within"),
        fits: node.scrollWidth <= node.clientWidth + 1,
      }));
      assert.deepEqual(bottleLayout, { focus: true, fits: true });
      assert.equal(await page.evaluate(() => calls.length), localCalls);
      const save = await action("start");
      const size = await save.boundingBox();
      assert.ok(size.width >= 24 && size.height >= 24);
      if (ru) await page.evaluate(() => fixture.loseNextCarbonationStartAck());
      await save.click();
      if (ru) {
        const retry = card.getByRole("button", { name: await label("retry"), exact: true });
        await retry.waitFor();
        assert.ok(await save.isDisabled());
        await retry.click();
      }
      await editor.locator("form").waitFor({ state: "hidden" });
      await (await metric("priming_added", await label("unknown"))).waitFor();
      const startedId = await page.evaluate(() => fixture.carbonationWrites[0].session_id);
      await page.goBack();
      await editor.locator(`[data-session-id="${startedId}"]`).waitFor();
      await page.goForward();
      await (await metric("priming_added", await label("unknown"))).waitFor();
      assert.equal(await page.evaluate(() => fixture.carbonationWrites.length), 1);
      const width = page.viewportSize().width - 24;
      if ([320, 360].includes(width)) {
        const preset = editor.getByRole("button", { name: ru ? "0,45 л" : "0.45 L", exact: true });
        await preset.click();
        const workDose = editor.locator(".working-metrics .bottle [aria-live=polite]");
        await workDose.getByText(await label("priming_bottle_small"), { exact: false }).waitFor();
        await checkWorkLayout(editor, width, [
          ".working-metrics dt",
          ".working-metrics dd",
          ".working-metrics .bottle ha-button",
          ".working-metrics .bottle ha-input",
          ".working-metrics .bottle [aria-live=polite]",
          ".transitions ha-button",
        ]);
      }
      await (await action("process_confirm_primer")).click();
      const confirmation = editor.getByRole("textbox", {
        name: await label("priming_added"),
        exact: true,
      });
      await confirmation.and(editor.locator(":focus")).waitFor();
      assert.ok(await confirmation.evaluate((node) => node.getRootNode().activeElement === node));
      await confirmation.fill("17");
      assert.ok(await confirmation.evaluate((node) => node.getRootNode().activeElement === node));
      await (await action("cancel")).click();
      await confirmation.waitFor({ state: "hidden" });
      assert.ok(
        await (
          await action("process_confirm_primer")
        ).evaluate((node) => node.getRootNode().activeElement === node),
      );
      assert.equal(await page.evaluate(() => fixture.carbonationWrites.length), 1);
      await (await action("process_confirm_primer")).click();
      assert.equal(await confirmation.inputValue(), "");
      await confirmation.fill("0");
      await (await action("process_confirm_primer")).click();
      await (await metric("priming_added", ru ? "0 г" : "0 g")).waitFor();
      await (await action("process_check")).click();
      await (await action("process_continue_conditioning")).click();
      await (await action("process_check")).click();
      await (await action("process_finish")).click();
      const menu = editor.locator(".more-actions");
      await menu.locator("ha-icon-button").click();
      await menu
        .locator("ha-dropdown-item")
        .getByText(await label("note"), { exact: true })
        .click();
      const note = editor.getByRole("textbox", { name: await label("note"), exact: true });
      await note.fill("Ready");
      await (await action("save")).click();
      await editor.getByText("Ready", { exact: true }).waitFor();
      const sessionId = await page.evaluate(() => fixture.carbonationWrites[0].session_id);
      const readsBefore = await page.evaluate(
        () =>
          calls.filter(
            ({ type, batch_id }) => type === "brewery/carbonation/get" && batch_id === "batch-1",
          ).length,
      );
      const sessionRow = editor.locator(`[data-session-id="${sessionId}"]`);
      await card.locator(".navigation ha-button").first().click();
      await sessionRow.waitFor();
      await card.locator(".navigation ha-button").first().click();
      await card.locator(".batches ha-list-item-button").first().click();
      await card.locator("#batch-tab-carbonation").click();
      await sessionRow.click();
      assert.ok(
        (await page.evaluate(
          () =>
            calls.filter(
              ({ type, batch_id }) => type === "brewery/carbonation/get" && batch_id === "batch-1",
            ).length,
        )) > readsBefore,
      );
      await (await action("priming_correct_mass")).click();
      const amount = editor.getByLabel(await label("priming_added"), { exact: true });
      assert.equal(await amount.inputValue(), "0");
      await amount.fill("123.456789");
      await (await action("save")).click();
      await (await metric("priming_added", ru ? "123,5 г" : "123.5 g")).waitFor();
      await (await action("priming_correct_mass")).click();
      assert.equal(await amount.inputValue(), "123.456789");
      await (await action("cancel")).click();
      const writes = await page.evaluate(() => fixture.carbonationWrites);
      const [start, confirm, ...tail] = writes;
      const correction = tail.pop();
      const noteEdit = tail.pop();
      const transitions = [start, confirm, ...tail];
      assert.deepEqual(
        writes.map(({ expected_revision }) => expected_revision),
        [5, 6, 7, 8, 9, 10, 11, 12],
      );
      assert.deepEqual(
        transitions.map(({ command }) => command),
        ["start_priming", "confirm_primer", "check", "continue_conditioning", "check", "finish"],
      );
      for (const [index, request] of transitions.entries()) {
        assert.equal(request.type, "brewery/carbonation/execute");
        assert.equal(request.session_id, sessionId);
        assert.equal(request.confirm_skips, false);
        assert.ok(request.payload.entry_id);
        assert.equal(request.payload.from_entry_id, transitions[index - 1]?.payload.entry_id);
      }
      const { id, method, ...settings } = start.payload.session;
      assert.equal(id, sessionId);
      assert.equal(method, "priming");
      assert.deepEqual(settings, expected);
      assert.equal(confirm.payload.actual_mass_g, 0);
      assert.equal(tail.at(-1).payload.note, undefined);
      assert.equal(noteEdit.type, "brewery/carbonation/save");
      assert.deepEqual(noteEdit.session.final_measurements, { note: "Ready" });
      assert.equal(noteEdit.session.priming.actual_mass_g, 0);
      assert.equal(correction.type, "brewery/carbonation/save");
      const saved = correction.session;
      assert.equal(saved.priming.actual_mass_g, 123.456789);
      assert.equal(saved.priming.calculation.mass_g, 0.6);
      assert.deepEqual(saved.final_measurements, { note: "Ready" });
      assert.deepEqual(
        saved.process_execution.entries.map(({ id }) => id),
        transitions.map(({ payload }) => payload.entry_id),
      );
      assert.equal(saved.process_execution.entries[1].at, "2026-10-25T02:06:00.000Z");
      assert.equal(saved.ended_at, "2026-10-25T02:10:00.000Z");
      for (const key of ["facts", "spunding_assignments", "temperature_assignments"])
        assert.equal(saved[key], undefined);
      const basis = editor.locator("ha-expansion-panel").filter({ hasText: "priming-v1" });
      await basis.getByRole("button", { name: await label("priming_basis"), exact: true }).click();
      const evidenceTime = await page.evaluate(
        ({ language, timestamp }) =>
          new Intl.DateTimeFormat(language, {
            year: "numeric",
            month: "long",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            timeZone: "Europe/Riga",
          }).format(new Date(timestamp)),
        { language, timestamp: expected.priming.source_at },
      );
      await basis
        .locator("p")
        .getByText(source + " · " + evidenceTime, { exact: true })
        .waitFor();
      await basis.locator("p").getByText("20 °C", { exact: true }).waitFor();
      await basis.locator("p").getByText(limited, { exact: true }).waitFor();
      await (await metric("priming_residual", small)).waitFor();
      await basis.getByText(ru ? /4,433 g\/\(L·vol\)/ : /4\.433 g\/\(L·vol\)/).waitFor();
      await (await metric("priming_dose", less)).waitFor();
    } else {
      await editor.getByText(ru ? /0,8 vols/ : /0\.8 vols/).waitFor();
      await editor.getByText(ru ? /104 г/ : /104 g/).waitFor();
    }
    async function check() {
      if (enlarged) {
        const mass = await metric("priming_added", ru ? "123,5 г" : "123.5 g");
        assert.ok(
          await mass.evaluate(
            (node) =>
              parseFloat(getComputedStyle(node).fontSize) >= 20 &&
              node.scrollWidth <= node.clientWidth + 1,
          ),
        );
      } else assert.equal(await editor.locator("ha-selector").count(), 4);
      assert.equal(await editor.locator("select").count(), 0);
      assert.ok(
        await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
        JSON.stringify(
          await editor.evaluate((node) =>
            [...node.querySelectorAll("*")]
              .filter(
                (x) => x.getBoundingClientRect().right > node.getBoundingClientRect().right + 1,
              )
              .map((x) => [x.localName, x.className, x.getBoundingClientRect().width]),
          ),
        ),
      );
    }
    await check();
    return { card, check };
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
