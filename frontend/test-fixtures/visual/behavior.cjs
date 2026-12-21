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
      : [
          "sparge",
          "recipe",
          "buttons",
          "water-tiles",
          "spacing-current-measurements",
          "measurement-journal",
          "water-editor",
          "spacing-profile-invalid",
          "water-history",
          "water-planning",
          "kettle-volumes",
        ]) {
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
        const stress = name === "measurement-journal" || name === "water-editor";
        const width = stress ? 320 : name === "spacing-current-measurements" ? 760 : 360;
        const size = stress ? 28 : 14;
        const page = await browser.newPage({
          viewport: { width: width + 24, height: 1100 },
          colorScheme: stress ? "light" : "dark",
          deviceScaleFactor: 2,
        });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.clock.setFixedTime(new Date("2026-10-25T02:05:00Z"));
        const scenario = scenarios[name];
        const state = await scenario.open(page, url, "ru", !stress);
        if (name === "recipe" || name === "sparge") {
          await scenario.behavior(page, state);
        } else {
          const actual = await state.card.evaluate(async (node, font) => {
            document.documentElement.style.fontSize = node.style.fontSize = font;
            node.style.setProperty("--ha-font-size-m", font);

            await document.fonts.ready;
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
            return [node.getBoundingClientRect().width, getComputedStyle(node).fontSize];
          }, size + "px");
          assert.deepEqual(actual, [width, size + "px"], name);
          await state.check(state.card);
          console.log(name, ...actual, "passed");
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
