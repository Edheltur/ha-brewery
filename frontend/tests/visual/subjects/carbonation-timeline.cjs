const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");

const minute = 60_000;
const durations = { session: 16 * minute, day: 24 * 60 * minute, seconds: 30_000 };

module.exports = async function timeline(page, url, width, language, name, profile) {
  const started = Date.parse("2026-12-26T09:15:00Z");
  const duration = durations[name];
  await page.addInitScript(() => {
    window.timeline = {};
    window.Apex = {
      chart: {
        events: {
          beforeMount(_chart, { config }) {
            window.timeline[config.yaxis[0].title.text] = {
              series: config.series,
              marks: config.annotations.xaxis,
              theme: config.theme.mode,
              x: [config.xaxis.min, config.xaxis.max],
              y: [config.yaxis[0].min, config.yaxis[0].max],
            };
          },
        },
      },
    };
    const define = customElements.define.bind(customElements);
    customElements.define = (name, component, options) => {
      if (name === "brewery-card") {
        const hass = Object.getOwnPropertyDescriptor(component.prototype, "hass");
        Object.defineProperty(component.prototype, "hass", {
          ...hass,
          set(client) {
            window.timelineClient = client;
            hass.set.call(this, client);
          },
        });
      }
      define(name, component, options);
    };
  });
  const dir = path.join("dist", "visual-comparison", "carbonation-timeline");
  await fs.mkdir(dir, { recursive: true });

  const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
  if (profile) params.set("carbonationNavigation", "");
  if (profile?.dark) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").first().waitFor();
  if (profile) {
    await card.evaluate((node) => {
      document.documentElement.style.fontSize = node.style.fontSize = "28px";
      node.style.setProperty("--ha-font-size-m", "28px");
    });
  }
  await card.evaluate(
    (node, { started, duration, profile }) => {
      const client = window.timelineClient;
      const at = (offset) => new Date(started + offset).toISOString();
      const session = {
        id: "timeline",
        method: "forced",
        started_at: at(0),
        ended_at: at(duration),
        final_measurements: { pressure_bar: 0.6, temperature_c: 4 },
        facts: [
          { id: "t", kind: "temperature_reading", at: at(0), temperature_c: 20 },
          {
            id: "p",
            kind: "pressure_reading",
            at: at((duration * 9) / 16),
            pressure_bar: 0.8,
            temperature_c: 4,
          },
          { id: "gas", kind: "co2_added", at: at((duration * 15) / 16) },
        ],
      };
      const source = "sensor.cellar_beer_temperature";
      const other = "sensor.reserve_beer_temperature";
      const friendly_name = "Temperature probe in the south conditioning cellar";
      const sensor = {
        id: "original-probe",
        source_id: source,
        started_at: at(0),
        ended_at: at(duration / 2),
      };
      if (profile) {
        session.target_vols = 2.4;
        session.temperature_assignments = [
          sensor,
          {
            id: "reserve-probe",
            source_id: other,
            started_at: at(duration / 2),
            ended_at: at(duration),
          },
        ];
        session.facts.push(
          {
            id: "unknown",
            kind: "temperature_reading",
            at: at(duration / 4),
            temperature_c: 12,
            temperature_assignment_id: sensor.id,
          },
          {
            id: "known",
            kind: "temperature_reading",
            at: at(duration / 2),
            temperature_c: 9,
            temperature_assignment_id: sensor.id,
            temperature_at: at(0),
          },
          {
            id: "gas-2",
            kind: "co2_added",
            at: at((duration * 15) / 16),
            pressure_before_bar: 0,
            pressure_after_bar: 0.9,
          },
        );
      }
      window.timelineCalls = [];
      const sparse = {
        ...session,
        id: "sparse",
        destination: "Sparse cellar",
        final_measurements: undefined,
        facts: session.facts.filter(({ id }) => ["t", "gas", "unknown", "known"].includes(id)),
      };
      node.hass = {
        ...client,
        states: profile
          ? {
              ...client.states,
              [source]: { attributes: { friendly_name } },
              [other]: { attributes: { friendly_name } },
            }
          : client.states,
        config: { ...client.config, time_zone: "Asia/Yekaterinburg" },
        async callWS(message) {
          if (profile) {
            window.timelineCalls.push(message.type);
            if (message.type === "brewery/carbonation/calculate" && message.temperatures_c) {
              return { pressure_series_bar: message.temperatures_c.map((t) => t / 10) };
            }
            if (
              message.type === "history/history_during_period" ||
              message.type === "recorder/statistics_during_period"
            )
              return {};
          }
          const result = await client.callWS(message);
          if (message.type === "brewery/carbonation/get") {
            result.batch.carbonations = profile ? [session, sparse] : [session];
          }
          return result;
        },
      };
    },
    { started, duration, profile },
  );
  await card.locator(".batches ha-list-item-button").first().click();
  await card.locator("#batch-tab-carbonation").click();
  const editor = card.locator("fieldset.carbonation");
  const label = (key) => page.evaluate((key) => fixture.message(`carbonation.${key}`), key);
  const more = await page.evaluate(() => fixture.message("brew.messages.more_actions"));
  const back = card.locator(".navigation ha-button").first();
  // Load the authoritative session list by opening and leaving the method picker.
  await editor.getByRole("button", { name: await label("new"), exact: true }).click();
  await editor.locator("[data-choice]").first().waitFor();
  await back.click();
  const openPage = async (key) => {
    await editor.getByRole("button", { name: more, exact: true }).click();
    await editor.getByText(await label(key), { exact: true }).click();
  };
  const quantity = async (index) => {
    const button = editor.locator(".quantity-picker ha-button").nth(index);
    if ((await button.getAttribute("aria-pressed")) !== "true") await button.click();
  };
  if (profile) {
    await editor.getByRole("button", { name: /Sparse cellar/ }).click();
    await openPage("open_charts");
    await editor
      .locator(".chart-values")
      .filter({ hasText: /1[.,]2/ })
      .waitFor();
    assert.equal(await editor.locator('div[role="img"][aria-label]').count(), 0);
    await quantity(1);
    assert.equal(await editor.locator(".chart-values").filter({ hasText: /12 °C/ }).count(), 1);
    await back.click();
    await back.click();
  }
  await editor.locator('[data-session-id="timeline"]').click();
  await openPage("open_charts");
  const pressure = editor.getByRole("img", { name: await label("pressure"), exact: true });
  const temperature = editor.getByRole("img", { name: await label("telemetry"), exact: true });
  const axis = (plot) => plot.locator(".apexcharts-xaxis-texts-g text");
  await axis(pressure).last().waitFor();
  assert.equal(await card.evaluate((node) => node.getBoundingClientRect().width), width);
  const pressureTicks = await axis(pressure).allTextContents();
  assert.equal(pressureTicks.length, 3);
  assert.equal(new Set(pressureTicks).size, 3);
  assert.ok(pressureTicks.every(Boolean));
  await quantity(1);
  await axis(temperature).last().waitFor();
  assert.deepEqual(await axis(temperature).allTextContents(), pressureTicks);
  assert.equal(await pressure.count(), 0);
  const expectedClock =
    name === "seconds"
      ? ["14:15:00", "14:15:15", "14:15:30"]
      : name === "day"
        ? ["14:15", "02:15", "14:15"]
        : ["14:15", "14:23", "14:31"];
  for (const [index, clock] of expectedClock.entries()) {
    assert.ok(pressureTicks[index].includes(clock), JSON.stringify(pressureTicks));
  }
  for (const [index, plot] of [pressure, temperature].entries()) {
    await quantity(index);
    await axis(plot).last().waitFor();
    const labels = await axis(plot).evaluateAll((nodes) =>
      nodes.map((node) => {
        const { left, right, top, bottom } = node.getBoundingClientRect();
        const svg = node.closest("svg").getBoundingClientRect();
        return {
          left,
          right,
          inside:
            left >= svg.left - 1 &&
            right <= svg.right + 1 &&
            top >= svg.top - 1 &&
            bottom <= svg.bottom + 1,
        };
      }),
    );
    assert.ok(
      labels.every(({ inside }) => inside),
      JSON.stringify(labels),
    );
    assert.ok(labels.every(({ left }, index) => !index || left > labels[index - 1].right));
  }

  const config = await page.evaluate(() => window.timeline);
  const end = started + duration;
  assert.deepEqual(config.bar.x, [started, end]);
  assert.deepEqual(config["°C"].x, [started, end]);
  assert.ok(config.bar.y[0] < 0.6 && config.bar.y[1] > 0.8);
  assert.ok(config["°C"].y[0] < 4 && config["°C"].y[1] > 20);
  if (profile) {
    assert.equal(await card.evaluate((node) => getComputedStyle(node).fontSize), "28px");
    assert.equal(config.bar.theme, profile.dark ? "dark" : "light");
    const eventTime = started + duration / 4;
    for (const [unit, y] of [
      ["bar", 1.2],
      ["°C", 12],
    ]) {
      const seriesIndex = config[unit].series.findIndex(({ data }) =>
        data.some((point) => point.x === eventTime && point.y === y),
      );
      const series = config[unit].series[seriesIndex];
      assert.equal(series.type, "scatter");
      assert.deepEqual(series.data, [{ x: eventTime, y }]);
      const plot = unit === "bar" ? pressure : temperature;
      await quantity(unit === "bar" ? 0 : 1);
      await axis(plot).last().waitFor();
      const legend = plot.locator(".apexcharts-legend-text").filter({ hasText: series.name });
      assert.ok(
        await legend.evaluate((node) => {
          const bounds = node.closest(".apexcharts-legend").getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(node);
          return [...text.getClientRects()].every(
            (rect) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1,
          );
        }),
      );
      await plot.scrollIntoViewIfNeeded();
      const marker = plot
        .locator(`.apexcharts-series[rel="${seriesIndex + 1}"] .apexcharts-marker`)
        .first();
      await marker.waitFor({ state: "visible" });
      const position = await marker.boundingBox();
      assert.ok(position?.width && position.height);
      await page.touchscreen.tap(position.x + position.width / 2, position.y + position.height / 2);
      const tooltip = await activeTooltip(page, plot);
      assert.ok(tooltip.inside);
      assert.match(
        tooltip.text,
        language === "en" ? /update time unknown/ : /время обновления HA неизвестно/i,
      );
    }
    const calls = await page.evaluate(() =>
      window.timelineCalls.filter((type) =>
        /history_during_period|statistics_during_period|carbonation\/calculate/.test(type),
      ),
    );
    await quantity(0);
    const values = editor.locator("ha-expansion-panel.chart-values").first();
    assert.equal(await values.locator("li").count(), 0);
    await values
      .getByRole("button", {
        name: `${await label("pressure")} · ${await label("chart_values")}`,
        exact: true,
      })
      .click();
    await values
      .locator("li")
      .filter({ hasText: await label("recommendation_event_time") })
      .waitFor();
    await back.click();
    await openPage("open_journal");
    await editor.getByRole("heading", { name: await label("history"), exact: true }).waitFor();
    const rows = editor.locator(".journal-entry, .equipment-interval");
    assert.equal(await rows.count(), 6);
    assert.ok(
      await rows.evaluateAll((nodes) =>
        nodes.every((node) => {
          const frame = node.closest("fieldset").getBoundingClientRect();
          const bounds = node.getBoundingClientRect();
          const text = node.querySelector(".journal-content, strong");
          const lines = document.createRange();
          lines.selectNodeContents(text);
          return (
            bounds.left >= frame.left - 1 &&
            bounds.right <= frame.right + 1 &&
            node.scrollWidth <= node.clientWidth + 1 &&
            Number.parseFloat(getComputedStyle(text).fontSize) >= 28 &&
            [...lines.getClientRects()].every(
              (rect) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1,
            )
          );
        }),
      ),
    );
    const duplicateMenus = editor.locator('[id^="carbonation-fact-gas"] ha-icon-button');
    const names = await duplicateMenus.evaluateAll((nodes) => nodes.map((node) => node.label));
    assert.equal(new Set(names).size, 2);
    assert.ok(names.every((name) => name.includes("gas")));
    const duplicateMenu = editor.getByRole("button", { name: names[0], exact: true });
    await duplicateMenu.press("Enter");
    const option = editor
      .locator('[id^="carbonation-fact-gas"]')
      .getByText(await label("edit_entry"), { exact: true })
      .filter({ visible: true });
    await option.waitFor();
    assert.ok(
      await option.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && bounds.width >= 24;
      }),
    );
    await duplicateMenu.press("Escape");
    const confirmationTexts = [];
    const confirmLabel = await label("confirm_delete_fact");
    for (const index of [0, 1]) {
      const row = editor.locator('[id^="carbonation-fact-gas"]').nth(index);
      await editor.getByRole("button", { name: names[index], exact: true }).press("Enter");
      await row.getByText(await label("delete_fact"), { exact: true }).click();
      const confirmation = page.locator("brewery-delete-dialog");
      await confirmation.getByRole("button", { name: confirmLabel, exact: true }).waitFor();
      const description = confirmation.locator("p");
      confirmationTexts.push(await description.innerText());
      assert.ok(
        await description.evaluate((node) => {
          const bounds = node.getBoundingClientRect();
          const lines = document.createRange();
          lines.selectNodeContents(node);
          return [...lines.getClientRects()].every(
            (rect) =>
              rect.left >= Math.max(0, bounds.left) - 1 &&
              rect.right <= Math.min(innerWidth, bounds.right) + 1,
          );
        }),
      );
      await confirmation.getByRole("button", { name: await label("cancel"), exact: true }).click();
      await confirmation.waitFor({ state: "detached" });
    }
    assert.equal(new Set(confirmationTexts).size, 2);
    await back.click();
    await openPage("equipment_group");
    await editor.locator(".equipment-interval").first().waitFor();
    assert.equal(await editor.locator(".equipment-interval").count(), 2);
    assert.match(
      await editor.locator(".equipment-interval").first().innerText(),
      /reserve beer temperature/,
    );
    assert.match(
      await editor.locator(".equipment-interval").last().innerText(),
      /cellar beer temperature/,
    );

    assert.deepEqual(
      await page.evaluate(() =>
        window.timelineCalls.filter((type) =>
          /history_during_period|statistics_during_period|carbonation\/calculate/.test(type),
        ),
      ),
      calls,
    );
    console.log(
      "carbonation-timeline",
      width,
      language,
      profile.dark ? "dark" : "light",
      "28px sparse and full passed",
    );
    return;
  }
  assert.deepEqual(
    config.bar.series.map((row) => row.data),
    [[{ x: started + Math.floor((duration * 9) / 16), y: 0.8 }], [{ x: end, y: 0.6 }]],
  );
  assert.deepEqual(config["°C"].series.at(-1).data, [{ x: end, y: 4 }]);
  assert.equal(config["°C"].series[0].data[0].y, 20);
  assert.equal(config.bar.marks[0].x, started + Math.floor((duration * 15) / 16));
  await quantity(0);
  await pressure.locator(".apexcharts-xaxis-annotation-label").waitFor();
  await pressure.scrollIntoViewIfNeeded();
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const final = pressure.locator(".apexcharts-series .apexcharts-marker").last();
  await final.waitFor({ state: "visible" });
  const point = await final.boundingBox();
  assert.ok(point?.width && point?.height, "Final pressure has a visible marker");
  await page.touchscreen.tap(point.x + point.width / 2 - 1, point.y + point.height / 2);
  let tip;
  try {
    tip = await activeTooltip(page, pressure);
  } catch (error) {
    await pressure.screenshot({
      path: path.join(dir, `${width}-${language}-${name}-tap-failure.png`),
    });
    throw error;
  }
  assert.match(tip.text, /0[.,]6\b/);
  await pressure.screenshot({ path: path.join(dir, `${width}-${language}-${name}.png`) });

  if (name === "session") {
    // Make the shorter chart page scrollable and start inside the plotted area.
    await page.setViewportSize({ ...page.viewportSize(), height: 360 });
    const panel = editor.locator("ha-expansion-panel.chart-values");
    await panel.getByRole("button").click();
    await panel.locator("li").first().waitFor();
    await panel.evaluate((node) =>
      Promise.allSettled(node.shadowRoot.getAnimations().map((animation) => animation.finished)),
    );
    await pressure.evaluate((node) => {
      const room = document.scrollingElement.scrollHeight - innerHeight;
      const desired = scrollY + node.getBoundingClientRect().top - 100;
      scrollTo({ top: Math.max(0, Math.min(desired, room - 80)), behavior: "instant" });
    });
    const box = await pressure.locator(".apexcharts-inner").boundingBox();
    assert.ok(box?.width && box.height);
    const before = await page.evaluate(() => ({
      scroll: scrollY,
      remaining: document.scrollingElement.scrollHeight - innerHeight - scrollY,
    }));
    assert.ok(before.remaining >= 40, JSON.stringify(before));
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, y) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: type === "touchEnd" ? [] : [{ x: box.x + box.width / 2, y }],
      });
    const y = Math.min(box.y + box.height / 2, (await page.evaluate(() => innerHeight)) - 16);
    assert.ok(y > box.y && y > 120, JSON.stringify({ box, y }));
    await touch("touchStart", y);
    for (let distance = 20; distance <= 120; distance += 20) {
      await touch("touchMove", y - distance);
      await page.waitForTimeout(20);
    }
    await touch("touchEnd");
    await page.waitForFunction((scroll) => scrollY > scroll + 30, before.scroll);
    await cdp.detach();
    assert.deepEqual(await axis(pressure).allTextContents(), pressureTicks);
    assert.equal(
      await pressure.locator(".apexcharts-selection-rect, .apexcharts-toolbar").count(),
      0,
    );
  }
  console.log("carbonation-timeline", width, language, name, pressureTicks.join(" | "), "passed");
};

async function activeTooltip(page, plot) {
  const snapshot = await page.waitForFunction(
    (node) => {
      const tip = node.querySelector(".apexcharts-tooltip.apexcharts-active");
      if (!tip?.innerText) return false;
      const frame = node.getBoundingClientRect();
      const bounds = tip.getBoundingClientRect();
      return {
        text: tip.innerText,
        inside: bounds.left >= frame.left - 1 && bounds.right <= frame.right + 1,
      };
    },
    await plot.elementHandle(),
    { timeout: 5000 },
  );
  return snapshot.jsonValue();
}
