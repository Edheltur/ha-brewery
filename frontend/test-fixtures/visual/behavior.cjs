const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");
const scenarios = require("./scenarios.cjs");
const { build, serve } = require("./fixture.cjs");
async function main() {
  const [sha, ...names] = process.argv.slice(2);
  assert.match(sha, /^[a-f0-9]{40}$/);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "behavior-"));
  const servers = [];
  try {
    const url = await serve(build(sha, work), servers);
    for (const name of names.length
      ? names
      : ["sparge", "recipe", "buttons", "water-tiles", "spacing-current-measurements"]) {
      console.log(sha, name);
      if (name === "buttons") {
        await require("../action-menus/button-styles.cjs")(url, {
          width: 360,
          lang: "ru",
          size: 14,
          dark: true,
        });
        continue;
      }
      const browser = await chromium.launch({ executablePath: process.env.BREW_CHROMIUM });
      try {
        const page = await browser.newPage({
          viewport: { width: name === "spacing-current-measurements" ? 784 : 384, height: 1100 },
          deviceScaleFactor: 2,
        });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.clock.setFixedTime(new Date("2026-10-25T02:05:00Z"));
        const scenario = scenarios[name];
        const state = await scenario.open(page, url, "ru", true);
        if (name === "sparge") {
          const label = await page.evaluate(() =>
            fixture.message("brew.fields.sparge_water_added"),
          );
          assert.equal(
            await state.card.getByRole("progressbar", { name: label, exact: true }).count(),
            1,
            "Missing progress name",
          );
        }
        if (state.check) {
          console.log(await state.check(state.card));
        } else {
          const { calls, expected, trace } = await scenario.behavior(page, state);
          assert.deepEqual(calls, expected, "Unexpected WS command trace");
          if (name === "sparge")
            assert.deepEqual(
              trace.filter((step) => step.phase).map((step) => [step.busy, step.value, step.alert]),
              [
                ["true", "2", 0],
                ["false", "2", 1],
                ["true", "2", 0],
                ["false", "4", 0],
                ["true", "4", 0],
                ["true", "2", 0],
                ["false", "2", 0],
              ],
            );
          console.log(JSON.stringify(trace));
        }
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    }
  } finally {
    for (const server of servers) server.kill();
    fs.rmSync(work, { recursive: true, force: true });
  }
}
main();
