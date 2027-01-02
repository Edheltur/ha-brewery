const assert = require("node:assert/strict");

module.exports = async function carbonationMetrics(page, url, width, language, dark) {
  const params = new URLSearchParams({
    batch: "completed",
    lang: language,
    primingVisual: "",
    carbonationActions: "",
  });
  const crossMethods = width === 320 && language === "en" && !dark;
  if (dark) params.set("dark", "");
  params.set("carbonationMetrics", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.evaluate((node) => {
    document.documentElement.style.fontSize = node.style.fontSize = "28px";
    node.style.setProperty("--ha-font-size-m", "28px");
  });
  const label = (key) => page.evaluate((key) => fixture.message(`carbonation.${key}`), key);
  const panel = card.locator("#batch-panel-carbonation");
  const button = async (key, root = panel) =>
    root.getByRole("button", { name: await label(key), exact: true });
  await card.locator(".batches ha-list-item-button").first().click();
  await card.locator("#batch-tab-carbonation").click();
  await panel.locator('[data-session-id="session-a"]').click();

  const grid = panel.locator(".session-metrics");
  await grid.waitFor();
  const metric = async (key) => {
    const name = (await label(key)).replace(/, (?:bar|бар|°C|vols|L|л|g|г)$/i, "");
    return grid.locator(".metric-card").filter({
      has: page.locator("dt").getByText(name, { exact: true }),
    });
  };
  const value = async (key) => (await metric(key)).locator("dd").first();
  async function checkBounds() {
    await page.evaluate(() => document.fonts.ready);
    assert.deepEqual(
      await card.evaluate((node) => [
        node.getBoundingClientRect().width,
        getComputedStyle(node).fontSize,
      ]),
      [width, "28px"],
    );
    const failures = await grid.evaluate((node) => {
      const bad = [];
      const gridBounds = node.getBoundingClientRect();
      const outer = node.closest("fieldset").getBoundingClientRect();
      if (
        gridBounds.left < outer.left - 1 ||
        gridBounds.right > outer.right + 1 ||
        outer.left < 0 ||
        outer.right > innerWidth ||
        node.scrollWidth > node.clientWidth + 1
      )
        bad.push("grid outside available width");
      const tiles = [...node.querySelectorAll(".metric-card")];
      const intersects = (a, b) =>
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
      for (const [index, tile] of tiles.entries()) {
        const bounds = tile.getBoundingClientRect();
        if (bounds.left < gridBounds.left - 1 || bounds.right > gridBounds.right + 1)
          bad.push(tile.textContent);
        if (
          tiles.slice(index + 1).some((other) => intersects(bounds, other.getBoundingClientRect()))
        )
          bad.push("overlapping cards");
        const siblings = [...tile.children];
        if (
          siblings.some((part, i) =>
            siblings
              .slice(i + 1)
              .some((other) =>
                intersects(part.getBoundingClientRect(), other.getBoundingClientRect()),
              ),
          )
        )
          bad.push("overlapping label, value or hint");
        const value = tile.querySelector("dd");
        if (/(°C|bar|бар|vols|g|г)\s*\1(?:\s|$)/u.test(value.textContent))
          bad.push("duplicate unit");
        if (getComputedStyle(value).fontSize !== "28px") bad.push(value.textContent);
        for (const part of tile.querySelectorAll("dt, dd, p, ha-button")) {
          const range = document.createRange();
          range.selectNodeContents(part);
          const own = part.getBoundingClientRect();
          const style = getComputedStyle(part);
          const size = parseFloat(style.fontSize);
          if (!(size >= 12) || (part.scrollWidth > part.clientWidth + 1 && part.clientWidth > 0))
            bad.push(`invalid size or overflow: ${part.textContent} (${size}px)`);
          const rects = [...range.getClientRects(), own];
          if (
            rects.some(
              (rect) =>
                rect.width > 0 &&
                (rect.left < own.left - 1 ||
                  rect.right > own.right + 1 ||
                  rect.top < own.top - 1 ||
                  rect.bottom > own.bottom + 1),
            )
          )
            bad.push(`text outside its container: ${part.textContent}`);
          if (part.matches("ha-button")) {
            const control = part.shadowRoot?.querySelector('[part~="label"]');
            if (control) {
              range.selectNodeContents(control);
              rects.push(...range.getClientRects());
            }
          }
          if (
            rects.some(
              (rect) =>
                rect.width > 0 &&
                (rect.left < bounds.left - 1 ||
                  rect.right > bounds.right + 1 ||
                  rect.top < bounds.top - 1 ||
                  rect.bottom > bounds.bottom + 1),
            )
          )
            bad.push(part.textContent);
        }
      }
      return bad;
    });
    assert.deepEqual(failures, []);
  }
  await (await value("temperature")).getByText(/18[.,]8 °C/, { exact: true }).waitFor();
  await (await value("last_pressure")).getByText(/3[.,]13 /).waitFor();
  await (
    await metric("last_pressure")
  )
    .getByText(/SpundingValveNorthCellarConditioningStationBackupManifold/)
    .waitFor();
  await (await metric("last_pressure")).getByText(/2[.,]67 /).waitFor();
  await (
    await metric("recommendation")
  )
    .getByText(await label("pressure_limit"), { exact: true })
    .waitFor();
  await (await value("forced_liquid")).getByText(/235/).waitFor();
  await (await value("recorded_spunding_setting")).getByText(/1[.,]23 /).waitFor();
  await (
    await metric("temperature")
  )
    .getByText(/NorthCellarConditioningStationPrecisionBeerTemperatureProbe/)
    .waitFor();
  await checkBounds();
  const back = card.locator(".navigation ha-button").first();
  const commands = () =>
    page.evaluate(() => calls.filter(({ type }) => type?.startsWith("brewery/carbonation/")));
  const typography = await grid.evaluate((node) =>
    Object.fromEntries(
      ["dt", "dd:first-of-type", ".hint p", ".hint ha-button"].map((selector) => [
        selector,
        getComputedStyle(node.querySelector(selector)).fontSize,
      ]),
    ),
  );
  assert.deepEqual(typography, {
    dt: "28px",
    "dd:first-of-type": "28px",
    ".hint p": "24.5px",
    ".hint ha-button": "28px",
  });
  const initial = await commands();
  assert.ok(
    initial.every(({ type }) =>
      ["brewery/carbonation/get", "brewery/carbonation/calculate"].includes(type),
    ),
  );
  assert.ok(initial.some(({ type }) => type.endsWith("/get")));
  assert.deepEqual(
    initial
      .filter(({ type, temperature_c }) => !type.endsWith("/get") && temperature_c !== undefined)
      .map(({ type, temperature_c }) => [type, temperature_c]),
    [
      ["brewery/carbonation/calculate", 18.75],
      ["brewery/carbonation/calculate", 4],
    ],
  );

  if (crossMethods) {
    await (await button("temperature_reading", grid)).click();
    const form = panel.locator("form");
    await form.getByRole("textbox").fill("20");
    const save = await button("save", form);
    const geometry = () =>
      form.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return [
          rect.width,
          rect.height,
          ...[...node.querySelectorAll("ha-input, ha-button")].map((control) => {
            const bounds = control.getBoundingClientRect();
            return [bounds.x - rect.x, bounds.y - rect.y, bounds.width, bounds.height];
          }),
        ];
      });
    await page.evaluate(() => {
      fixture.occupyValveExternally("own");
      fixture.holdCarbonationSave();
    });
    const before = await geometry();
    await save.click();
    await page.waitForFunction(() => fixture.carbonationWrites.length === 1);
    await page.waitForTimeout(550);
    assert.ok(await save.isDisabled());
    assert.deepEqual(await geometry(), before);
    await page.evaluate(() => fixture.releaseCarbonationSave());
    await panel
      .getByText(await label("occupied"), { exact: false })
      .first()
      .waitFor();
    assert.equal(await page.evaluate(() => fixture.carbonationWrites.length), 1);
    await page.evaluate(() => fixture.occupyValveExternally(undefined));
    await save.click();
    await form.waitFor({ state: "detached" });
    await page.waitForFunction(
      () => document.querySelector("brewery-card").shadowRoot.activeElement?.localName === "h4",
    );
    const writes = await page.evaluate(() => fixture.carbonationWrites);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].expected_revision, writes[0].expected_revision);
    const saved = writes[1].session.facts.at(-1);
    assert.equal(writes[1].session.facts.length, 5);
    assert.equal(saved.kind, "temperature_reading");
    assert.equal(saved.temperature_c, 20);
    const temperature = await metric("temperature");
    const timestamp = await page.evaluate(
      (at) =>
        new Intl.DateTimeFormat("en", {
          weekday: "long",
          month: "long",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZone: fixture.environment().zone,
        }).format(new Date(at)),
      saved.at,
    );
    async function checkTemperature() {
      await temperature.locator("dd").first().getByText("20 °C", { exact: true }).waitFor();
      const hint = await temperature.locator(".hint p").textContent();
      assert.ok(hint.includes(await label("manual_temperature_source")));
      assert.ok(hint.includes(timestamp), hint);
    }
    await checkTemperature();
    await checkBounds();
    const beforeReopen = await commands();
    await back.click();
    await panel.locator('[data-session-id="session-a"]').click();
    await checkTemperature();
    const reopen = (await commands()).slice(beforeReopen.length);
    assert.equal(reopen.filter(({ type }) => type.endsWith("/get")).length, 1);
    assert.ok(
      reopen.every(
        ({ type, temperature_c }) =>
          type.endsWith("/get") ||
          (type.endsWith("/calculate") && [4, 20, undefined].includes(temperature_c)),
      ),
    );
    const readback = await page.evaluate(() => fixture.metricsReadback());
    assert.equal(readback.revision, writes[1].expected_revision + 1);
    assert.deepEqual(
      readback.batch.carbonations
        .find(({ id }) => id === "session-a")
        .facts.filter(({ id }) => id === saved.id),
      [saved],
    );
  }
  await back.click();
  await panel.locator('[data-session-id="second-a"]').click();
  await checkBounds();
  assert.equal(await (await button("temperature_reading", grid)).count(), 0);
  assert.equal(await grid.getByText(await label("estimate_missing"), { exact: true }).count(), 1);
  async function open(id) {
    await back.click();
    await panel.locator(`[data-session-id="${id}"]`).click();
    await checkBounds();
  }
  await open("active-spunding");
  await (
    await metric("gravity_manual")
  )
    .getByText(language === "ru" ? "1,0190" : "1.0190", { exact: true })
    .waitFor();
  await (
    await metric("recorded_spunding_setting")
  )
    .getByText(`0 ${await label("unit_bar")}`, { exact: true })
    .waitFor();
  assert.equal(await (await metric("co2_supply")).count(), 0);

  if (crossMethods) {
    for (const id of ["active-priming", "finished-priming"]) {
      await open(id);
      await (await metric("priming_dose")).getByText("0 g", { exact: true }).waitFor();
      await (await metric("priming_added")).getByText("0 g", { exact: true }).waitFor();
      await (await button("priming_correct_mass", grid)).click();
      await panel.locator("form").waitFor();
      await (await button("cancel")).click();
      await grid.waitFor();
    }
    await panel.getByText("Packed in two kegs.", { exact: true }).waitFor();
    assert.equal(await (await button("finish")).count(), 0);

    await open("partial-final-forced");
    await grid.getByText(`0 ${await label("unit_bar")}`, { exact: true }).waitFor();
    await grid.getByText(await label("estimate_missing"), { exact: true }).waitFor();
    assert.equal(await (await button("pressure_reading", grid)).count(), 0);

    await open("legacy-forced");
    await panel.getByText(await label("status_legacy"), { exact: true }).waitFor();
    assert.equal(await (await button("finish")).count(), 0);
  }
  // Continue in the existing active portion without equipment.
  if (crossMethods) await open("active-spunding");
  const form = panel.locator("form");
  const equipment = panel.locator(".equipment-summary");
  const openPage = async (key) => {
    await panel.locator('.more-actions ha-icon-button[slot="trigger"]').click();
    await panel.getByText(await label(key), { exact: true }).click();
  };
  const history = panel.locator(".journal").filter({ has: panel.locator(".equipment-interval") });
  const firstProbe = "sensor.north_cellar_conditioning_station_beer_temperature";
  const nextProbe = "sensor.second_long_conditioning_station_beer_temperature";
  const advance = (minute) => page.clock.setFixedTime(new Date(`2026-10-25T02:${minute}:00Z`));
  const selectProbe = (value) =>
    form.locator("ha-selector").evaluate(
      (node, value) =>
        node.dispatchEvent(
          new CustomEvent("value-changed", {
            bubbles: true,
            detail: { value },
          }),
        ),
      value,
    );
  const lastWrite = () => page.evaluate(() => fixture.carbonationWrites.at(-1));
  async function save(key = "save") {
    await (await button(key, form)).click();
    await form.waitFor({ state: "detached" });
    return (await lastWrite()).session;
  }
  assert.equal(await equipment.locator("p").count(), 0);
  assert.equal(await history.count(), 0);
  await advance("10");
  await (await button("equipment")).click();
  const valve = form.locator('ha-select[data-field="valve"]');
  await valve.locator("ha-picker-field").getByRole("button").click();
  await valve.getByText("Free valve", { exact: true }).click();
  await selectProbe(firstProbe);
  const assigned = await save();
  const original = assigned.temperature_assignments[0];
  const valveAssignment = assigned.spunding_assignments[0];
  assert.equal(original.source_id, firstProbe);
  assert.equal(valveAssignment.source_id, "free");
  await equipment.getByText(await label("sensor_waiting"), { exact: false }).waitFor();

  await advance("11");
  await page.evaluate(
    (id) => fixture.publishBeerTemperature(id, "18.75", new Date().toISOString()),
    firstProbe,
  );
  await (await value("temperature")).getByText(/18[.,]8 °C/).waitFor();
  await (await button("temperature_reading", grid)).click();
  const captured = (await save()).facts.at(-1);
  assert.equal(captured.temperature_assignment_id, original.id);
  assert.equal(captured.temperature_c, 18.75);

  await advance("12");
  await (await button("equipment")).click();
  await valve.locator("ha-picker-field").getByRole("button").click();
  await valve.getByText(await label("none"), { exact: true }).click();
  await selectProbe(nextProbe);
  const replaced = await save();
  assert.equal(replaced.temperature_assignments[0].ended_at, "2026-10-25T02:12:00.000Z");
  assert.equal(replaced.spunding_assignments[0].id, valveAssignment.id);
  assert.equal(replaced.spunding_assignments[0].ended_at, "2026-10-25T02:12:00.000Z");
  assert.equal(replaced.temperature_assignments[1].source_id, nextProbe);
  await equipment.getByText(await label("sensor_unavailable"), { exact: false }).waitFor();

  await advance("13");
  await (await button("finish")).click();
  const completed = await save("finish");
  assert.equal(new Date(completed.ended_at).toISOString(), "2026-10-25T02:13:00.000Z");
  assert.deepEqual(completed.facts.at(-1), captured);
  assert.equal(await (await button("equipment")).count(), 0);

  await back.click();
  await panel.locator('[data-session-id="active-spunding"]').click();
  await openPage("equipment_group");
  await panel
    .getByRole("heading", { name: await label("equipment_history"), exact: true })
    .waitFor();
  const readback = await page.evaluate(() => fixture.metricsReadback());
  assert.deepEqual(
    readback.batch.carbonations.find(({ id }) => id === "active-spunding"),
    completed,
  );
  const intervals = history.locator(".equipment-interval");
  assert.equal(await intervals.count(), 3);
  assert.deepEqual(
    (
      await intervals
        .locator("time")
        .evaluateAll((nodes) => nodes.map((node) => new Date(node.dateTime).toISOString()))
    ).sort(),
    [
      "2026-10-25T02:10:00.000Z",
      "2026-10-25T02:10:00.000Z",
      "2026-10-25T02:12:00.000Z",
      "2026-10-25T02:12:00.000Z",
      "2026-10-25T02:12:00.000Z",
      "2026-10-25T02:13:00.000Z",
    ],
  );
  await back.click();
  await openPage("open_journal");
  const entry = panel.locator(`[id="carbonation-fact-${captured.id}"]`);
  await entry.getByText(/NorthCellarConditioningStationPrecisionBeerTemperatureProbe/).waitFor();
  const clipping = await panel
    .locator(".equipment-interval time, .equipment-interval strong, .journal-content")
    .evaluateAll((nodes) =>
      nodes
        .filter((node) => {
          const row = node.closest("li").getBoundingClientRect();
          const bounds = node.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(node);
          const menu = node.closest("li").querySelector("ha-icon-button")?.getBoundingClientRect();
          return [...range.getClientRects()].some(
            (rect) =>
              rect.width &&
              (rect.left < Math.max(row.left, bounds.left) - 1 ||
                rect.right > Math.min(row.right, bounds.right) + 1 ||
                (menu &&
                  rect.right > menu.left + 1 &&
                  rect.top < menu.bottom - 1 &&
                  rect.bottom > menu.top + 1)),
          );
        })
        .map((node) => node.textContent),
    );
  assert.deepEqual(clipping, []);
  console.log(
    "carbonation-metrics",
    width,
    language,
    dark ? "dark" : "light",
    "28px passed",
    typography,
  );
};
