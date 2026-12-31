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
      window.forcedFixtureCommands = { writes, unexpected };
      function calculate(inputs) {
        const liquid = {
          model: "forced-co2-v1",
          limited_estimate: false,
          residual_vols: 2.1497298166,
          liquid_delta_g: 13.3051137593,
        };
        return inputs.headspace_target_l === undefined
          ? { ...liquid, reason: "unknown_headspace" }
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
            ...client.states[reserve],
            entity_id: reserve,
            attributes: {
              friendly_name: "CO₂ Reserve Cylinder · Fermentation and Packaging Station",
            },
          },
        },
        async callWS(message) {
          if (message.type === "brewery/carbonation/get") return read(message);
          if (message.type === "brewery/carbonation/forced_co2_preview") {
            if (message.inputs.initial_pressure_bar !== 1)
              throw new Error("Missing actual pressure");
            return calculate(message.inputs);
          }
          if (message.type === "brewery/carbonation/save") {
            if (message.expected_revision !== revision) throw new Error("Unexpected revision");
            writes.push(structuredClone(message));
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

    await page.evaluate(() => registerPrimingControls());
    await click("new");
    await click("cancel");
    await editor.locator('[data-session-id="forced-a"]').click();
    const history = editor.locator("ha-expansion-panel").filter({
      has: page.getByText(await label("history"), { exact: true }),
    });
    const opener = history.getByRole("button", { name: await label("history"), exact: true });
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
      ["initial_temperature_c", "12"],
      ["target_temperature_c", "4"],
      ["initial_pressure_bar", "1"],
      ["headspace_initial_l", "5,0"],
      ["headspace_target_l", "5"],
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
    await (await field("forced_actual")).fill("0");
    await click("forced_save_actual");
    await (
      await metric("forced_actual")
    )
      .getByText(language === "ru" ? /^0 г$/ : /^0 g$/)
      .waitFor();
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

    await openGas();
    const targetHeadspace = await field("forced_headspace_target_l");
    await targetHeadspace.fill("");
    await click("forced_preview");
    const incomplete = editor.getByText(await label("forced_unknown_headspace"), { exact: true });
    await incomplete.waitFor();
    await low.waitFor({ state: "hidden" });
    await balance.waitFor();
    await click("forced_accept");
    const liquid = await metric("forced_liquid");
    await liquid.getByText(language === "ru" ? "13 г" : "13 g", { exact: true }).waitFor();
    assert.equal(await (await metric("forced_required")).count(), 0);
    await click("forced_balance");
    assert.equal(await cylinder.evaluate((node) => node.value), "__none__");
    await choose(cylinder, short);
    await incomplete.waitFor();
    await low.waitFor({ state: "hidden" });
    await openGas();
    await targetHeadspace.fill("5");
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
      [5, undefined, undefined, 5],
    );
    for (const write of writes) {
      assert.doesNotMatch(JSON.stringify(write), /cylinder_|debit|gas_inventory/);
      assert.equal(write.session.id, "forced-a");
      if (write.forced_co2_inputs) assert.equal(write.forced_co2_inputs.initial_temperature_c, 12);
    }

    if (enlarged) {
      await openGas();
      const bounds = await editor.locator(".forced-editor").evaluate((root) => {
        const region = root.getBoundingClientRect();
        const controls = [
          ...root.querySelectorAll(".decimal, .actions > ha-button, ha-select, section p"),
        ].filter((node) => node.checkVisibility());
        const violations = [];
        for (const node of controls) {
          const box = node.getBoundingClientRect();
          if (
            box.left < region.left - 1 ||
            box.right > region.right + 1 ||
            (node.clientWidth && node.scrollWidth > node.clientWidth + 1)
          ) {
            violations.push(node.textContent.trim());
          }
        }
        const fields = controls.filter((node) => node.classList.contains("decimal"));
        return {
          violations,
          fields: fields.length,
          material: fields.every((node) => node.classList.contains("material")),
          headingFont: getComputedStyle(fields[0].querySelector(".heading")).fontSize,
        };
      });
      assert.deepEqual(bounds.violations, []);
      assert.ok(bounds.fields >= 8 && bounds.material);
      assert.equal(bounds.headingFont, "28px");
    }

    async function check() {
      assert.equal(await (await field("forced_target_temperature_c")).inputValue(), "4");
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
