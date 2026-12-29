const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");

module.exports = async function timeline(page, url, width, language) {
  const started = Date.parse("2026-12-26T09:15:00Z");
  const minute = 60_000;
  const cases = [
    { name: "session", duration: 16 * minute },
    { name: "day", duration: 24 * 60 * minute },
    { name: "seconds", duration: 30_000 },
  ];
  await page.addInitScript(() => {
    window.timeline = {};
    window.Apex = {
      chart: {
        events: {
          beforeMount(_chart, { config }) {
            window.timeline[config.yaxis[0].title.text] = {
              series: config.series,
              marks: config.annotations.xaxis,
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

  for (const { name, duration } of cases) {
    const params = new URLSearchParams({ batch: "completed", lang: language, primingVisual: "" });
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").first().waitFor();
    await card.evaluate(
      (node, { started, duration }) => {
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
        node.hass = {
          ...client,
          config: { ...client.config, time_zone: "Asia/Yekaterinburg" },
          async callWS(message) {
            const result = await client.callWS(message);
            if (message.type === "brewery/carbonation/get") result.batch.carbonations = [session];
            return result;
          },
        };
      },
      { started, duration },
    );
    await card.locator(".batches ha-list-item-button").first().click();
    const editor = card.locator("fieldset.carbonation");
    // The catalog fixture has no session summary. Opening and cancelling the
    // editor loads the authoritative session list through the normal entry point.
    for (const key of ["new", "cancel"]) {
      const label = await page.evaluate((key) => fixture.message("carbonation." + key), key);
      await editor.getByRole("button", { name: label, exact: true }).click();
    }
    await editor.locator("ha-list-item-button").first().click();
    const pressure = editor.locator('[role="img"]').nth(0);
    const temperature = editor.locator('[role="img"]').nth(1);
    const axis = (plot) => plot.locator(".apexcharts-xaxis-texts-g text");
    await axis(temperature).last().waitFor();
    assert.equal(await card.evaluate((node) => node.getBoundingClientRect().width), width);
    const pressureTicks = await axis(pressure).allTextContents();
    assert.equal(pressureTicks.length, 3);
    assert.equal(new Set(pressureTicks).size, 3);
    assert.ok(pressureTicks.every(Boolean));
    assert.deepEqual(await axis(temperature).allTextContents(), pressureTicks);
    const expectedClock =
      name === "seconds"
        ? ["14:15:00", "14:15:15", "14:15:30"]
        : name === "day"
          ? ["14:15", "02:15", "14:15"]
          : ["14:15", "14:23", "14:31"];
    for (const [index, clock] of expectedClock.entries()) {
      assert.ok(pressureTicks[index].includes(clock), JSON.stringify(pressureTicks));
    }
    for (const plot of [pressure, temperature]) {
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
    assert.deepEqual(
      config.bar.series.map((row) => row.data),
      [[{ x: started + Math.floor((duration * 9) / 16), y: 0.8 }], [{ x: end, y: 0.6 }]],
    );
    assert.deepEqual(config["°C"].series.at(-1).data, [{ x: end, y: 4 }]);
    assert.equal(config["°C"].series[0].data[0].y, 20);
    assert.equal(config.bar.marks[0].x, started + Math.floor((duration * 15) / 16));
    await pressure.locator(".apexcharts-xaxis-annotation-label").waitFor();
    await pressure.scrollIntoViewIfNeeded();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const final = pressure.locator(".apexcharts-series .apexcharts-marker").last();
    await final.evaluate((marker) => {
      window.timelineTouch = [];
      const plot = marker.closest(".apexcharts-canvas");
      for (const type of ["touchstart", "touchend", "mousemove", "mouseup", "click"]) {
        plot.addEventListener(
          type,
          (event) => {
            window.timelineTouch.push([
              type,
              event.target.getAttribute("class"),
              event.target === marker,
            ]);
          },
          { capture: true, passive: true },
        );
      }
    });
    const point = await final.boundingBox();
    assert.ok(point?.width && point?.height, "Final pressure has a visible marker");
    await page.touchscreen.tap(point.x + point.width / 2 - 1, point.y + point.height / 2);
    const tip = pressure.locator(".apexcharts-tooltip.apexcharts-active");
    try {
      await tip.waitFor({ timeout: 5000 });
    } catch (error) {
      console.log("Final pressure tap", point, await page.evaluate(() => window.timelineTouch));
      await pressure.screenshot({
        path: path.join(dir, `${width}-${language}-${name}-tap-failure.png`),
      });
      throw error;
    }
    assert.match(await tip.innerText(), /0[.,]6\b/);
    await pressure.screenshot({ path: path.join(dir, `${width}-${language}-${name}.png`) });

    if (name === "session") {
      const box = await pressure.boundingBox();
      const before = await page.evaluate(() => scrollY);
      const cdp = await page.context().newCDPSession(page);
      const touch = (type, y) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x: box.x + box.width / 2, y }],
        });
      const y = box.y + box.height * 0.8;
      await touch("touchStart", y);
      for (let distance = 20; distance <= 120; distance += 20) {
        await touch("touchMove", y - distance);
        await page.waitForTimeout(20);
      }
      await touch("touchEnd");
      await page.waitForFunction((scroll) => scrollY > scroll + 30, before);
      await cdp.detach();
      assert.deepEqual(await axis(pressure).allTextContents(), pressureTicks);
      assert.equal(
        await pressure.locator(".apexcharts-selection-rect, .apexcharts-toolbar").count(),
        0,
      );
    }
    console.log("carbonation-timeline", width, language, name, pressureTicks.join(" | "), "passed");
  }
};
