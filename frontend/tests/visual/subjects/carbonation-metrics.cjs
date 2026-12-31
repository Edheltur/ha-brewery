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
  if (crossMethods) params.set("carbonationMetrics", "");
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
      for (const tile of node.querySelectorAll(".metric-card")) {
        const bounds = tile.getBoundingClientRect();
        if (bounds.left < gridBounds.left - 1 || bounds.right > gridBounds.right + 1)
          bad.push(tile.textContent);
        const value = tile.querySelector("dd");
        if (getComputedStyle(value).fontSize !== "28px") bad.push(value.textContent);
        for (const part of tile.querySelectorAll("dt, dd, p, ha-button")) {
          const range = document.createRange();
          range.selectNodeContents(part);
          const rects = [...range.getClientRects(), part.getBoundingClientRect()];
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
  await checkBounds();
  const back = card.locator(".navigation ha-button").first();
  const commands = () =>
    page.evaluate(() => calls.filter(({ type }) => type?.startsWith("brewery/carbonation/")));
  const initial = await commands();
  assert.ok(initial.every(({ type }) => type.endsWith("/get")));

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
    assert.equal(writes[1].session.facts.length, 1);
    assert.equal(writes[1].session.facts[0].temperature_c, 20);
    const temperature = grid.locator(".metric-card").filter({ hasText: "20 °C" });
    assert.ok(await temperature.count());
    await checkBounds();
    await back.click();
    await panel.locator('[data-session-id="session-a"]').click();
    assert.ok(await temperature.count());
  }
  await back.click();
  await panel.locator('[data-session-id="second-a"]').click();
  await checkBounds();
  assert.equal(await (await button("temperature_reading", grid)).count(), 0);
  assert.equal(await grid.getByText(await label("estimate_missing"), { exact: true }).count(), 1);
  if (crossMethods) {
    async function open(id) {
      await back.click();
      await panel.locator(`[data-session-id="${id}"]`).click();
      await checkBounds();
    }
    const metric = async (key) =>
      grid.locator(".metric-card").filter({
        has: page.locator("dt").getByText(await label(key), { exact: true }),
      });
    await open("active-spunding");
    await (await metric("gravity_manual")).getByText("1.0190", { exact: true }).waitFor();
    await (await metric("recorded_spunding_setting")).getByText("0 bar", { exact: true }).waitFor();
    assert.equal(await (await metric("co2_supply")).count(), 0);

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
    await grid.getByText("0 bar", { exact: true }).waitFor();
    await grid.getByText(await label("estimate_missing"), { exact: true }).waitFor();
    assert.equal(await (await button("pressure_reading", grid)).count(), 0);

    await open("legacy-forced");
    await panel.getByText(await label("status_legacy"), { exact: true }).waitFor();
    assert.equal(await (await button("finish")).count(), 0);
  }
  console.log("carbonation-metrics", width, language, dark ? "dark" : "light", "28px passed");
};
