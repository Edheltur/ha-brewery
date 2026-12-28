const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark, precision = false) {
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
    if (precision) {
      await card.evaluate((node) => {
        document.documentElement.style.fontSize = node.style.fontSize = "20px";
        node.style.setProperty("--ha-font-size-m", "20px");
      });
    }
    await card.evaluate((node, precision) => {
      const client = window.spundingFixtureClient;
      const entity = "sensor.portion_a_sg";
      const started = "2026-10-25T01:00:00Z";
      const ended = "2026-10-25T02:00:00Z";
      const measured = "2026-10-25T01:30:00Z";
      const seconds = (iso) => Date.parse(iso) / 1000;
      const temperature = "sensor.portion_a_temperature";
      node.hass = {
        ...client,
        ...(precision && {
          locale: {
            ...client.locale,
            number_format: client.language === "en" ? "decimal_comma" : "comma_decimal",
          },
        }),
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
                ...(precision && {
                  target_vols: 2.4,
                  temperature_assignments: [
                    { id: "temp", source_id: temperature, started_at: started },
                  ],
                }),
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
            if (message.entity_ids[0] === temperature) return {};
            return {
              [entity]: [{ lu: seconds(measured) - 300, s: precision ? "1.019" : "1.0192" }],
            };
          }
          if (message.type === "recorder/statistics_during_period") {
            return message.statistic_ids[0] === temperature
              ? {
                  [temperature]: [
                    { start: Date.parse(started), end: Date.parse(ended), mean: 12.345678 },
                  ],
                }
              : {};
          }
          if (
            precision &&
            message.type === "brewery/carbonation/calculate" &&
            message.temperatures_c
          ) {
            if (JSON.stringify(message.temperatures_c) !== "[12.345678]")
              throw Error("Rounded chart input");
            return { pressure_series_bar: [0.123456] };
          }
          return client.callWS(message);
        },
      };
    }, precision);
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
    if (precision) {
      const expected = [
        [await label("pressure"), "0.12", "1.5"],
        [await label("telemetry"), "12.3", "12.5"],
        [await label("gravity_history"), "1.0190", null],
      ];
      async function checkNumbers(separator) {
        const numeric = (text) => text.replace(".", separator);
        for (const [name, tooltip, tick] of expected) {
          const plot = editor.getByRole("img", { name, exact: true });
          const markers = plot.locator(".apexcharts-series-markers .apexcharts-marker");
          await markers.first().waitFor();
          const seen = [];
          for (const marker of await markers.all()) {
            await page.mouse.move(0, 0);
            await marker.hover({ force: true });
            const active = plot.locator(
              ".apexcharts-tooltip.apexcharts-active .apexcharts-tooltip-text-y-value",
            );
            await active
              .first()
              .waitFor({ state: "visible", timeout: 1000 })
              .catch(() => {});
            const values = await active.allTextContents();
            seen.push(...values);
            if (seen.includes(numeric(tooltip))) break;
          }
          assert.ok(seen.includes(numeric(tooltip)), JSON.stringify({ name, tooltip, seen }));
          const axis = await plot.locator(".apexcharts-yaxis-texts-g text").allTextContents();
          assert.ok(axis.length > 1);
          if (tick) assert.ok(axis.includes(numeric(tick)), JSON.stringify(axis));
          else
            assert.ok(
              axis.every((value) =>
                value.match(separator === "," ? /^-?\d+,\d{4}$/ : /^-?\d+\.\d{4}$/),
              ),
            );
          const bounds = await plot.evaluate((node) => {
            const edge = node.getBoundingClientRect().right;
            return {
              width: node.clientWidth,
              scroll: node.scrollWidth,
              font: getComputedStyle(
                node.querySelector(
                  ".apexcharts-tooltip.apexcharts-active .apexcharts-tooltip-text-y-value",
                ),
              ).fontSize,
              overflow: [...node.querySelectorAll("*")]
                .filter((child) => child.getBoundingClientRect().right > edge + 1)
                .slice(0, 12)
                .map((child) => String(child.getAttribute("class"))),
            };
          });
          assert.ok(
            bounds.width > 0 && bounds.scroll <= bounds.width + 1 && parseFloat(bounds.font) >= 20,
            JSON.stringify({ name, bounds }),
          );
        }
      }
      await checkNumbers(language === "en" ? "," : ".");
      await card.evaluate(
        (node, format) => {
          const client = window.spundingFixtureClient;
          node.hass = { ...client, locale: { ...client.locale, number_format: format } };
        },
        language === "en" ? "comma_decimal" : "decimal_comma",
      );
      await checkNumbers(language === "en" ? "." : ",");
    }
    return { card, check };
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
