const assert = require("node:assert/strict");
const scenarios = require("./scenarios.cjs");
const { withCards } = require("./fixture.cjs");
const { observeResponses } = require("./evidence.cjs");

async function behavior(browser, { url, manifest }, inputs, names = []) {
  const http = [];
  async function withPage(options, run, locale = "ru") {
    const page = await browser.newPage({ deviceScaleFactor: 2, ...options });
    const received = observeResponses(page, url, manifest, inputs, locale);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.clock.setFixedTime(new Date("2026-10-25T02:05:00Z"));
      const result = await run(page);
      http.push(await received());
      assert.deepEqual(errors, []);
      return result;
    } finally {
      await page.close();
    }
  }
  for (const name of names.length
    ? names
    : [
        "sparge",
        "recipe",
        "buttons",
        "spacing-current-measurements",
        "measurement-journal",
        "water-editor",
        "spacing-profile-invalid",
        "water-history",
        "water-planning",
        "kettle-volumes",
      ]) {
    console.log(manifest.sha, name);
    if (["carbonation-precision", "forced-co2", "priming-editor", "report-hops"].includes(name)) {
      const scenario =
        name === "carbonation-precision" ? require("./spunding-gravity.cjs") : scenarios[name];
      for (const width of [320, 360, 768]) {
        for (const language of ["en", "ru"]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 } },
            async (page) => {
              const state =
                name === "carbonation-precision"
                  ? await scenario.open(
                      page,
                      url,
                      language,
                      language === "ru",
                      true,
                      width === 320 && language === "ru",
                    )
                  : await scenario.open(page, url, language, language === "ru", true);
              assert.equal(
                await state.card.evaluate((node) => node.getBoundingClientRect().width),
                width,
              );
              if (name === "report-hops") await scenario.behavior(page, state);
              else await state.check();
            },
            language,
          );
          console.log(name, width, language, "20px passed");
        }
      }
      if (name === "report-hops") {
        await withPage(
          { viewport: { width: 344, height: 900 } },
          async (page) => {
            const state = await scenario.open(page, url, "ru", true, 28);
            assert.deepEqual(
              await state.card.evaluate((node) => [
                node.getBoundingClientRect().width,
                getComputedStyle(node).fontSize,
              ]),
              [320, "28px"],
            );
            await scenario.behavior(page, state);
          },
          "ru",
        );
        console.log(name, 320, "ru", "28px passed");
      }
      continue;
    }
    if (name === "hop-passport") {
      const scenario = require("./hop-passport.cjs");
      for (const width of [320, 360, 768]) {
        for (const [language, dark, fontSize] of [
          ["en", false, 20],
          ["ru", true, 20],
        ]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 } },
            (page) => scenario.check(page, url, width, language, dark, fontSize),
            language,
          );
          console.log(name, width, language, fontSize, "passed");
        }
      }
      continue;
    }
    if (
      [
        "extract-planning",
        "mead-planning",
        "hop-range",
        "cold-measurement-destination",
        "gravity-portion-preview",
        "stale-hop-start",
      ].includes(name)
    ) {
      for (const width of [320, 360, 768]) {
        for (const [language, dark] of [
          ["en", false],
          ["ru", true],
        ]) {
          await withPage(
            {
              viewport: { width: width + 24, height: 900 },
              ...(name === "hop-range" && { timezoneId: "Pacific/Honolulu" }),
            },
            async (page) => {
              if (name === "hop-range") {
                assert.equal(
                  await page.evaluate(() => new Date("2026-12-01T00:00:00Z").getDate()),
                  30,
                );
              }
              const state = await scenarios[name].open(page, url, language, dark);
              assert.equal(
                await state.card.evaluate((node) => node.getBoundingClientRect().width),
                width,
              );
              await state.check();
              await state.save?.();
              console.log(name, width, language, "20px passed");
            },
            language,
          );
        }
      }
      continue;
    }
    if (name === "kettle-residual") {
      for (const [width, language] of [
        [320, "en"],
        [360, "ru"],
        [768, "en"],
      ]) {
        for (const stale of [false, true]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 } },
            async (page) => {
              const scenario = scenarios[name];
              const state = await scenario.open(page, url, language, false, stale);
              assert.equal(
                await state.card.evaluate((node) => node.getBoundingClientRect().width),
                width,
              );
              await state.check();
              console.log(
                name,
                width,
                language,
                stale ? "outdated scale" : "current scale",
                "passed",
              );
            },
            language,
          );
        }
      }
      continue;
    }
    if (name === "recipe-notes") {
      const run = require("./recipe-notes.cjs");
      for (const options of [
        {},
        { batch: "planned", scale: 1.5 },
        { batch: "active", ordinary: true },
        { batch: "planned", scale: 1, mode: "sparse", lang: "en", ordinary: true },
        { mode: "sparse" },
        { mode: "single" },
        { mode: "empty" },
        { batch: "cancelled", scale: 1.5 },
        { batch: "cancelled", scale: 1, beforeStart: true, mode: "sparse", touch: true },
        { batch: "cancelled", scale: 1, beforeStart: true, unavailable: true },
      ]) {
        const locale = options.lang ?? "ru";
        const viewport = { width: options.lang === "en" ? 800 : 344, height: 600 };
        await withPage(
          { viewport, hasTouch: options.touch },
          (page) => run(page, url, options),
          locale,
        );
      }
      continue;
    }
    if (name === "brew-hop-refinement") {
      for (const width of [320, 360, 768]) {
        for (const language of ["en", "ru"]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 } },
            async (page) => {
              const state = await scenarios[name].open(page, url, language, language === "ru");
              assert.equal(
                await state.card.evaluate((node) => node.getBoundingClientRect().width),
                width,
              );
              await state.check();
              await state.checkWrites();
              console.log(name, width, language, "passed");
            },
            language,
          );
        }
      }
      continue;
    }
    if (name === "buttons") {
      await require("./action-menus/button-styles.cjs")(
        url,
        {
          width: 360,
          lang: "ru",
          size: 14,
          dark: true,
        },
        withPage,
      );
      continue;
    }
    const stress = name === "measurement-journal" || name === "water-editor";
    const width = stress ? 320 : name === "spacing-current-measurements" ? 760 : 360;
    const size = stress ? 28 : 14;
    await withPage(
      {
        viewport: { width: width + 24, height: 1100 },
        colorScheme: stress ? "light" : "dark",
      },
      async (page) => {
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

        // Both tabs use the same picker, language, theme and size. Return after restoring the token.
        if (name === "water-history") {
          const tiles = await scenarios["water-tiles"].select(state.card);
          await tiles.check();
          console.log("water-tiles", width, size, "passed");
          const restored = await scenario.select(state.card);
          await restored.check();
          await state.card.locator(".cities").waitFor();
          assert.equal(await state.card.locator(".matrix .cell:has(.star)").isVisible(), false);
          console.log("water-history restored, functional matrix hidden");
        }
      },
    );
  }
  return http;
}
function validateChecks(names = []) {
  const seen = new Set();
  for (const name of names) {
    assert.ok(!seen.has(name), "Duplicate check: " + name);
    seen.add(name);
  }
}
module.exports = { behavior, validateChecks };
if (require.main === module) {
  const [sha, ...names] = process.argv.slice(2);
  validateChecks(names);
  withCards([sha], async (browser, [card], inputs) => {
    const http = await behavior(browser, card, inputs, names);
    console.log(JSON.stringify({ build: card.manifest, http }));
  });
}
