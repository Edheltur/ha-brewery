const assert = require("node:assert/strict");
const { launch } = require("@ha-brewery/visual-tools");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";

async function mashWaterMatrix(newPage) {
  for (const width of [320, 360, 960])
    for (const lang of ["en", "ru"])
      for (const dark of [false, true])
        for (const large of [false, true]) {
          const page = await newPage();
          try {
            await page.setViewportSize({ width: width + 24, height: 900 });
            const params = new URLSearchParams({ lang, brew: "" });
            if (dark) params.set("dark", "");
            if (large) params.set("large", "");
            const ru = lang === "ru";
            await page.goto(`${url}?${params}`);
            const card = page.locator("brewery-card");
            await card.locator(".batches ha-list-item-button").click();
            await card.locator("#batch-tab-technology").click();
            await card.getByText(ru ? "Открыть варку" : "Open brew", { exact: true }).click();
            await page.evaluate(() => fixture.setActionDetails("mash_water_heating", "mashWater"));
            const title = ru ? "Уточнить объём заторной воды" : "Refine mash water volume";
            const action = card.getByRole("button", { name: title, exact: true });
            await action.waitFor();
            const bounds = await card.boundingBox();
            assert.equal(bounds.width, width);
            const metrics = card.locator(".heating-metrics");
            const heating = (name) => page.evaluate((name) => fixture.setActiveMetrics(name), name);
            const grid = metrics.locator(".metric-card");
            const values = metrics.locator("dd");
            const water = ru ? /^25\sл$/ : /^25\sL$/;
            const grain = ru ? /^5,75\sкг$/ : /^5\.75\skg$/;
            const temperature = /^73\s°C$/;
            const checkHeating = async (name, expected, paired) => {
              await heating(name);
              await values
                .last()
                .filter({ hasText: expected.at(-1) })
                .waitFor();
              const rendered = await grid.evaluateAll((items) =>
                items.map((item) => {
                  const value = item.querySelector("dd");
                  const rect = item.getBoundingClientRect();
                  const valueRect = value.getBoundingClientRect();
                  const fits = [item.querySelector("dt"), value].every((text) => {
                    const range = new Range();
                    range.selectNodeContents(text);
                    return [...range.getClientRects()].every(
                      (line) => line.left >= rect.left - 1 && line.right <= rect.right + 1,
                    );
                  });
                  return {
                    x: rect.x,
                    y: rect.y,
                    width: rect.width,
                    height: rect.height,
                    valueTop: valueRect.y,
                    label: item.querySelector("dt").textContent,
                    value: value.textContent,
                    fits,
                  };
                }),
              );
              assert.equal(rendered.length, expected.length);
              for (const [index, cell] of rendered.entries()) {
                assert.match(cell.value, expected[index]);
                assert.ok(
                  cell.fits && cell.x >= bounds.x && cell.x + cell.width <= bounds.x + width + 1,
                  JSON.stringify(cell),
                );
              }
              if (paired) {
                const [first, second, third] = rendered;
                assert.equal(second.label, ru ? "Засыпь" : "Grain bill");
                assert.equal(first.y, second.y);
                assert.ok(second.x >= first.x + first.width);
                assert.ok(Math.abs(first.width - second.width) <= 1);
                assert.equal(first.height, second.height);
                assert.equal(first.valueTop, second.valueTop);
                if (third) assert.ok(third.x === first.x && third.y >= first.y + first.height);
              } else if (rendered.length === 2) {
                assert.equal(rendered[0].x, rendered[1].x);
                assert.ok(rendered[1].y >= rendered[0].y + rendered[0].height);
              }
            };
            const checkEdit = width === 320 && ru && dark && large;
            if (checkEdit) {
              await action.click();
              const inputs = card.locator("form input");
              assert.equal(await inputs.nth(0).inputValue(), "40");
              assert.equal(await inputs.nth(1).inputValue(), "20");
              await card.getByText(ru ? "Отмена" : "Cancel", { exact: true }).click();
              await card.locator("form").waitFor({ state: "hidden" });
              assert.equal(
                await page.evaluate(
                  () => calls.filter(({ type }) => type === "brewery/brews/execute").length,
                ),
                0,
              );
            }
            assert.ok(await action.evaluate((el) => el.getBoundingClientRect().height >= 44));
            if (large) {
              await card.evaluate((element) => {
                document.documentElement.style.fontSize = element.style.fontSize = "28px";
                element.style.setProperty("--ha-font-size-m", "28px");
                element.style.setProperty("--ha-font-size-s", "28px");
              });
              assert.equal(await card.evaluate((el) => getComputedStyle(el).fontSize), "28px");
            }
            await checkHeating("mashHeatingWithoutTemperature", [water, grain], true);
            await checkHeating("mashHeating", [water, grain, temperature], true);
            if (checkEdit) {
              await checkHeating("mashHeatingWithoutWater", [grain], false);
              await checkHeating("mashHeatingWithoutGrain", [water, temperature], false);
            }
            for (const scenario of ["mashWater", "recordedMashWater", "mashWater"]) {
              await page.evaluate(
                (scenario) => fixture.setActionDetails("mashing", scenario),
                scenario,
              );
              await card.getByText("Saccharification", { exact: true }).waitFor();
              assert.equal(
                await card.getByText(ru ? "Заторная вода" : "Mash water", { exact: true }).count(),
                0,
              );
              assert.equal(await action.count(), 0);
              await checkHeating("mashHeatingWithoutTemperature", [water, grain], true);
            }
            console.log("PASS mash water", width, lang, dark, large);
          } finally {
            await page.close();
          }
        }
}

async function main() {
  const browser = await launch(["--no-sandbox", "--disable-dev-shm-usage"]);
  const errors = [];
  try {
    const context = await browser.newContext({ hasTouch: true });
    await mashWaterMatrix(async () => {
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      return page;
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
