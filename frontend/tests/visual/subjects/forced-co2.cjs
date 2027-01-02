const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark, enlarged = false) {
    const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
    if (enlarged) params.set("precisionSummary", "");
    if (dark) params.set("dark", "");
    await page.addInitScript(() => {
      const define = customElements.define.bind(customElements);
      customElements.define = (name, component, options) => {
        if (name === "brewery-card") {
          const hass = Object.getOwnPropertyDescriptor(component.prototype, "hass");
          Object.defineProperty(component.prototype, "hass", {
            ...hass,
            set(client) {
              window.forcedFixtureClient = client;
              hass.set.call(this, client);
            },
          });
        }
        define(name, component, options);
      };
    });
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    await card.evaluate((node) => {
      const client = window.forcedFixtureClient;
      let session = {
        id: "forced-a",
        method: "forced",
        started_at: "2026-10-25T01:00:00Z",
        ended_at: "2026-10-25T02:00:00Z",
        volume_l: 27,
        target_vols: 2.4,
        facts: [
          {
            id: "reading",
            kind: "pressure_reading",
            at: "2026-10-25T01:15:00Z",
            pressure_bar: 0,
          },
        ],
      };
      let revision = 5;
      const writes = [];
      const unexpected = [];
      window.forcedFixtureCommands = {
        writes,
        unexpected,
        holdActual: false,
        saved: () => structuredClone(session),
      };
      function calculate(inputs) {
        const liquid = {
          model: "forced-co2-v1",
          limited_estimate: false,
          residual_vols: 2.1497298166,
          liquid_delta_g: 13.3051137593,
        };
        return inputs.headspace_target_l === undefined
          ? { ...liquid, liquid_delta_g: -18.123456789, reason: "unknown_headspace" }
          : { ...liquid, gas_delta_g: -2.2179684199, required_g: 11.0871453394, excess_g: 0 };
      }
      const read = async (message) => {
        const response = await client.callWS({ ...message, type: "brewery/carbonation/get" });
        response.batch.carbonations = [structuredClone(session)];
        response.revision = revision;
        response.gas_inventory = [
          { entity_id: "sensor.cylinder_a_gas_remaining", mass_g: 10 },
          { entity_id: "sensor.cylinder_b_gas_remaining", mass_g: 12 },
          {
            entity_id: "sensor.cylinder_c_gas_remaining_purge_station_backup_brewery",
            mass_g: 11.0871453394,
          },
        ];
        return response;
      };
      const reserve = "sensor.cylinder_c_gas_remaining_purge_station_backup_brewery";
      node.hass = {
        ...client,
        states: {
          ...client.states,
          [reserve]: {
            entity_id: reserve,
            state: "11.0871453394",
            attributes: {
              friendly_name: "CO₂ Reserve Cylinder · Fermentation and Packaging Station",
            },
          },
        },
        async callWS(message) {
          if (message.type === "brewery/carbonation/get") return read(message);
          if (message.type === "brewery/carbonation/forced_co2_preview") {
            if (message.inputs.initial_pressure_bar !== 1.0123456789)
              throw new Error("Missing actual pressure");
            return calculate(message.inputs);
          }
          if (message.type === "brewery/carbonation/save") {
            if (message.expected_revision !== revision) throw new Error("Unexpected revision");
            writes.push(structuredClone(message));
            const commands = window.forcedFixtureCommands;
            if (commands.holdActual && !message.forced_co2_inputs) {
              commands.holdActual = false;
              await new Promise((resolve) => {
                commands.releaseActual = resolve;
              });
              throw { code: "invalid_carbonation" };
            }
            const candidate = JSON.parse(JSON.stringify(message.session));
            candidate.forced_co2 = message.forced_co2_inputs
              ? {
                  inputs: structuredClone(message.forced_co2_inputs),
                  calculation: calculate(message.forced_co2_inputs),
                }
              : session.forced_co2;
            session = candidate;
            revision++;
            return read(message);
          }
          if (
            message.type !== "brewery/carbonation/calculate" &&
            /gas_management|call_service|brewery\/carbonation\//.test(message.type)
          ) {
            unexpected.push(message.type);
            throw new Error("Unexpected mutation: " + message.type);
          }
          return client.callWS(message);
        },
      };
    });
    if (enlarged)
      await card.evaluate((node) => {
        document.documentElement.style.fontSize = node.style.fontSize = "28px";
        node.style.setProperty("--ha-font-size-m", "28px");
      });
    await card.locator(".batches ha-list-item-button").first().click();
    await card.locator("#batch-tab-carbonation").click();
    const editor = card.locator("fieldset.carbonation");
    const label = (name) => page.evaluate((name) => fixture.message("carbonation." + name), name);
    const click = async (key) =>
      editor.getByRole("button", { name: await label(key), exact: true }).click();
    const field = async (key) =>
      editor.getByLabel((await label(key)).replace(/, (?:bar|бар|°C|vols|L|л|g|г)$/, ""), {
        exact: true,
      });
    const picker = (name) => editor.locator(`ha-select[data-field="${name}"]`);
    async function choose(control, value) {
      await control.locator("ha-picker-field").getByRole("button").click();
      const option = await control.evaluate(
        (node, value) => node.options.find((item) => item.value === value).label,
        value,
      );
      const item = control.locator("ha-dropdown-item").filter({ hasText: option });
      await item.click();
      await item.waitFor({ state: "hidden" });
    }

    const inspect = async (selector, count) => {
      const area = editor.locator(selector);
      const failures = await area.evaluate((root, count) => {
        const cardBounds = root.getRootNode().host.getBoundingClientRect();
        const available = root.closest("fieldset").getBoundingClientRect();
        const errors = [];
        const fits = (node, parent) => {
          const box = node.getBoundingClientRect();
          return (
            box.left >= parent.left - 1 &&
            box.right <= parent.right + 1 &&
            node.scrollWidth <= node.clientWidth + 1
          );
        };
        const box = root.getBoundingClientRect();
        if (!fits(root, available) || !fits(root, cardBounds)) errors.push("editor width");
        const visible = (node) => node.getClientRects().length && node.checkVisibility();
        for (const node of root.querySelectorAll("p, ha-select, .actions > ha-button")) {
          if (visible(node) && !fits(node, box)) errors.push(node.textContent.trim());
        }
        const fields = [...root.querySelectorAll(".decimal")].filter(visible);
        if (fields.length !== count) errors.push(`fields: ${fields.length}`);
        const fieldRects = [];
        for (const field of fields) {
          const frame = field.getBoundingClientRect();
          const heading = field.querySelector(".heading");
          const name = heading.firstElementChild;
          const unit = heading.querySelector(".unit");
          const control = field.querySelector("ha-input");
          const component = control?.shadowRoot?.querySelector("wa-input");
          const input = component?.shadowRoot?.querySelector("input");
          const base = component?.shadowRoot?.querySelector('[part~="base"]');
          if (!input || !base) {
            errors.push(`missing shadow input: ${name.textContent}`);
            continue;
          }
          if (
            !field.classList.contains("material") ||
            !fits(field, box) ||
            !fits(heading, frame) ||
            !fits(name, frame) ||
            !fits(input, frame)
          ) {
            errors.push(`geometry: ${name.textContent}`);
          }
          if (
            field.querySelectorAll(".heading").length !== 1 ||
            control.label ||
            field.querySelectorAll(".unit").length !== Number(Boolean(unit)) ||
            (unit &&
              (!fits(unit, frame) ||
                name.getBoundingClientRect().right > unit.getBoundingClientRect().left + 1))
          ) {
            errors.push(`label or unit: ${name.textContent}`);
          }
          if (
            Number.parseFloat(getComputedStyle(heading).borderBottomWidth) !== 0 ||
            Number.parseFloat(getComputedStyle(base).borderTopWidth) !== 0
          ) {
            errors.push(`double seam: ${name.textContent}`);
          }
          const style = getComputedStyle(input);
          const canvas = document.createElement("canvas").getContext("2d");
          canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          if (
            style.fontSize !== "28px" ||
            getComputedStyle(name).fontSize !== "28px" ||
            canvas.measureText(input.value).width > input.clientWidth + 1
          ) {
            errors.push(`numeric text: ${name.textContent} ${input.value} ${style.fontSize}`);
          }
          if (
            fieldRects.some(
              (other) =>
                frame.left < other.right - 1 &&
                frame.right > other.left + 1 &&
                frame.top < other.bottom - 1 &&
                frame.bottom > other.top + 1,
            )
          ) {
            errors.push(`overlap: ${name.textContent}`);
          }
          fieldRects.push(frame);
        }
        return errors;
      }, count);
      assert.deepEqual(failures, []);
    };

    await page.evaluate(() => registerPrimingControls());
    await click("new");
    for (const key of ["forced", "process_continuous"]) {
      await editor
        .locator('ha-list-item-button [slot="headline"]')
        .getByText(await label(key), { exact: true })
        .click();
    }
    await click("cancel");
    await editor.locator('[data-choice="continuous"]').waitFor();
    await card.locator(".navigation ha-button").first().click();
    await editor.locator('[data-choice="forced"]').waitFor();
    await card.locator(".navigation ha-button").first().click();
    await editor.locator('[data-session-id="forced-a"]').click();
    const history = editor.locator("ha-expansion-panel").filter({
      has: page.locator(".journal-entry"),
    });
    const opener = history.getByRole("button", {
      name: `${await label("history")} (1)`,
      exact: true,
    });
    await opener.focus();
    await opener.press("Enter");
    await opener.and(history.locator('[aria-expanded="true"]')).waitFor();
    await history.getByText(new RegExp(`0 ${await label("unit_bar")}`)).waitFor();
    assert.ok(await opener.evaluate((element) => element.matches(":focus")));
    await history.evaluate((panel) =>
      Promise.allSettled(panel.shadowRoot.getAnimations().map((animation) => animation.finished)),
    );
    await opener.press("Enter");
    await opener.and(history.locator('[aria-expanded="false"]')).waitFor();
    await history.getByRole("region").waitFor({ state: "hidden" });
    await click("forced_balance");
    await choose(picker("forced-source"), "equilibrium");
    const openGas = () => click("forced_headspace");
    await openGas();
    for (const [key, value] of [
      ["initial_temperature_c", "12.123456789"],
      ["target_temperature_c", "4.123456789"],
      ["initial_pressure_bar", "1.0123456789"],
      ["headspace_initial_l", "5,0123456789"],
      ["headspace_target_l", "5.123456789"],
      ["initial_co2_fraction", "1"],
    ]) {
      await (await field("forced_" + key)).fill(value);
    }
    await click("forced_preview");
    const gasNeeded = language === "ru" ? /11 г/ : /11 g/;
    const metric = async (key) =>
      editor.locator(".metric-card").filter({
        has: page
          .locator("dt")
          .getByText((await label(key)).replace(/, (g|г)$/, ""), { exact: true }),
      });
    const exact = async (key, value) =>
      editor.locator("p").getByText((await label(key)) + " · " + value, { exact: true });
    const checkBalance = async () => {
      const row = await exact("forced_required", language === "ru" ? "11 г" : "11 g");
      await row.waitFor();
      let residual = await exact("forced_residual_vols", language === "ru" ? "2,1" : "2.1");
      await residual.waitFor();
      assert.ok(
        await residual.evaluate(
          (node) =>
            parseFloat(getComputedStyle(node).fontSize) >= 28 &&
            node.scrollWidth <= node.clientWidth + 1,
        ),
      );
    };
    if (enlarged) {
      await checkBalance();
      const accept = editor.getByRole("button", {
        name: await label("forced_accept"),
        exact: true,
      });
      const { width, height } = await accept.boundingBox();
      assert.ok(width >= 24 && height >= 24);
    }
    await editor.getByText(gasNeeded).waitFor();
    await click("forced_accept");
    await (await metric("forced_required")).getByText(gasNeeded).waitFor();
    if (enlarged) {
      await editor.getByRole("button", { name: await label("priming_basis"), exact: true }).click();
      await (await exact("forced_residual_vols", language === "ru" ? "2,1" : "2.1")).waitFor();
    }
    await click("forced_edit_actual");
    const actual = await field("forced_actual");
    await actual.waitFor();
    const guarded =
      enlarged && language === "en" && !dark && (await page.viewportSize()).width === 344;
    const expectFocus = async (loc) => {
      await page.waitForFunction((node) => node.matches(":focus"), await loc.elementHandle());
    };
    if (guarded) {
      await expectFocus(editor.locator('h3[tabindex="-1"]').first());
      await page.evaluate(() => history.back());
      await actual.waitFor({ state: "hidden" });
      await expectFocus(editor.locator('h4[tabindex="-1"]').first());
      await page.evaluate(() => history.forward());
      await actual.waitFor();
      await expectFocus(editor.locator('h3[tabindex="-1"]').first());
    }
    await actual.fill("123.123456789");
    if (enlarged) await inspect(".forced-actual-editor", 1);
    if (guarded) {
      const save = editor.getByRole("button", {
        name: await label("forced_save_actual"),
        exact: true,
      });
      const host = editor.locator(".forced-actual-editor ha-button").first();
      await page.evaluate(() => {
        window.forcedFixtureCommands.holdActual = true;
      });
      await save.click();
      await page.waitForFunction(() => window.forcedFixtureCommands.releaseActual);
      await page.evaluate(() => {
        window.actualPopCount = 0;
        window.addEventListener("popstate", () => window.actualPopCount++);
        history.back();
      });
      await page.waitForFunction(() => window.actualPopCount >= 2);
      await actual.waitFor();
      await page.waitForFunction(
        (node) => node.loading && node.disabled,
        await host.elementHandle(),
      );
      assert.equal(await page.evaluate(() => window.forcedFixtureCommands.writes.length), 2);
      assert.equal(
        await page.evaluate(() => window.forcedFixtureCommands.saved().forced_actual_mass_g),
        undefined,
      );
      await page.evaluate(() => window.forcedFixtureCommands.releaseActual());
      await card.getByText(await label("invalid"), { exact: true }).waitFor();
      assert.equal(await actual.inputValue(), "123.123456789");
      assert.equal(
        await page.evaluate(
          () => window.forcedFixtureCommands.saved().forced_co2.calculation.required_g,
        ),
        11.0871453394,
      );
    }
    await click("forced_save_actual");
    await (
      await metric("forced_actual")
    )
      .getByText(language === "ru" ? /^123 г$/ : /^123 g$/)
      .waitFor();
    if (guarded) await expectFocus(editor.locator('h4[tabindex="-1"]').first());
    await click("forced_edit_actual");
    assert.equal(await actual.inputValue(), "123.123456789");
    await click("cancel");
    await click("forced_balance");
    const cylinder = picker("cylinder");
    const low = editor.getByText(await label("forced_cylinder_low"), { exact: true });
    const freshness = await label("linked_gravity_freshness_unknown");
    const balance = editor.locator("p").filter({ hasText: freshness });
    const short = "sensor.cylinder_a_gas_remaining";
    await choose(cylinder, short);
    await low.waitFor();
    for (const [source, remaining, name] of [
      ["sensor.cylinder_b_gas_remaining", 12, "sensor.cylinder_b_gas_remaining"],
      [
        "sensor.cylinder_c_gas_remaining_purge_station_backup_brewery",
        11,
        "CO₂ Reserve Cylinder · Fermentation and Packaging Station",
      ],
    ]) {
      await choose(cylinder, source);
      await low.waitFor({ state: "hidden" });
      await balance.waitFor();
      assert.equal(
        (await balance.textContent()).replace(/\s+/g, " ").trim(),
        `${name} · ${remaining} ${language === "ru" ? "г" : "g"} · ${freshness}`,
      );
      const readingFits = await balance.evaluate(
        (node) => node.scrollWidth <= node.clientWidth + 1,
      );
      assert.ok(readingFits);
      assert.equal(await editor.getByRole("status").count(), 0);
    }
    await choose(cylinder, "__none__");
    await low.waitFor({ state: "hidden" });
    await balance.waitFor({ state: "hidden" });
    await choose(cylinder, short);
    await low.waitFor();

    await choose(picker("forced-source"), "manual_measurement");
    await openGas();
    const pressure = await field("forced_initial_pressure_bar");
    await pressure.fill("invalid");
    await openGas();
    await click("forced_preview");
    const diagnostic = editor.getByText(await label("forced_invalid"), { exact: true });
    await diagnostic.waitFor();
    await pressure.waitFor();
    assert.ok(await editor.locator(".forced-gas .decimal.invalid").isVisible());
    const gasSummary = editor.locator(".forced-gas-summary");
    assert.ok((await gasSummary.textContent()).includes(await label("forced_invalid_field")));
    if (enlarged) await inspect(".forced-editor", 9);
    await openGas();
    assert.ok(await gasSummary.isVisible());
    await openGas();
    await pressure.fill("1.0123456789");
    await diagnostic.waitFor({ state: "hidden" });
    assert.equal(await editor.locator(".forced-gas .decimal.invalid").count(), 0);
    await choose(picker("forced-source"), "equilibrium");
    const targetHeadspace = await field("forced_headspace_target_l");
    await targetHeadspace.fill("");
    await (await field("forced_target_vols")).fill("1.8123456789");
    await click("forced_preview");
    const incomplete = editor.getByText(await label("forced_unknown_headspace"), { exact: true });
    await incomplete.waitFor();
    const result = editor.locator(".forced-editor > section").first();
    const negative = language === "ru" ? "-18 г" : "-18 g";
    await result
      .getByText((await label("forced_liquid")) + " · " + negative, { exact: true })
      .waitFor();
    assert.equal(
      await result.getByText(await label("forced_required"), { exact: false }).count(),
      0,
    );
    await click("priming_basis");
    if (enlarged) await inspect(".forced-editor", 8);
    await low.waitFor({ state: "hidden" });
    await balance.waitFor();
    await click("forced_accept");
    const liquid = await metric("forced_liquid");
    await liquid.getByText(negative, { exact: true }).waitFor();
    assert.equal(await (await metric("forced_required")).count(), 0);
    await click("forced_balance");
    assert.equal(await cylinder.evaluate((node) => node.value), "__none__");
    await choose(cylinder, short);
    await incomplete.waitFor();
    await low.waitFor({ state: "hidden" });
    await openGas();
    await targetHeadspace.fill("5.123456789");
    await (await field("forced_target_vols")).fill("2.4");
    await click("forced_preview");
    await low.waitFor();
    await click("forced_accept");
    await click("forced_balance");
    assert.equal(await cylinder.evaluate((node) => node.value), "__none__");
    await choose(cylinder, short);
    // The real picker can keep its focus or hover styling while its close transition ends.
    await page.mouse.move(0, 0);
    await page.evaluate(() => {
      document.body.tabIndex = -1;
      document.body.focus({ preventScroll: true });
    });
    await cylinder.evaluate(async (select) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      function animations(root) {
        return [
          ...root.getAnimations(),
          ...Array.from(root.querySelectorAll("*")).flatMap((node) =>
            node.shadowRoot ? animations(node.shadowRoot) : [],
          ),
        ];
      }
      const transitions = animations(select.shadowRoot).filter((animation) =>
        Number.isFinite(animation.effect?.getComputedTiming().endTime),
      );
      await Promise.allSettled(transitions.map((animation) => animation.finished));
    });
    assert.ok(await cylinder.evaluate((node) => !node.matches(":focus-within")));

    const { writes, unexpected } = await page.evaluate(() => window.forcedFixtureCommands);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(
      writes.map((write) => write.forced_co2_inputs?.headspace_target_l),
      [5.123456789, undefined, ...(guarded ? [undefined] : []), undefined, 5.123456789],
    );
    for (const write of writes) {
      assert.doesNotMatch(JSON.stringify(write), /cylinder_|debit|gas_inventory/);
      assert.equal(write.session.id, "forced-a");
      if (write.forced_co2_inputs)
        assert.equal(write.forced_co2_inputs.initial_temperature_c, 12.123456789);
    }

    if (enlarged) {
      await openGas();
      await click("priming_basis");
      const basis = editor.locator(".forced-editor ha-expansion-panel").last();
      await basis.getByText(/12[.,]123456789/).waitFor();
      await inspect(".forced-editor", 8);
    }

    async function check() {
      assert.equal(await (await field("forced_target_temperature_c")).inputValue(), "4.123456789");
      await editor.getByText(gasNeeded).waitFor();
      await editor.getByText(await label("forced_cylinder_low"), { exact: true }).waitFor();
      const bounds = await editor.evaluate((node) => ({
        width: node.clientWidth,
        scroll: node.scrollWidth,
        font: parseFloat(getComputedStyle(node.querySelector("ha-checkbox")).fontSize),
      }));
      assert.ok(bounds.width > 0 && bounds.scroll <= bounds.width + 1, JSON.stringify(bounds));
      assert.ok(bounds.font >= (enlarged ? 28 : 14));
    }

    await check();
    return { card, check };
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
