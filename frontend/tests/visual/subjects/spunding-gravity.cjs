const assert = require("node:assert/strict");

module.exports = {
  async open(page, url, language, dark, precision = false, themeTransitions = false) {
    assert.ok(!themeTransitions || precision);
    const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
    if (dark) params.set("dark", "");
    await page.addInitScript((precision) => {
      if (precision) {
        window.precisionCharts = {};
        window.precisionQueries = [];
        window.Apex = {
          chart: {
            events: {
              beforeMount(chart, { config }) {
                const host = chart.el.closest('[role="img"]');
                const unit = (Array.isArray(config.yaxis) ? config.yaxis[0] : config.yaxis).title
                  .text;
                const count = (window.precisionCharts[unit]?.count ?? 0) + 1;
                window.precisionCharts[unit] = {
                  count,
                  mode: config.theme.mode,
                  ...JSON.parse(
                    JSON.stringify({
                      series: config.series,
                      min: config.xaxis.min,
                      max: config.xaxis.max,
                    }),
                  ),
                  host,
                };
              },
            },
          },
        };
      }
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
    }, precision);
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
      const ended = precision ? "2026-10-25T04:00:00Z" : "2026-10-25T02:00:00Z";
      const measured = "2026-10-25T01:30:00Z";
      const seconds = (iso) => Date.parse(iso) / 1000;
      const temperature = "sensor.portion_a_temperature_long_sensor_name_for_cellar_history";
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
          if (
            precision &&
            /^(history\/|recorder\/|brewery\/carbonation\/calculate)/.test(message.type)
          )
            window.precisionQueries.push(structuredClone(message));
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
            if (precision)
              response.regulator_intervals = {
                "spunding-a": [
                  { started_at: started, ended_at: "2026-10-25T01:15:00Z", pressure_bar: 0.454321 },
                  {
                    started_at: "2026-10-25T01:45:00Z",
                    ended_at: "2026-10-25T02:15:00Z",
                    pressure_bar: 0.764321,
                  },
                ],
              };
            response.batch.carbonations = [
              {
                id: "spunding-a",
                method: "spunding",
                started_at: started,
                ended_at: ended,
                fermentation_anchor_id: "anchor-a",
                ...(precision && {
                  target_vols: 2.4,
                  spunding_assignments: [
                    {
                      id: "valve",
                      source_id: "valve",
                      started_at: started,
                      ended_at: "2026-10-25T02:45:00Z",
                    },
                  ],
                  temperature_assignments: [
                    { id: "temp", source_id: temperature, started_at: started },
                  ],
                }),
                facts: [
                  { id: "sample", kind: "gravity_reading", at: measured, sg_20_20: 1.021 },
                  ...(precision
                    ? [
                        {
                          id: "setting",
                          kind: "spunding_setting",
                          at: "2026-10-25T02:20:00Z",
                          pressure_bar: 0.887654,
                          spunding_assignment_id: "valve",
                        },
                        {
                          id: "pressure",
                          kind: "pressure_reading",
                          at: "2026-10-25T02:30:00Z",
                          pressure_bar: 0.225555,
                        },
                      ]
                    : []),
                ],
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
                    {
                      start: Date.parse(started),
                      end: Date.parse(started) + 3600000,
                      mean: 12.345678,
                    },
                    {
                      start: Date.parse(started) + 3600000,
                      end: Date.parse(started) + 7200000,
                      mean: 14.678912,
                    },
                  ],
                }
              : {};
          }
          if (
            precision &&
            message.type === "brewery/carbonation/calculate" &&
            message.temperatures_c
          ) {
            if (JSON.stringify(message.temperatures_c) !== "[12.345678,14.678912]")
              throw Error("Rounded chart input");
            return { pressure_series_bar: [0.123456, 0.356789] };
          }
          return client.callWS(message);
        },
      };
    }, precision);
    await card.locator(".batches ha-list-item-button").first().click();
    await card.locator("#batch-tab-carbonation").click();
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
      const charts = [
        ["bar", await label("pressure"), ["0.12"], 2, "0.8"],
        ["°C", await label("telemetry"), ["12.3", "14.7"], 1, "12.5"],
        ["SG", await label("gravity_history"), ["1.0190"], 4],
      ];
      const longSensor = "sensor.portion_a_temperature_long_sensor_name_for_cellar_history";
      const temperatureName = longSensor + " · " + (await label("recorder_hourly"));
      const time = (value) => Date.parse("2026-10-25T" + value + ":00Z");
      const trace = (name, type, points) => ({
        name,
        type,
        data: points.map(([at, y]) => ({ x: time(at), y })),
      });
      const expected = {
        bar: {
          min: time("01:00"),
          max: time("02:45"),
          series: [
            trace(await label("regulator_setting"), "line", [
              ["01:00", 0.454321],
              ["01:15", 0.454321],
              ["01:15", null],
              ["01:45", 0.764321],
              ["02:15", 0.764321],
            ]),
            trace(await label("spunding_setting"), "line", [
              ["02:20", 0.887654],
              ["02:45", 0.887654],
              ["02:45", null],
            ]),
            trace(await label("pressure_reading"), "scatter", [["02:30", 0.225555]]),
            trace(await label("recommendation"), "scatter", [
              ["01:00", 0.123456],
              ["02:00", 0.356789],
            ]),
          ],
        },
        "°C": {
          min: time("01:00"),
          max: time("02:00"),
          series: [
            trace(temperatureName, "scatter", [
              ["01:00", 12.345678],
              ["02:00", 14.678912],
            ]),
          ],
        },
        SG: {
          min: time("01:25"),
          max: time("01:30"),
          series: [
            trace(await label("gravity_manual"), "scatter", [["01:30", 1.021]]),
            trace(recorder, "scatter", [["01:25", 1.019]]),
          ],
        },
      };
      async function checkNumbers(separator) {
        for (const [unit, name, tooltips, digits, fractionalTick] of charts) {
          const plot = editor.getByRole("img", { name, exact: true });
          const markers = plot.locator(".apexcharts-series-markers .apexcharts-marker");
          const tip = plot.locator(".apexcharts-tooltip.apexcharts-active");
          await page
            .waitForFunction((unit) => window.precisionCharts[unit]?.host?.isConnected, unit, {
              timeout: 5000,
            })
            .catch(async (error) => {
              throw new Error(
                JSON.stringify(
                  await page.evaluate(() => ({
                    keys: Object.keys(window.precisionCharts),
                    apex: Object.keys(window.Apex),
                    queries: window.precisionQueries,
                    charts: [
                      ...document
                        .querySelector("brewery-card")
                        .shadowRoot.querySelectorAll(".apexcharts-canvas"),
                    ].map((node) => node.closest('[role="img"]')?.ariaLabel),
                  })),
                ),
                { cause: error },
              );
            });
          const series = await page.evaluate((unit) => {
            const { series, min, max } = window.precisionCharts[unit];
            return { series, min, max };
          }, unit);
          assert.deepEqual(series, expected[unit]);
          const axis = await plot.locator(".apexcharts-yaxis-texts-g text").allTextContents();
          assert.ok(axis.length > 1);
          if (fractionalTick)
            assert.ok(axis.includes(fractionalTick.replace(".", separator)), JSON.stringify(axis));
          const visibleTicks = await plot.evaluate((node) => {
            const card = node.getRootNode().host.getBoundingClientRect();
            const svg = node.querySelector(".apexcharts-svg").getBoundingClientRect();
            return Array.from(
              node.querySelectorAll(
                ".apexcharts-yaxis-texts-g text, .apexcharts-xaxis-texts-g text",
              ),
            ).flatMap((label) => {
              const bounds = label.getBoundingClientRect();
              const style = getComputedStyle(label);
              if (
                !label.textContent.trim() ||
                !bounds.width ||
                !bounds.height ||
                style.visibility === "hidden" ||
                style.opacity === "0"
              )
                return [];
              const inside = [card, svg].every(
                (box) =>
                  bounds.left >= box.left - 1 &&
                  bounds.right <= box.right + 1 &&
                  bounds.top >= box.top - 1 &&
                  bounds.bottom <= box.bottom + 1,
              );
              return [
                {
                  axis: label.closest(".apexcharts-yaxis-texts-g") ? "y" : "x",
                  number: label.textContent,
                  inside,
                },
              ];
            });
          });
          assert.ok(
            visibleTicks.every(({ inside }) => inside),
            JSON.stringify(visibleTicks),
          );
          if (fractionalTick)
            assert.ok(
              visibleTicks.some(
                ({ axis, number }) =>
                  axis === "y" && number === fractionalTick.replace(".", separator),
              ),
            );

          const decimal = separator === "." ? "\\." : ",";
          const pattern = new RegExp(
            unit === "SG" ? `^-?\\d+${decimal}\\d{4}$` : `^-?\\d+(?:${decimal}\\d{1,${digits}})?$`,
          );
          assert.ok(
            axis.every((value) => pattern.test(value)),
            JSON.stringify(axis),
          );
          const candidates =
            unit === "°C"
              ? await markers.all()
              : unit === "SG"
                ? [markers.last()]
                : [markers.nth(-2)];
          for (const [index, marker] of candidates.entries()) {
            await marker.hover({ timeout: 5000 });
            const value = tip.locator(".apexcharts-tooltip-text-y-value");
            const formatted = tooltips[index].replace(".", separator);
            await value
              .filter({ hasText: new RegExp("^" + formatted.replace(".", "\\.") + "$") })
              .waitFor({ timeout: 5000 });
            if (unit === "°C") {
              assert.equal(
                (await tip.locator(".apexcharts-tooltip-text-y-label").innerText()).trim(),
                temperatureName + ":",
              );
            }
            const bounds = await tip.evaluate((node) => {
              const plot = node.closest('[role="img"]').getBoundingClientRect();
              const outer = node.getBoundingClientRect();
              const title = node.querySelector(".apexcharts-tooltip-title");
              const contents = [
                title,
                ...node.querySelectorAll(".apexcharts-tooltip-text-y-group"),
              ];
              return {
                title: title.textContent.trim(),
                textSize: parseFloat(
                  getComputedStyle(node.querySelector(".apexcharts-tooltip-text-y-value")).fontSize,
                ),
                inside:
                  outer.width > 0 &&
                  outer.height > 0 &&
                  outer.left >= plot.left - 1 &&
                  outer.right <= plot.right + 1 &&
                  outer.top >= plot.top - 1 &&
                  outer.bottom <= plot.bottom + 1,
                readable: contents.every((part) => {
                  const rect = part.getBoundingClientRect();
                  return (
                    rect.width > 0 &&
                    rect.height > 0 &&
                    rect.right <= outer.right + 1 &&
                    rect.bottom <= outer.bottom + 1 &&
                    part.scrollWidth <= part.clientWidth + 1
                  );
                }),
              };
            });
            assert.ok(
              bounds.title && bounds.textSize >= 20 && bounds.inside && bounds.readable,
              JSON.stringify({ unit, bounds }),
            );
          }
        }
      }
      const initialSeparator = language === "en" ? "," : ".";
      const changedSeparator = language === "en" ? "." : ",";
      const initialMode = dark ? "dark" : "light";
      const mounts = () =>
        page.evaluate(() =>
          Object.fromEntries(
            Object.entries(window.precisionCharts).map(([unit, { count, mode }]) => [
              unit,
              { count, mode },
            ]),
          ),
        );
      const canvases = card.locator(".apexcharts-canvas");
      async function verifyTransition(previous, oldCanvases, mode, separator) {
        assert.equal(oldCanvases.length, charts.length);
        await page.waitForFunction(
          (nodes) => nodes.every((node) => !node.isConnected),
          oldCanvases,
        );
        await checkNumbers(separator);
        const expectedMounts = Object.fromEntries(
          charts.map(([unit]) => [unit, { count: previous[unit].count + 1, mode }]),
        );
        assert.deepEqual(await mounts(), expectedMounts);
        assert.equal(await canvases.count(), charts.length);
        for (const [, name] of charts) {
          const canvas = editor
            .getByRole("img", { name, exact: true })
            .locator(`.apexcharts-canvas.apexcharts-theme-${mode}`);
          assert.equal(await canvas.count(), 1);
        }
        assert.deepEqual(await page.evaluate(() => window.precisionQueries), queries);
      }
      await checkNumbers(initialSeparator);
      const queries = await page.evaluate(() => structuredClone(window.precisionQueries));
      assert.ok(
        queries.some(
          (request) =>
            request.type === "recorder/statistics_during_period" &&
            request.statistic_ids.includes(longSensor),
        ),
      );
      assert.ok(
        queries.some(
          (request) =>
            request.type === "brewery/carbonation/calculate" &&
            JSON.stringify(request.temperatures_c) === "[12.345678,14.678912]",
        ),
      );
      const beforeLocale = themeTransitions ? await mounts() : undefined;
      const canvasesBeforeLocale = themeTransitions ? await canvases.elementHandles() : [];
      await card.evaluate(
        (node, format) => {
          const client = window.spundingFixtureClient;
          node.hass = { ...client, locale: { ...client.locale, number_format: format } };
        },
        language === "en" ? "comma_decimal" : "decimal_comma",
      );
      if (beforeLocale)
        await verifyTransition(beforeLocale, canvasesBeforeLocale, initialMode, changedSeparator);
      else await checkNumbers(changedSeparator);
      const beforeChurn = themeTransitions ? await mounts() : undefined;
      const chartsBeforeChurn = await card.locator(".apexcharts-canvas").elementHandles();
      await card.evaluate((node) => {
        const client = window.spundingFixtureClient;
        node.hass = {
          ...client,
          states: { ...client.states, "sensor.unrelated": { state: "changed" } },
        };
      });
      await checkNumbers(changedSeparator);
      assert.deepEqual(await page.evaluate(() => window.precisionQueries), queries);
      const canvas = card.locator(".apexcharts-canvas");
      assert.equal(chartsBeforeChurn.length, 3);
      assert.equal(await canvas.count(), chartsBeforeChurn.length);
      for (const [index, original] of chartsBeforeChurn.entries()) {
        assert.ok(
          await canvas.nth(index).evaluate((node, previous) => node === previous, original),
          `Unrelated HA state recreated chart ${index}`,
        );
      }
      if (beforeChurn) {
        assert.deepEqual(await mounts(), beforeChurn);
        for (const darkMode of [!dark, dark]) {
          const previous = await mounts();
          const oldCanvases = await canvases.elementHandles();
          await card.evaluate((node, darkMode) => {
            const client = window.spundingFixtureClient;
            node.hass = { ...client, themes: { ...client.themes, darkMode } };
          }, darkMode);
          await verifyTransition(
            previous,
            oldCanvases,
            darkMode ? "dark" : "light",
            changedSeparator,
          );
        }
      }
    }
    return { card, check };
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
