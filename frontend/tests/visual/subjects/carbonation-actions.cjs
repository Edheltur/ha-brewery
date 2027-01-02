const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark, fontSize) {
    const query = new URLSearchParams({
      batch: "completed",
      lang: language,
      primingVisual: "",
      carbonationActions: "",
      carbonationNavigation: "",
      sameMinuteReadings: "",
    });
    if (dark) query.set("dark", "");
    await page.addInitScript((language) => {
      const define = customElements.define.bind(customElements);
      customElements.define = (name, component, options) => {
        if (name === "brewery-card") {
          const hass = Object.getOwnPropertyDescriptor(component.prototype, "hass");
          Object.defineProperty(component.prototype, "hass", {
            ...hass,
            set(client) {
              hass.set.call(
                this,
                client && {
                  ...client,
                  callWS(message) {
                    const failure = window.journalFailure;
                    if (
                      failure?.armed &&
                      message.type === "brewery/carbonation/save" &&
                      message.session?.facts?.some(({ id }) => id === failure.factId)
                    ) {
                      failure.armed = false;
                      failure.requests.push(message);
                      return new Promise((_resolve, reject) => {
                        failure.release = () => reject({ code: "invalid_carbonation" });
                      });
                    }
                    return client.callWS(message);
                  },
                  locale: {
                    ...client.locale,
                    number_format: language === "en" ? "decimal_comma" : "comma_decimal",
                    time_format: language === "en" ? "24" : "12",
                  },
                },
              );
            },
          });
        }
        define(name, component, options);
      };
    }, language);
    await page.goto(new URL("?" + query, url).href);
    const card = page.locator("brewery-card");
    await card.waitFor();
    if (fontSize) {
      await card.evaluate((node, size) => {
        document.documentElement.style.fontSize = node.style.fontSize = `${size}px`;
        node.style.setProperty("--ha-font-size-m", `${size}px`);
      }, fontSize);
    }
    const editor = card.locator("fieldset.carbonation");
    const label = (key) => page.evaluate((key) => fixture.message(`carbonation.${key}`), key);
    const action = async (key, root = editor) =>
      root.getByRole("button", { name: await label(key), exact: true });
    const click = async (key, root = editor) => (await action(key, root)).click();
    const writes = () => page.evaluate(() => fixture.carbonationWrites);
    const row = (id) => editor.locator(`[data-session-id="${id}"]`);
    const valve = editor.locator('ha-select[data-field="valve"]');
    const valveTrigger = valve.locator("ha-picker-field").getByRole("button");
    const choices = valve.locator("ha-dropdown-item");
    const busy = choices.filter({ hasText: "Spunding valve with a long cellar equipment name" });
    const own = choices.filter({ hasText: "Own valve" });
    const free = choices.filter({ hasText: "Free valve" });
    const dialog = page.locator("brewery-delete-dialog");
    const journal = editor.locator("ul.journal");
    const journalRow = (id) => editor.locator(`[id="carbonation-fact-${id}"]`);
    const openJournal = async (count) => {
      await sessionAction("open_journal");
      await editor.getByRole("heading", { name: await label("history"), exact: true }).waitFor();
      assert.equal(await editor.locator(".journal-entry").count(), count);
    };
    async function factAction(id, key, kind = "pressure_reading") {
      const row = journalRow(id);
      const name = await row.locator("ha-icon-button").evaluate((node) => node.label);
      assert.ok(name.includes(await label(kind)));
      const trigger = row.getByRole("button", { name, exact: true });
      await trigger.press("Enter");
      await row.getByText(await label(key), { exact: true }).click();
    }
    const form = editor.locator("form");

    async function noPressureGuidance() {
      await form.waitFor();
      for (const key of [
        "recommendation",
        "missing_inputs",
        "missing_temperature",
        "missing_target",
        "spunding_equilibrium",
        "pressure_limit",
      ]) {
        assert.equal(await editor.getByText(await label(key), { exact: false }).count(), 0, key);
      }
    }

    const awaitWrite = (revision) =>
      page.waitForFunction(
        (revision) =>
          fixture.carbonationWrites.some(({ expected_revision }) => expected_revision === revision),
        revision,
      );
    async function save(revision, key = "save") {
      await click(key, form);
      await awaitWrite(revision);
      await form.waitFor({ state: "hidden" });
      const write = (await writes()).at(-1);
      assert.equal(write.expected_revision, revision);
      return write.session;
    }
    async function choose(option) {
      await option.click();
      await option.waitFor({ state: "hidden" });
    }
    const sessionMenu = editor.getByRole("button", {
      name: await page.evaluate(() => fixture.message("brew.messages.more_actions")),
      exact: true,
    });
    async function sessionAction(key) {
      await sessionMenu.press("Enter");
      await editor
        .locator("ha-dropdown-item")
        .filter({ hasText: await label(key) })
        .click();
    }
    async function deletePrompt(name, mode, id, verify) {
      if (id) await factAction(id, name);
      else await sessionAction(name);
      await dialog.and(page.locator("[data-after-show]")).waitFor({ state: "attached" });
      await dialog.getByRole("dialog").or(dialog.getByRole("alertdialog")).waitFor();
      if (verify) await verify(await dialog.locator("p").innerText());
      if (mode === "escape") await (await action("cancel", dialog)).press("Escape");
      else if (mode === "back") {
        assert.equal(await page.evaluate(() => history.state?.dialog), "brewery-delete-dialog");
        await page.evaluate(() => history.back());
      } else
        await click(
          mode === "cancel"
            ? "cancel"
            : name === "delete_fact"
              ? "confirm_delete_fact"
              : "confirm_delete",
          dialog,
        );
      await dialog.waitFor({ state: "detached" });
      if (mode !== "confirm") {
        await page.waitForFunction((factId) => {
          const active = document.querySelector("brewery-card").shadowRoot.activeElement;
          return (
            active?.localName === "ha-icon-button" &&
            (!factId || active.closest(".journal-entry")?.id === `carbonation-fact-${factId}`)
          );
        }, id);
      }
    }
    async function releaseAck(count) {
      await page.evaluate(() => fixture.releaseCarbonationSave());
      await page.waitForFunction((count) => fixture.carbonationAckCount === count, count);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
    }
    async function catalogBatch(which, savedPortion) {
      await card
        .locator(".batches ha-list-item-button")
        .filter({
          hasText: which === "a" ? "Dry stout" : "Other stout",
        })
        .click();
      await card.locator("#batch-tab-carbonation").click();
      const session = savedPortion
        ? editor.getByRole("button", { name: savedPortion })
        : row(`session-${which}`);
      await session.click();
    }
    async function checkLabel(button) {
      assert.ok(
        await button.evaluate((control) => {
          const internal = control.shadowRoot?.querySelector("wa-button, button") ?? control;
          if (!internal) return false;
          let source = control;
          while (!source.matches("ha-button") && source.getRootNode() instanceof ShadowRoot) {
            source = source.getRootNode().host;
          }
          if (!source.matches("ha-button")) source = control;
          const nodes = [...source.childNodes];
          const host = internal.getBoundingClientRect();
          const lines = nodes
            .flatMap((node) => {
              const range = document.createRange();
              range.selectNodeContents(node);
              return [...range.getClientRects()];
            })
            .filter((line) => line.width > 0);
          return (
            lines.length > 0 &&
            lines.every(
              (line) =>
                line.left >= host.left - 1 &&
                line.right <= Math.min(host.right + 1, innerWidth) &&
                line.top >= host.top - 1 &&
                line.bottom <= host.bottom + 1,
            )
          );
        }),
      );
    }
    await catalogBatch("a");
    await sessionAction("equipment_group");
    const summary = editor.locator("p").filter({ hasText: "Own valve" });
    await summary.waitFor();
    assert.equal(await summary.count(), 1);
    assert.ok(
      await summary.evaluate((node, size) => {
        if (size && Number.parseFloat(getComputedStyle(node).fontSize) < size) return false;
        const bounds = node.closest("fieldset").getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(node);
        return [...text.getClientRects()].every(
          (rect) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1,
        );
      }, fontSize),
    );
    await card.locator(".navigation ha-button").first().click();
    await card.locator(".navigation ha-button").first().click();
    await row("second-a").click();
    await card.locator(".navigation ha-button").first().click();

    const more = await page.evaluate(() => fixture.message("brew.messages.more_actions"));
    await editor.getByRole("button", { name: more, exact: true }).click();
    await editor.getByText(await label("historical"), { exact: true }).click();
    await noPressureGuidance();
    if (fontSize) {
      const submit = await action("historical", form);
      const bounds = await submit.boundingBox();
      const available = await editor.boundingBox();
      assert.ok(bounds && available && bounds.width >= 24 && bounds.height >= 24);
      assert.ok(bounds.x >= available.x - 1);
      assert.ok(bounds.x + bounds.width <= available.x + available.width + 1);
      await checkLabel(submit);
    }
    await form.locator('[data-form-field="started"] input').fill("2026-10-23T12:15:23");
    await form.locator('[data-form-field="ended"] input').fill("2026-10-23T13:30:56");
    await form.getByText(await label("equipment_group"), { exact: true }).click();
    await valveTrigger.click();
    assert.equal(await busy.evaluate((node) => node.disabled), false);
    await choose(busy);
    const historical = await save(5, "historical");
    assert.equal(new Date(historical.started_at).toISOString(), "2026-10-23T09:15:23.000Z");
    assert.equal(new Date(historical.ended_at).toISOString(), "2026-10-23T10:30:56.000Z");
    assert.equal(historical.spunding_assignments[0].source_id, "busy");
    await card.locator(".navigation ha-button").first().click();
    await row("session-a").click();

    await click("equipment");
    await noPressureGuidance();
    await valveTrigger.click();
    await busy.getByText("Another portion in the conditioning cellar").waitFor();
    assert.ok(await busy.evaluate((node) => node.disabled));
    assert.equal(await own.evaluate((node) => node.disabled), false);
    await choose(free);
    let session = await save(6);
    assert.equal(session.spunding_assignments[0].source_id, "own");
    assert.ok(session.spunding_assignments[0].ended_at);
    assert.equal(session.spunding_assignments[1].source_id, "free");
    await click("equipment");
    await valveTrigger.click();
    await choose(choices.filter({ hasText: await label("none") }));
    session = await save(7);
    assert.ok(session.spunding_assignments.every((assignment) => assignment.ended_at));
    await click("equipment");
    await valveTrigger.click();
    await choose(own);
    session = await save(8);
    assert.equal(session.spunding_assignments.at(-1).source_id, "own");

    await click("pressure_reading");
    await noPressureGuidance();
    const native = form.locator("ha-checkbox").getByRole("checkbox", {
      name: await label("live_pressure"),
    });
    assert.ok(await native.isChecked());
    await native.press("Space");
    const now = form.locator("ha-checkbox").getByRole("checkbox", {
      name: await label("current_measurement"),
    });
    assert.ok(await now.isChecked());
    await now.press("Space");
    await form.locator('input[type="datetime-local"]').fill("2026-10-25T05:30:24");
    const pressure = form.locator("ha-input").getByRole("textbox", {
      name: (await label("pressure")).replace(/, (bar|бар)$/, ""),
      exact: true,
    });
    await pressure.fill("0,5");
    await page.evaluate(() => fixture.holdCarbonationSave());
    await click("save", form);
    await awaitWrite(9);
    assert.ok(await native.isDisabled());
    assert.ok(await now.isDisabled());
    assert.ok(await pressure.isDisabled());
    await releaseAck(1);
    await form.waitFor({ state: "hidden" });
    session = (await writes()).at(-1).session;
    const fact = session.facts.at(-1);
    assert.equal(fact.pressure_bar, 0.5);
    assert.equal(new Date(fact.at).toISOString(), "2026-10-25T03:30:24.000Z");
    await openJournal(2);
    await factAction(fact.id, "edit_reading");
    await form.waitFor();
    await click("cancel", form);
    await form.waitFor({ state: "hidden" });
    await page.waitForFunction(
      (id) =>
        document.querySelector("brewery-card").shadowRoot.activeElement?.closest(".journal-entry")
          ?.id === `carbonation-fact-${id}`,
      fact.id,
    );
    await factAction(fact.id, "edit_reading");
    await pressure.fill("0");
    if (!dark && (await card.evaluate((node) => node.getBoundingClientRect().width)) === 320) {
      await page.evaluate((factId) => {
        window.journalFailure = { armed: true, factId, requests: [] };
      }, fact.id);
      const before = (await writes()).length;
      await click("save", form);
      await page.waitForFunction(() => window.journalFailure?.release);
      await page.waitForTimeout(550);
      assert.ok(await pressure.isDisabled());
      assert.ok(await (await action("save", form)).isDisabled());
      assert.equal((await writes()).length, before);
      await page.evaluate(() => window.journalFailure.release());
      await card.getByText(await label("invalid"), { exact: true }).waitFor();
      assert.equal(await pressure.inputValue(), "0");
      assert.equal(await page.evaluate(() => window.journalFailure.requests.length), 1);
    }
    const priorSession = session;
    session = await save(10);
    assert.deepEqual(session, {
      ...priorSession,
      facts: [...priorSession.facts.slice(0, -1), { ...fact, pressure_bar: 0 }],
    });
    assert.equal(session.facts.at(-1).id, fact.id);
    assert.equal(session.facts.at(-1).pressure_bar, 0);
    const [original] = session.facts;
    const valueA = language === "en" ? "0,25 bar" : "0.25 бар";
    let labelA;
    await deletePrompt("delete_fact", "back", original.id, (text) => {
      labelA = text;
      assert.ok(text.includes(valueA));
      assert.ok(text.includes(original.id));
    });
    const checkB = (text) => {
      assert.notEqual(text, labelA);
      assert.ok(text.includes(`0 ${language === "en" ? "bar" : "бар"}`));
      assert.ok(text.includes(fact.id));
    };
    await deletePrompt("delete_fact", "back", fact.id, checkB);
    assert.equal((await writes()).length, 6);
    await deletePrompt("delete_fact", "confirm", fact.id, checkB);
    await awaitWrite(11);
    assert.deepEqual((await writes()).at(-1).session.facts, [original]);
    await journalRow(fact.id).waitFor({ state: "detached" });
    await journalRow(original.id).waitFor({ state: "attached" });
    await page.waitForFunction(() =>
      document.querySelector("brewery-card").shadowRoot.activeElement?.matches("h4[tabindex='-1']"),
    );
    await card.locator(".navigation ha-button").first().click();
    await deletePrompt("delete", "escape");
    await deletePrompt("delete", "cancel");
    assert.equal((await writes()).length, 7);

    await sessionAction("edit");
    await noPressureGuidance();
    const destination = form.locator("ha-input").getByRole("textbox", {
      name: await label("destination"),
      exact: true,
    });
    await destination.fill("Corrected Cornelius A");
    session = await save(12);
    assert.equal(session.destination, "Corrected Cornelius A");
    await click("finish");
    await noPressureGuidance();
    await form.locator("ha-textarea").getByRole("textbox").fill("Chilled overnight.\nTwo bottles.");
    session = await save(13, "finish");
    assert.equal(session.final_measurements.note, "Chilled overnight.\nTwo bottles.");
    assert.ok(session.ended_at);

    await page.evaluate(() => fixture.holdCarbonationSave());
    await sessionAction("edit");
    await destination.fill("A pending correction");
    const destinationPosition = () =>
      destination.evaluate((input) => {
        const bounds = input.getBoundingClientRect();
        let host = input;
        while (!host.closest("form")) host = host.getRootNode().host;
        const editor = host.closest("form").getBoundingClientRect();
        return [bounds.x - editor.x, bounds.y - editor.y, bounds.width, bounds.height];
      });
    const beforeHold = await destinationPosition();
    await click("save", form);
    await awaitWrite(14);
    await page.waitForTimeout(550);
    assert.deepEqual(await destinationPosition(), beforeHold);
    await destination.isDisabled().then(assert.ok);
    assert.ok(await form.locator("ha-textarea").getByRole("textbox").isDisabled());
    assert.ok(await (await action("save", form)).isDisabled());
    assert.ok(await (await action("cancel", form)).isDisabled());
    const pendingSave = await (await action("save", form)).boundingBox();
    assert.ok(pendingSave);
    await page.mouse.click(
      pendingSave.x + pendingSave.width / 2,
      pendingSave.y + pendingSave.height / 2,
    );
    assert.equal((await writes()).length, 10);
    await card.locator(".navigation ha-button").first().click();
    assert.ok(await destination.isVisible());
    await releaseAck(2);
    await form.waitFor({ state: "hidden" });
    await card.locator(".navigation ha-button").first().click();
    await editor.locator('[data-session-id="session-a"]').waitFor();
    await card.locator(".navigation ha-button").first().click();
    await catalogBatch("b");
    await editor.getByRole("heading", { name: /Portion B/ }).waitFor();
    assert.equal(await editor.getByText("A pending correction", { exact: false }).count(), 0);

    await page.evaluate(() => fixture.holdCarbonationSave());
    await click("equipment");
    await valveTrigger.click();
    await choose(free);
    await click("save", form);
    await page.waitForFunction(() => fixture.carbonationWrites.length === 11);
    assert.ok(await valve.evaluate((node) => node.disabled));
    assert.ok(await valveTrigger.isDisabled());
    assert.ok(await (await action("save", form)).isDisabled());
    await page.evaluate(() => fixture.switchCarbonationUser("second-user"));
    await catalogBatch("b");
    await releaseAck(3);
    await editor.getByRole("heading", { name: /Portion B under second user/ }).waitFor();
    assert.equal(await form.count(), 0);

    await card.locator(".navigation ha-button").first().click();
    await row("session-b").waitFor();
    await card.locator(".navigation ha-button").first().click();
    await catalogBatch("a", /A pending correction/);
    await deletePrompt("delete", "confirm");
    await awaitWrite(15);
    const deletion = (await writes()).at(-1);
    assert.equal(deletion.session_id, "session-a");
    assert.equal(deletion.batch_id, "batch-1");
    assert.equal(deletion.session, undefined);
    assert.equal((await writes()).length, 12);
    await row("second-a").waitFor();
    await card.locator(".navigation ha-button").first().click();
    await catalogBatch("b");
    await click("equipment");
    await page.evaluate(() => fixture.updateCarbonationPortion("Portion B as saved on server"));
    await click("save", form);
    await page.waitForFunction(() => fixture.carbonationWrites.length === 13);
    const stale = (await writes()).at(-1);
    assert.equal(stale.batch_id, "batch-2");
    assert.equal(stale.expected_revision, 7);
    await click("retry", card);
    await click("discard_draft", card);
    await editor.getByRole("heading", { name: /Portion B as saved on server/ }).waitFor();
    assert.equal((await writes()).length, 13);
    await click("equipment");

    async function check() {
      await click("cancel", form);
      await card.locator(".navigation ha-button").first().click();
      assert.equal(await editor.locator("ha-list-item-button").count(), 2);
      const headline = editor
        .locator("ha-list-item-button")
        .filter({ hasText: "Portion B as saved on server" })
        .locator('[slot="headline"]');
      assert.ok(
        await headline.evaluate((node) => {
          const bounds = node.closest("ha-list-item-button").getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(node);
          return [...text.getClientRects()].every(
            (line) => line.left >= bounds.left - 1 && line.right <= bounds.right + 1,
          );
        }),
      );
      await row("session-b").click();
      await click("equipment");
      assert.ok(await valveTrigger.isEnabled());
      assert.ok(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      await valveTrigger.focus();
      assert.ok(await valve.evaluate((node) => node.matches(":focus-within")));
      await valveTrigger.click();
      await busy.getByText("Another portion in the conditioning cellar").waitFor();
      const bounds = await busy.evaluate((node) => {
        const option = node.getBoundingClientRect();
        const content = node.querySelector(".content");
        const rect = content.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(content);
        const lines = [...text.getClientRects()];
        return {
          disabled: node.disabled,
          complete:
            content.scrollWidth <= content.clientWidth + 1 &&
            lines.every(
              (line) =>
                line.left >= Math.max(rect.left, option.left, 0) - 1 &&
                line.right <= Math.min(rect.right, option.right, innerWidth) + 1 &&
                line.top >= rect.top - 1 &&
                line.bottom <= rect.bottom + 1,
            ),
        };
      });
      assert.deepEqual(bounds, { disabled: true, complete: true });
      await page.keyboard.press("Escape");
      await busy.waitFor({ state: "hidden" });
      await click("cancel", form);
      await form.waitFor({ state: "hidden" });
      await card.locator(".navigation ha-button").first().click();
      await row("session-b").waitFor();
      await card.locator(".navigation ha-button").first().click();
      await card.locator(".batches ha-list-item-button").filter({ hasText: "Dry stout" }).click();
      await card.locator("#batch-tab-carbonation").click();
      await checkLabel(await action("new"));
      await click("new");
      for (const key of ["forced", "process_continuous"]) {
        await editor
          .locator('ha-list-item-button [slot="headline"]')
          .getByText(await label(key), { exact: true })
          .click();
      }
      await checkLabel(await action("start", form));
      await form.locator('[data-form-field="started"] input').fill("2026-10-23T12:15:23");
      await click("start", form);
      await form.waitFor({ state: "hidden" });
      const created = (await writes()).at(-1);
      assert.equal(created.batch_id, "batch-1");
      assert.ok(created.session.started_at);
      assert.equal(created.session.ended_at, undefined);
      const pressureField = async (key) =>
        form.getByRole("textbox", {
          name: (await label(key)).replace(/, (bar|бар)$/, ""),
          exact: true,
        });
      await click("co2_added");
      await (await pressureField("pressure_before")).fill("0,8");
      await (await pressureField("pressure_after")).fill("1,2");
      await checkLabel(await action("co2_added", form));
      await click("co2_added", form);
      await form.waitFor({ state: "hidden" });
      const gasWrite = (await writes()).at(-1);
      const gas = gasWrite.session.facts.at(-1);
      assert.equal(gas.pressure_before_bar, 0.8);
      assert.equal(gas.pressure_after_bar, 1.2);
      await openJournal(1);
      const line = journal.locator(".journal-entry").filter({ hasText: await label("co2_fact") });
      const formatted = language === "en" ? "0,8 → 1,2 bar" : "0.8 → 1.2 бар";
      await line.getByText(formatted, { exact: false }).waitFor();
      assert.match(
        await line.locator("time").innerText(),
        language === "en" ? /^04:05$/ : /4:05.*AM/i,
      );
      await factAction(gas.id, "edit_entry", "co2_fact");
      await (await pressureField("pressure_after")).fill("0");
      await form.locator('input[type="datetime-local"]').fill("2026-10-24T05:30:24");
      const correction = await save(gasWrite.expected_revision + 1);
      assert.deepEqual(correction.facts.at(-1), {
        ...gas,
        at: correction.facts.at(-1).at,
        pressure_after_bar: 0,
      });
      assert.equal(new Date(correction.facts.at(-1).at).toISOString(), "2026-10-24T02:30:24.000Z");
      await card.locator(".navigation ha-button").first().click();
      await click("co2_added");
      await (await pressureField("pressure_before")).fill("0,8");
      await (await pressureField("pressure_after")).fill("1,2");
      await save(gasWrite.expected_revision + 2, "co2_added");
      await openJournal(2);
      const times = line.locator("time");
      assert.equal(await times.count(), 2);
      assert.equal(new Set(await times.allTextContents()).size, 2);
      assert.ok(
        await line.first().evaluate((entry) => {
          const bounds = entry.closest("fieldset").getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(entry);
          return [...text.getClientRects()]
            .filter((rect) => rect.width > 0)
            .every((rect) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1);
        }),
      );
    }
    return { card, check };
  },
  targets: { editor: { selector: "fieldset.carbonation", properties: ["width"] } },
};
