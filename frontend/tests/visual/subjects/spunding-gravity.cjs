const assert = require("node:assert/strict");

function installWorkflow(node) {
  const client = window.spundingFixtureClient;
  const started = "2026-10-25T01:00:00Z";
  const measured = "2026-10-25T01:30:00Z";
  const entity = "sensor.portion_a_sg";
  const temperature = "sensor.portion_a_temperature_long_sensor_name_for_cellar_history";
  const other = {
    id: "other",
    method: "spunding",
    started_at: started,
    destination: "Portion B",
    facts: [],
  };
  const portions = [other];
  const requests = [];
  const results = [];
  const readbacks = [];
  let revision = 5;
  const stageByCommand = {
    start_spunding: "setting_spunding",
    confirm_spunding: "spunding",
    check: "checking",
    continue_spunding: "spunding",
    finish: "completed",
  };
  let heldRead;
  window.holdSpundingRead = () => {
    const gate = Promise.withResolvers();
    heldRead = gate.promise;
    window.releaseSpundingRead = gate.resolve;
  };
  window.spundingRun = { requests, results, readbacks };
  const projection = (row) => {
    const entry = row.process_execution?.entries.at(-1);
    if (!entry)
      return {
        commands: [
          { name: "adopt_spunding", stages: ["setting_spunding", "spunding", "checking"] },
        ],
      };
    const skipped = row.facts?.some((fact) => fact.stage_entry_id === entry.id)
      ? []
      : ["check_pressure"];
    const commands = {
      setting_spunding: [{ name: "confirm_spunding" }],
      spunding: [{ name: "check" }],
      checking: [
        { name: "continue_spunding", skipped_actions: skipped },
        { name: "finish", skipped_actions: skipped },
      ],
      completed: [],
    };
    return { stage: entry.stage, entered_at: entry.at, commands: commands[entry.stage] };
  };
  const workflowSnapshot = (id) =>
    structuredClone({
      revision,
      devices: [],
      transferred_volume_l: 30,
      batch: {
        id,
        brew: {
          journal: [
            {
              type: "transfer",
              id: "anchor-a",
              name: "Portion A",
              fermentation_batch_id: "a",
              fermentation_entry_id: "entry-a",
            },
          ],
        },
        carbonations: portions,
      },
      spunding_processes: Object.fromEntries(portions.map((row) => [row.id, projection(row)])),
    });
  const forWorkflow = (wire) => {
    const message = JSON.parse(JSON.stringify(wire));
    const { type, batch_id, session_id, command, payload, session, expected_revision } = message;
    requests.push(structuredClone(message));
    if (type.endsWith("/get")) {
      const result = workflowSnapshot(batch_id);
      readbacks.push(result);
      const gate = heldRead;
      heldRead = undefined;
      return gate ? gate.then(() => result) : result;
    }
    if (expected_revision !== revision) throw Error("Unexpected spunding revision");
    const index = portions.findIndex((row) => row.id === session_id);
    const row = index < 0 ? structuredClone(payload.session) : portions[index];
    const at = new Date().toISOString();
    const previous = row.process_execution?.entries.at(-1);
    if (type.endsWith("/save")) {
      const fact = { ...session.facts.at(-1) };
      if (
        previous?.stage === "checking" &&
        fact.kind === "pressure_reading" &&
        !row.facts.some(({ id }) => id === fact.id)
      )
        fact.stage_entry_id = previous.id;
      portions[index] = { ...session, facts: [...session.facts.slice(0, -1), fact] };
    } else {
      const stage = command === "adopt_spunding" ? payload.stage : stageByCommand[command];
      if (!stage) throw Error("Unexpected spunding command");
      const reading =
        previous && row.facts?.findLast((fact) => fact.stage_entry_id === previous.id);
      const skipped = previous?.stage === "checking" && !reading ? ["check_pressure"] : [];
      const entry = { id: payload.entry_id, stage, at, command, skipped };
      if (command === "confirm_spunding" && payload.pressure_bar !== undefined) {
        entry.effect_fact = {
          id: "setup-setting",
          at,
          kind: "spunding_setting",
          pressure_bar: payload.pressure_bar,
        };
        (row.facts ??= []).push(entry.effect_fact);
      }
      if (command === "finish") {
        row.ended_at = at;
        row.final_measurements = reading
          ? { pressure_bar: reading.pressure_bar, temperature_c: reading.temperature_c }
          : {};
        if (payload.note) row.final_measurements.note = payload.note;
        if (reading) entry.final_fact = reading;
      }
      (row.process_execution ??= {
        process: { initial_stage: "preparing", stages: [] },
        entries: [],
      }).entries.push(entry);
      if (index < 0) portions.push(row);
    }
    revision++;
    const response = workflowSnapshot(batch_id);
    results.push(response);
    return response;
  };
  node.hass = {
    ...client,
    states: {
      [entity]: { state: "1.0192", last_updated: measured },
      [temperature]: {
        state: "12.5",
        last_updated: new Date().toISOString(),
        attributes: { device_class: "temperature", unit_of_measurement: "°C" },
      },
    },
    async callWS(message) {
      if (/^brewery\/carbonation\/(get|save|execute)$/.test(message.type))
        return forWorkflow(message);
      if (message.type === "fermentation/batches")
        return {
          recorder: false,
          batches: [
            {
              id: "a",
              device: "a-device",
              roles: { sg: entity, temperature },
              start: Date.parse(started) / 1000,
              end: null,
            },
          ],
        };
      return client.callWS(message);
    },
  };
}

