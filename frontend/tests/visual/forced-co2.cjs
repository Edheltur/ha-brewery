const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark) {
    const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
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
      };
      let revision = 5;
      const read = async (message) => {
        const response = await client.callWS({ ...message, type: "brewery/carbonation/get" });
        response.batch.carbonations = [structuredClone(session)];
        response.revision = revision;
        response.gas_inventory = [{ entity_id: "sensor.cylinder_a_gas_remaining", mass_g: 10 }];
        return response;
      };
      node.hass = {
        ...client,
        async callWS(message) {
          if (message.type === "brewery/carbonation/get") return read(message);
          if (message.type === "brewery/carbonation/forced_co2_preview") {
            if (
              message.inputs.initial_pressure_bar !== 1 ||
              message.inputs.headspace_target_l !== 5
            )
              throw new Error("Missing actual pressure or target headspace");
            return {
              model: "forced-co2-v1",
              limited_estimate: false,
              residual_vols: 2.1497298166,
              liquid_delta_g: 13.3051137593,
              gas_delta_g: -2.2179684199,
              required_g: 11.0871453394,
              excess_g: 0,
            };
          }
          if (message.type === "brewery/carbonation/save") {
            if (message.expected_revision !== revision) throw new Error("Unexpected revision");
            session = JSON.parse(JSON.stringify(message.session));
            revision++;
            return read(message);
          }
          return client.callWS(message);
        },
      };
    });
    await card.locator(".batches ha-list-item-button").first().click();
    const editor = card.locator("fieldset.carbonation");
    const label = (name) => page.evaluate((name) => fixture.message("carbonation." + name), name);
    const click = async (key) =>
      editor.getByRole("button", { name: await label(key), exact: true }).click();
    const field = async (key) => editor.getByLabel(await label(key), { exact: true });

    await click("new");
    await click("cancel");
    await editor.getByRole("button", { name: /#forced-a/ }).click();
    await click("forced_balance");
    for (const [key, value] of [
      ["initial_temperature_c", "12"],
      ["target_temperature_c", "4"],
      ["initial_pressure_bar", "1"],
      ["headspace_initial_l", "5"],
      ["headspace_target_l", "5"],
      ["initial_co2_fraction", "1"],
    ]) {
      await (await field("forced_" + key)).fill(value);
    }
    await (await field("priming_source")).selectOption("equilibrium");
    await click("forced_preview");
    const gasNeeded = language === "ru" ? /11 г/ : /11 g/;
    const actualMass = language === "ru" ? /Фактическая.*0 г/ : /Actual total.*0 g/;
    await editor.getByText(gasNeeded).waitFor();
    await click("forced_accept");
    await click("forced_balance");
    await (await field("forced_actual")).fill("0");
    await click("forced_save_actual");
    await editor.getByText(actualMass).waitFor();
    await click("forced_balance");
    await (await field("forced_cylinder")).selectOption("sensor.cylinder_a_gas_remaining");

    async function check() {
      assert.equal(await (await field("forced_actual")).inputValue(), "0");
      await editor.getByText(gasNeeded).waitFor();
      await editor.getByText(await label("forced_cylinder_low"), { exact: true }).waitFor();
      const bounds = await editor.evaluate((node) => ({
        width: node.clientWidth,
        scroll: node.scrollWidth,
        font: parseFloat(
          getComputedStyle(node.querySelector(".forced-volume-choice input")).fontSize,
        ),
      }));
      assert.ok(bounds.width > 0 && bounds.scroll <= bounds.width + 1, JSON.stringify(bounds));
      assert.ok(bounds.font >= 14);
    }

    await check();
    return { card, check };
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
