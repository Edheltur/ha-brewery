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
              window.spundingFixtureClient = client;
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
      const client = window.spundingFixtureClient;
      const entity = "sensor.portion_a_sg";
      const started = "2026-10-25T01:00:00Z";
      const ended = "2026-10-25T02:00:00Z";
      const measured = "2026-10-25T01:30:00Z";
      const seconds = (iso) => Date.parse(iso) / 1000;
      node.hass = {
        ...client,
        states: { [entity]: { state: "1.0192", last_updated: measured } },
        async callWS(message) {
          if (message.type === "brewery/carbonation/get") {
            const response = await client.callWS(message);
            response.batch.brew.journal = [
              {
                type: "transfer",
                id: "anchor-a",
                name: "Portion A",
                fermentation_batch_id: "a",
                fermentation_entry_id: "entry-a",
              },
            ];
            response.batch.carbonations = [
              {
                id: "spunding-a",
                method: "spunding",
                started_at: started,
                ended_at: ended,
                fermentation_anchor_id: "anchor-a",
                facts: [{ id: "sample", kind: "gravity_reading", at: measured, sg_20_20: 1.021 }],
              },
            ];
            return response;
          }
          if (message.type === "fermentation/batches") {
            return {
              recorder: true,
              batches: [
                {
                  id: "a",
                  device: "a-device",
                  roles: { sg: entity },
                  start: seconds(started),
                  end: seconds(ended),
                },
              ],
            };
          }
          if (message.type === "history/history_during_period") {
            return { [entity]: [{ lu: seconds(measured) - 300, s: "1.0192" }] };
          }
          if (message.type === "recorder/statistics_during_period") return {};
          return client.callWS(message);
        },
      };
    });
    await card.locator(".batches ha-list-item-button").first().click();
    const editor = card.locator("fieldset.carbonation");
    const label = (key) => page.evaluate((name) => fixture.message(`carbonation.${name}`), key);
    await editor.getByRole("button", { name: await label("new"), exact: true }).click();
    await editor.getByRole("button", { name: await label("cancel"), exact: true }).click();
    await editor
      .getByRole("button", { name: /Spunding|Шпунтование/ })
      .first()
      .click();
    const chart = editor.getByRole("img", { name: /Gravity history|История плотности/ });
    const recorder = await page.evaluate(() => fixture.message("carbonation.recorder_detail"));
    async function check() {
      await chart.getByText(recorder, { exact: true }).waitFor();
      const bounds = await chart.evaluate((node) => ({
        width: node.clientWidth,
        scroll: node.scrollWidth,
        font: parseFloat(getComputedStyle(node).fontSize),
      }));
      assert.ok(bounds.width > 0 && bounds.scroll <= bounds.width + 1, JSON.stringify(bounds));
      assert.ok(bounds.font >= 14);
      assert.ok(
        await chart
          .locator(".apexcharts-yaxis-texts-g")
          .getByText(/1[.,]\d{4}/)
          .count(),
      );
    }
    await check();
    return { card, check };
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