module.exports = {
  async open(
    page,
    url,
    language,
    dark,
    precision = false,
    themeTransitions = false,
    workflow = false,
  ) {
    assert.ok(!themeTransitions || precision);
    const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
    if (dark) params.set("dark", "");
    if (workflow) params.set("carbonationNavigation", "");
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
    const openEditor = async () => {
      await card.locator(".batches ha-list-item-button").first().click();
      await card.locator("#batch-tab-carbonation").click();
      return {
        card,
        editor: card.locator("fieldset.carbonation"),
        label: (key) => page.evaluate((name) => fixture.message(`carbonation.${name}`), key),
      };
    };
    if (workflow) {
      await card.evaluate(installWorkflow);
      return openEditor();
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
                  {
                    started_at: started,
                    ended_at: "2026-10-25T01:15:00Z",
                    pressure_bar: 0.454321,
                  },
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
    const { editor, label } = await openEditor();
    await editor.getByRole("button", { name: await label("new"), exact: true }).click();
    await editor
      .locator('ha-list-item-button [slot="headline"]')
      .getByText(await label("spunding_method"), { exact: true })
      .click();
    await editor.getByRole("button", { name: await label("cancel"), exact: true }).click();
    await page.locator("brewery-card .navigation ha-button").first().click();
    await editor
      .getByRole("button", { name: /Spunding|Шпунтование/ })
      .first()
      .click();
    const more = await page.evaluate(() => fixture.message("brew.messages.more_actions"));
    await editor.getByRole("button", { name: more, exact: true }).click();
    await editor.getByText(await label("open_charts"), { exact: true }).click();
    const selectQuantity = async (index) => {
      const button = editor.locator(".quantity-picker ha-button").nth(index);
      if ((await button.getAttribute("aria-pressed")) !== "true") await button.click();
    };
    await selectQuantity(2);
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
        for (const [index, [unit, name, tooltips, digits, fractionalTick]] of charts.entries()) {
          await selectQuantity(index);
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
        assert.equal(oldCanvases.length, 1);
        await page.waitForFunction(
          (nodes) => nodes.every((node) => !node.isConnected),
          oldCanvases,
        );
        await checkNumbers(separator);
        const current = await mounts();
        for (const [unit] of charts) {
          assert.ok(current[unit].count > previous[unit].count);
          assert.equal(current[unit].mode, mode);
        }
        assert.equal(await canvases.count(), 1);
        assert.equal(
          await editor.locator(`.apexcharts-canvas.apexcharts-theme-${mode}`).count(),
          1,
        );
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
      await check();
      assert.deepEqual(await page.evaluate(() => window.precisionQueries), queries);
      const canvas = card.locator(".apexcharts-canvas");
      assert.equal(chartsBeforeChurn.length, 1);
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
  async workflow(page, url, language) {
    page.setDefaultTimeout(9000);
    const dark = language === "ru";
    const { card, editor, label } = await this.open(page, url, language, dark, false, false, true);
    const button = async (key) =>
      editor.getByRole("button", { name: await label(key), exact: true });
    const text = async (key) => editor.getByText(await label(key), { exact: true });
    const click = async (key) => (await button(key)).click();
    const screen = async (stage, metrics, operations, transitions) => {
      const expected = async (keys) =>
        Promise.all(
          keys.map(async (key) =>
            (await label(key)).replace(/, (?:bar|бар|°C|vols|L|л|g|г)$/i, ""),
          ),
        );
      const labels = (selector) =>
        editor
          .locator(selector)
          .allTextContents()
          .then((items) => items.map((item) => item.trim()));
      await editor
        .locator(".working-stage")
        .getByRole("heading", {
          name: await label(stage),
          exact: true,
        })
        .waitFor();
      assert.deepEqual(await labels(".working-metrics dt"), await expected(metrics));
      assert.deepEqual(
        await labels("section ha-list-item-button [slot=headline]"),
        await expected(operations),
      );
      assert.deepEqual(await labels(".transitions ha-button"), await expected(transitions));
    };
    const equipmentMetrics = [
      "target",
      "recommendation",
      "temperature",
      "recorded_spunding_setting",
    ];
    const readingMetrics = [
      "target",
      "recommendation",
      "last_pressure",
      "temperature",
      "gravity_linked",
      "gravity_manual",
      "recorded_spunding_setting",
    ];

    const metric = async (key) =>
      editor
        .locator(".metric-card")
        .filter({ has: page.getByText(await label(key), { exact: true }) })
        .locator("dd")
        .first();
    const finalPressure = async () =>
      editor
        .locator(".metric-card")
        .filter({
          has: page.getByText((await label("final_pressure")).replace(/, (bar|бар)$/, ""), {
            exact: true,
          }),
        })
        .locator("dd:not(.hint)");
    const field = async (key) => editor.getByLabel(await label(key), { exact: true });
    const chooseAnchor = async (value) => {
      const selector = editor.locator(".fields > ha-selector").first().locator("ha-select");
      await selector.locator("ha-picker-field").getByRole("button").click();
      const option = await selector.evaluate(
        (node, value) => node.options.find((item) => item.value === value).label,
        value,
      );
      await selector.locator("ha-dropdown-item").getByText(option, { exact: true }).click();
    };
    const writes = () =>
      page.evaluate(() => window.spundingRun.requests.filter((msg) => !msg.type.endsWith("/get")));
    const fact = async (kind, fields, inMenu = false) => {
      if (inMenu)
        await editor
          .locator("ha-dropdown-item")
          .getByText(await label(kind), { exact: true })
          .click();
      else await click(kind);
      const form = editor.locator("form");
      await form.waitFor();
      for (const [pattern, value] of fields) await form.getByLabel(pattern).fill(value);
      await click("save");
      await form.waitFor({ state: "hidden" });
    };
    const temperature = language === "ru" ? /^Температура пива/ : /^Beer temperature/;
    const pressure = language === "ru" ? /^Избыточное давление/ : /^Gauge pressure/;
    const actions = (key) => editor.getByRole("button", { name: key, exact: true }).click();
    const confirmSetup = async (value) => {
      await click("process_confirm_spunding");
      const control = await field("spunding_setting");
      await control.waitFor();
      assert.ok(
        await control.evaluate((node) => {
          for (let host = node.getRootNode().host; host; host = host.getRootNode().host)
            if (
              host.localName === "ha-input" &&
              customElements.get("ha-input") === host.constructor
            )
              return true;
          return false;
        }),
      );
      if (value === "0") {
        await control.and(page.locator("input:focus")).waitFor();
        const beforeCancel = await writes();
        await control.fill("-1");
        await click("process_confirm_spunding");
        await control.and(page.locator('input[aria-invalid="true"]:focus')).waitFor();
        assert.deepEqual(await writes(), beforeCancel);
        await click("cancel");
        const trigger = await button("process_confirm_spunding");
        await trigger.and(page.locator(":focus-within")).waitFor();
        await trigger.press("Enter");
        await control.waitFor();
        await page.evaluate(() => history.back());
        await trigger.and(page.locator(":focus-within")).waitFor();
        assert.deepEqual(await writes(), beforeCancel);
        await click("process_confirm_spunding");
      }
      if (value !== undefined) await control.fill(value);
      await click("process_confirm_spunding");
      await (await button("process_check")).waitFor();
    };
    assert.ok(
      [320, 360].includes(await card.evaluate((node) => node.getBoundingClientRect().width)),
    );
    await click("new");
    await page.evaluate(() => registerPrimingControls());
    await editor
      .locator('ha-list-item-button [slot="headline"]')
      .getByText(await label("spunding_method"), { exact: true })
      .click();
    await chooseAnchor("anchor-a");
    const equipment = editor.locator("form ha-expansion-panel").last();
    await equipment.evaluate((node) => (node.expanded = true));
    const sensor = equipment.locator("ha-selector");
    await page.waitForFunction(
      (element) =>
        element.value === "sensor.portion_a_temperature_long_sensor_name_for_cellar_history",
      await sensor.elementHandle(),
      { timeout: 9000 },
    );
    const destination = editor.locator("form ha-input").first();
    assert.equal(await destination.evaluate((node) => node.label), await label("destination"));
    await destination.locator("input").fill("Portion A new");
    await click("start");
    await (await button("process_confirm_spunding")).waitFor();
    const heading = editor.locator("h4");
    assert.match(await heading.innerText(), /Portion A new/);
    await editor
      .getByText(/12[.,]5\s*°C/)
      .first()
      .waitFor();

    await screen("process_setting_spunding", equipmentMetrics, [], ["process_confirm_spunding"]);
    await confirmSetup("0");
    await screen(
      "process_spunding",
      readingMetrics,
      ["pressure_reading", "spunding_setting", "gravity_reading"],
      ["process_check"],
    );
    await editor
      .getByText(/1[.,]0192/)
      .first()
      .waitFor();
    await (await text("linked_gravity_freshness_unknown")).first().waitFor();
    await fact("gravity_reading", [[new RegExp(await label("gravity_manual")), "1.023"]]);
    await editor
      .getByText(/1[.,]0230/)
      .first()
      .waitFor();
    await (await button("spunding_setting")).click();
    await editor.locator("form").getByLabel(pressure).fill("0.8");
    await click("save");
    await (await button("spunding_setting")).waitFor();
    const overflow = await editor.evaluate((node) => node.scrollWidth - node.clientWidth);
    assert.ok(overflow <= 1, `spunding controls overflow by ${overflow}px`);

    await actions(await page.evaluate(() => fixture.message("brew.messages.more_actions")));
    // This temperature is a separate manual fact and must not satisfy a pressure check.
    await fact("temperature_reading", [[temperature, "14"]], true);
    await click("process_check");
    await (await button("process_continue_spunding")).waitFor();
    await screen(
      "process_checking",
      readingMetrics,
      ["pressure_reading"],
      ["process_finish", "process_continue_spunding"],
    );
    const stage = editor.locator(".working-stage");
    assert.equal(
      await stage
        .getByRole("heading", { name: await label("process_checking"), exact: true })
        .count(),
      1,
    );
    assert.equal(
      await stage.locator("ha-icon").evaluate((node) => node.icon),
      "mdi:clipboard-check-outline",
    );
    assert.equal(
      await editor.locator(".transitions ha-button[appearance=filled]").innerText(),
      await label("process_finish"),
    );
    assert.equal(
      await editor.locator(".transitions ha-button[appearance=outlined]").innerText(),
      await label("process_continue_spunding"),
    );
    await stage.locator("ha-icon ha-svg-icon").waitFor();
    const geometry = await editor.evaluate(async (node) => {
      const card = node.getRootNode().host;
      const previousFont = card.style.fontSize;
      const previousToken = card.style.getPropertyValue("--ha-font-size-m");
      card.style.fontSize = "28px";
      card.style.setProperty("--ha-font-size-m", "28px");
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const heading = node.querySelector(".working-stage h5");
      const button = node.querySelector("section ha-list-item-button");
      const bounds = node.getBoundingClientRect();
      const colors = getComputedStyle(heading);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d");
      function luminance(color) {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const channels = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((value) => {
          const s = value / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
      }
      const foreground = luminance(colors.color);
      const background = luminance(colors.getPropertyValue("--card-background-color").trim());
      const result = {
        font: parseFloat(colors.fontSize),
        overflow: node.scrollWidth - node.clientWidth,
        touchHeight: button.getBoundingClientRect().height,
        contrast:
          (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
        fits: [
          ...node.querySelectorAll(".working-metrics .metric-card, .transitions ha-button"),
        ].every((item) => {
          const rect = item.getBoundingClientRect();
          return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
        }),
      };
      card.style.fontSize = previousFont;
      card.style.setProperty("--ha-font-size-m", previousToken);
      return result;
    });
    assert.equal(geometry.font, 28);
    assert.ok(geometry.overflow <= 1 && geometry.fits, JSON.stringify(geometry));
    assert.ok(geometry.touchHeight >= 44 && geometry.contrast >= 4.5, JSON.stringify(geometry));
    assert.equal(await editor.locator("ha-expansion-panel").count(), 0);
    const more = await page.evaluate(() => fixture.message("brew.messages.more_actions"));
    await actions(more);
    await editor
      .locator("ha-dropdown-item")
      .getByText(await label("open_charts"), { exact: true })
      .click();
    await editor.getByRole("heading", { name: await label("charts"), exact: true }).waitFor();
    assert.equal(await stage.count(), 0);
    await card.locator(".navigation ha-button").first().click();
    await stage.waitFor();
    assert.equal(
      await editor
        .getByRole("button", { name: more, exact: true })
        .evaluate((node) => node.matches(":focus-within")),
      true,
    );
    await fact("pressure_reading", [
      [pressure, "0"],
      [temperature, "4"],
    ]);
    const pressureValue = await metric("last_pressure");
    assert.match((await pressureValue.innerText()).trim(), /^0(?:[.,]0+)?\s*(bar|бар)$/);
    const measured = await metric("last_pressure");
    const measuredCard = measured.locator("..");
    assert.match(await measuredCard.innerText(), /4\s*°C/);

    await click("process_continue_spunding");
    await (await button("process_check")).waitFor();
    await click("process_check");
    await (await button("process_finish")).waitFor();
    assert.equal(
      (await (await metric("last_pressure")).innerText()).trim(),
      await label("unknown"),
    );

    await click("process_finish");
    const warning = page.locator("brewery-transition-dialog");
    await warning.getByText(await label("process_warning"), { exact: true }).waitFor();
    const beforeCancel = await writes();
    await warning.locator('ha-button[slot="secondaryAction"]').click();
    await warning.waitFor({ state: "detached" });
    assert.deepEqual(await writes(), beforeCancel);
    await fact("pressure_reading", [
      [pressure, "0"],
      [temperature, "6"],
    ]);
    await click("process_finish");
    await (await button("process_finish")).waitFor({ state: "hidden" });
    assert.equal(await warning.count(), 0);
    const back = card.locator(".navigation ha-button").first();
    await back.click();
    await editor.locator("ha-list-item-button").filter({ hasText: "Portion A new" }).waitFor();
    await page.evaluate(() => history.forward());
    await (await finalPressure()).waitFor();

    const otherBeforeAdoption = await page.evaluate(
      () => window.spundingRun.results.at(-1).batch.carbonations[0],
    );
    assert.deepEqual(otherBeforeAdoption, {
      id: "other",
      method: "spunding",
      started_at: "2026-10-25T01:00:00Z",
      destination: "Portion B",
      facts: [],
    });
    await back.click();
    await editor.locator("ha-list-item-button").filter({ hasText: "Portion B" }).click();
    await click("process_adopt_spunding");
    await click("process_setting_spunding");
    await confirmSetup();
    assert.equal(
      (await (await metric("recorded_spunding_setting")).innerText()).trim(),
      await label("unknown"),
    );

    const { requests, results, readbacks } = await page.evaluate(() =>
      structuredClone(window.spundingRun),
    );
    const sent = await writes();
    assert.deepEqual(
      sent.map((msg) => msg.command ?? "save"),
      [
        "start_spunding",
        "confirm_spunding",
        "save",
        "save",
        "save",
        "check",
        "save",
        "continue_spunding",
        "check",
        "save",
        "finish",
        "adopt_spunding",
        "confirm_spunding",
      ],
    );
    const id = sent[0].session_id;
    assert.ok(id && id !== "other");
    assert.deepEqual(
      sent.map((msg) => [msg.session_id, msg.expected_revision]),
      sent.map((_, index) => [index < 11 ? id : "other", 5 + index]),
    );
    const start = sent[0].payload.session;
    assert.equal(start.method, "spunding");
    assert.equal(start.fermentation_anchor_id, "anchor-a");
    assert.deepEqual(start.facts, []);
    assert.deepEqual(
      start.temperature_assignments.map(({ source_id, started_at }) => [source_id, started_at]),
      [["sensor.portion_a_temperature_long_sensor_name_for_cellar_history", start.started_at]],
    );
    assert.deepEqual(
      sent
        .filter((msg) => msg.session)
        .map(({ session }) => {
          const fact = session.facts.at(-1);
          return [
            fact.kind,
            fact.pressure_bar ?? null,
            fact.temperature_c ?? null,
            fact.sg_20_20 ?? null,
          ];
        }),
      [
        ["gravity_reading", null, null, 1.023],
        ["spunding_setting", 0.8, null, null],
        ["temperature_reading", null, 14, null],
        ["pressure_reading", 0, 4, null],
        ["pressure_reading", 0, 6, null],
      ],
    );
    assert.notEqual(sent[5].payload.entry_id, sent[8].payload.entry_id);
    for (const [index, previous] of [
      [1, 0],
      [5, 1],
      [7, 5],
      [8, 7],
      [10, 8],
      [12, 11],
    ]) {
      assert.equal(sent[index].payload.from_entry_id, sent[previous].payload.entry_id);
      assert.equal(sent[index].confirm_skips, false);
    }
    assert.equal(sent[1].payload.pressure_bar, 0);
    assert.equal(sent[10].payload.note, undefined);
    assert.equal(sent[11].payload.stage, "setting_spunding");
    assert.deepEqual(Object.keys(sent[12].payload).sort(), ["entry_id", "from_entry_id"]);
    assert.deepEqual(results[10].batch.carbonations[1].final_measurements, {
      pressure_bar: 0,
      temperature_c: 6,
    });
    assert.deepEqual(results[12].batch.carbonations[0].facts, []);
    assert.equal(requests.filter(({ type }) => type.endsWith("/get")).length, readbacks.length);
    assert.deepEqual(
      readbacks.findLast((snapshot) => snapshot.revision === 16),
      results[10],
    );
    if (language === "en") {
      // The adopted portion has one fact, so the exact edited record is unambiguous.
      await fact("pressure_reading", [
        [pressure, "0"],
        [temperature, "4"],
      ]);
      const initialWrites = await writes();
      const originalFact = initialWrites.at(-1).session.facts[0];
      await actions(more);
      await editor.getByText(await label("open_journal"), { exact: true }).click();
      const entry = editor.locator(`[id="carbonation-fact-${originalFact.id}"]`);
      const trigger = entry.locator('ha-icon-button[slot="trigger"]');
      const originalTrigger = await trigger.elementHandle();
      const edit = async () => {
        await trigger.click();
        await entry
          .locator("ha-dropdown-item")
          .getByText(await label("edit_reading"), { exact: true })
          .click();
        await editor.locator("form").waitFor();
      };
      const restored = async () => {
        await trigger.waitFor();
        await page.waitForFunction(
          (node) => node.matches(":focus-within"),
          await trigger.elementHandle(),
        );
      };
      await edit();
      assert.equal(await originalTrigger.evaluate((node) => node.isConnected), false);
      await click("cancel");
      await restored();
      assert.deepEqual(await writes(), initialWrites);
      await page.evaluate(() => holdSpundingRead());
      const readsBefore = await page.evaluate(() => spundingRun.readbacks.length);
      await page.goForward();
      await page.waitForFunction((before) => spundingRun.readbacks.length > before, readsBefore);
      assert.equal(
        await editor.getByRole("heading", { name: await label("history"), exact: true }).count(),
        0,
      );
      await page.evaluate(() => fixture.reconnect());
      await editor.locator("form").waitFor();
      await page.evaluate(() => releaseSpundingRead());
      assert.equal(await editor.locator("form").getByLabel(pressure).inputValue(), "0");
      await page.goBack();
      await restored();
      assert.deepEqual(await writes(), initialWrites);
      await edit();
      await editor.locator("form").getByLabel(pressure).fill("0.42");
      await click("save");
      await restored();
      const corrections = (await writes()).slice(initialWrites.length);
      assert.equal(corrections.length, 1);
      const [correction] = corrections;
      assert.equal(correction.type, "brewery/carbonation/save");
      assert.equal(correction.session_id, "other");
      assert.equal(correction.expected_revision, initialWrites.at(-1).expected_revision + 1);
      assert.deepEqual(correction.session.facts, [{ ...originalFact, pressure_bar: 0.42 }]);
      assert.match(await entry.innerText(), /0\.42/);
      await back.click();
      await back.click();
      await editor.locator("ha-list-item-button").filter({ hasText: "Portion A new" }).click();
      await (await finalPressure()).waitFor();
      assert.equal(await entry.count(), 0);
      assert.deepEqual((await writes()).slice(initialWrites.length), corrections);
    }
    console.log("spunding-gravity", language, "EFSM controls and request sequence passed");
  },
  targets: {
    editor: { selector: "fieldset.carbonation", properties: ["width"] },
  },
};
