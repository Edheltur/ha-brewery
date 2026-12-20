const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";

async function mashWaterMatrix(newPage) {
  for (const width of [320, 360, 960])
    for (const lang of ["en", "ru"])
      for (const dark of [false, true])
        for (const large of [false, true]) {
          const page = await newPage();
          try {
            await page.setViewportSize({ width, height: 900 });
            const params = new URLSearchParams({ lang, brew: "" });
            if (dark) params.set("dark", "");
            if (large) params.set("large", "");
            const ru = lang === "ru";
            await page.goto(`${url}?${params}`);
            const card = page.locator("brewery-card");
            await card.locator(".batches ha-list-item-button").click();
            await card.getByText(ru ? "Открыть варку" : "Open brew", { exact: true }).click();
            await page.evaluate(() => fixture.setActionDetails("mash_water_heating", "mashWater"));
            const title = ru ? "Уточнить объём заторной воды" : "Refine mash water volume";
            const action = card.getByText(title, { exact: true });
            await action.waitFor();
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
            await page.evaluate(() => fixture.setActionDetails("mashing", "mashWater"));
            const volume = card.locator("dd").filter({
              hasText: ru ? /40\s*л\s*\(по плану\)/ : /40\s*L\s*\(from plan\)/,
            });
            await volume.waitFor();
            if (checkEdit) {
              assert.equal(await action.count(), 0);
              console.log("PASS cancel mash water without recording");
            }
            assert.ok(
              await volume.evaluate((element) => {
                const rect = element.getBoundingClientRect();
                return (
                  rect.left >= 0 &&
                  rect.right <= innerWidth &&
                  element.scrollWidth <= element.clientWidth + 1
                );
              }),
            );
            console.log("PASS mash water", width, lang, dark, large);
          } finally {
            await page.close();
          }
        }
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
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
