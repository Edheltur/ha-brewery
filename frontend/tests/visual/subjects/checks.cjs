const assert = require("node:assert/strict");

module.exports = async function runSubject(name, scenarios, url, withPage) {
  if (name === "technology-headings") {
    const check = require("./technology-headings.cjs");
    for (const [width, language, size, extract] of [
      [320, "ru", 14],
      [360, "ru", 14],
      [360, "en", 14],
      [768, "en", 14],
      [320, "ru", 28],
      [360, "en", 14, true],
    ]) {
      await withPage(
        { viewport: { width: width + 24, height: 900 } },
        (page) => check(page, url, { width, language, size, extract }),
        language,
      );
      console.log(name, width, language, size, extract ? "extract" : "all grain", "passed");
    }
    return true;
  }

  if (["batch-navigation", "batch-shopping", "batch-carbonation"].includes(name)) {
    const scenario = {
      "batch-navigation": require("./batch-navigation.cjs"),
      "batch-shopping": require("./batch-shopping.cjs"),
      "batch-carbonation": require("./batch-carbonation.cjs"),
    }[name];
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        await withPage(
          { viewport: { width: width + 24, height: 900 }, hasTouch: name === "batch-carbonation" },
          (page) => scenario(page, url, width, language),
          language,
        );
      }
    }
    return true;
  }

  if (name === "carbonation-navigation") {
    const { carbonation } = require("./batch-navigation.cjs");
    for (const [width, language, history] of [
      [320, "en", true],
      [360, "ru", true],
      [320, "ru", false],
    ]) {
      await withPage(
        { viewport: { width: width + 24, height: 900 } },
        (page) => carbonation(page, url, language, history),
        language,
      );
    }
    return true;
  }

  if (name === "carbonation-timeline") {
    const timeline = require("./carbonation-timeline.cjs");
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        for (const scenario of ["session", "day", "seconds"]) {
          await withPage(
            { viewport: { width: width + 24, height: 600 }, hasTouch: true, isMobile: true },
            (page) => timeline(page, url, width, language, scenario),
            language,
          );
        }
        for (const dark of [false, true]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 }, hasTouch: true, isMobile: true },
            (page) => timeline(page, url, width, language, "session", { dark }),
            language,
          );
        }
      }
    }
    return true;
  }

  if (name === "waiting-feedback") {
    const { cooling, passports } = require("./waiting-feedback.cjs");
    const viewport = { width: 344, height: 900 };
    for (const [width, lang] of [
      [320, "ru"],
      [360, "en"],
    ]) {
      await withPage(
        { viewport: { width: width + 24, height: 600 }, hasTouch: true, isMobile: true },
        (page) => cooling(page, url, width, lang),
        lang,
      );
    }
    await withPage({ viewport, reducedMotion: "reduce" }, (page) => passports(page, url), "en");
    return true;
  }

  if (name === "carbonation-metrics") {
    const metrics = require("./carbonation-metrics.cjs");
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        for (const dark of [false, true]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 } },
            (page) => metrics(page, url, width, language, dark),
            language,
          );
        }
      }
    }
    return true;
  }
  if (name === "carbonation-actions") {
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        await withPage(
          { viewport: { width: width + 24, height: 900 } },
          async (page) => {
            const state = await scenarios[name].open(page, url, language, language === "ru", 20);
            const size = await state.card.evaluate((node) => [
              node.getBoundingClientRect().width,
              getComputedStyle(node).fontSize,
            ]);
            assert.deepEqual(size, [width, "20px"]);
            await state.check();
          },
          language,
        );
        console.log(name, width, language, "20px passed");
      }
    }
    return true;
  }
  if (name === "forced-co2") {
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        for (const dark of [false, true]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 } },
            async (page) => {
              const state = await scenarios[name].open(page, url, language, dark, true);
              assert.equal(
                await state.card.evaluate((node) => node.getBoundingClientRect().width),
                width,
              );
              await state.check();
            },
            language,
          );
          console.log(name, width, language, dark ? "dark" : "light", "28px passed");
        }
      }
    }
    return true;
  }
  if (name === "spunding-gravity") {
    const subject = require("./spunding-gravity.cjs");
    await withPage({ viewport: { width: 384, height: 900 } }, async (page) => {
      const state = await subject.open(page, url, "ru", true);
      await state.check();
    });
    for (const [language, width] of [
      ["ru", 320],
      ["en", 360],
    ]) {
      await withPage(
        { viewport: { width: width + 24, height: 900 }, hasTouch: true },
        (page) => subject.workflow(page, url, language),
        language,
      );
    }
    return true;
  }
  if (["carbonation-precision", "priming-editor", "report-hops"].includes(name)) {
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
      for (const [width, language, dark] of [
        [360, "ru", true],
        [320, "ru", false],
        [320, "en", true],
      ]) {
        await withPage(
          { viewport: { width: width + 24, height: 900 }, locale: "en-US", timezoneId: "UTC" },
          async (page) => {
            const { section } = await scenario.open(page, url, language, dark, 20, "regional");
            assert.deepEqual(
              await page.evaluate(() => {
                const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
                return [locale, timeZone, document.body.classList.contains("dark")];
              }),
              ["en-US", "UTC", dark],
            );
            for (const [mode, time] of [
              ["system", "12:07 AM"],
              ["24", "00:07"],
              ["12", "12:07 AM"],
              ["language", language === "ru" ? "00:07" : "12:07 AM"],
            ]) {
              await page.evaluate((format) => fixture.setHopClock(format), mode);
              const observation = section.locator('time[datetime="2026-12-29T19:07:45Z"]').filter({
                hasText: new RegExp(`^${language === "ru" ? "30 дек" : "Dec 30"}.*${time}$`, "u"),
              });
              await observation.waitFor();
              assert.ok(
                await observation.evaluate((node) => {
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  const bounds = node.parentElement.getBoundingClientRect();
                  const rects = [...range.getClientRects()];
                  return (
                    rects.length > 0 &&
                    rects.every(
                      ({ left, right, top, bottom, width, height }) =>
                        width > 0 &&
                        height > 0 &&
                        left >= Math.max(0, bounds.left) - 1 &&
                        right <= Math.min(innerWidth, bounds.right) + 1 &&
                        top >= bounds.top - 1 &&
                        bottom <= bounds.bottom + 1,
                    )
                  );
                }),
                `Observation fits at ${width}px, ${language}, ${mode}`,
              );
            }
          },
          language,
        );
        console.log(name, "regional HA clock", width, language, dark ? "dark" : "light", "passed");
      }
    }
    return true;
  }
  if (name === "hop-range") {
    const { currentRangeRace } = require("./hop-range.cjs");
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        for (const dark of [false, true]) {
          const late = width === 320 && language === "ru" && dark;
          await withPage(
            { viewport: { width: width + 24, height: 1000 } },
            (page) => currentRangeRace(page, url, language, dark, width, late),
            language,
          );
          console.log(name, width, language, dark ? "dark" : "light", "28px passed");
        }
      }
    }
  }
  if (name === "hop-recommendation") {
    const { recommendation } = require("./hop-range.cjs");
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        for (const dark of [false, true]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 } },
            async (page) => {
              const { card, check } = await recommendation.open(page, url, language, dark);
              assert.equal(
                await card.evaluate((node) => node.getBoundingClientRect().width),
                width,
              );
              await check();
            },
            language,
          );
          console.log(name, width, language, dark ? "dark" : "light", "28px passed");
        }
      }
    }
    return true;
  }
  if (name === "hop-editor-qa") {
    const { editorQa: scenario, noPackages } = require("./hop-range.cjs");
    for (const [width, language, dark, fontSize] of [
      [320, "ru", true, 28],
      [320, "en", false, 28],
      [360, "ru", false, 28],
      [360, "en", false, 28],
      [768, "ru", false, 20],
    ]) {
      for (const subject of [scenario, noPackages]) {
        await withPage(
          { viewport: { width: width + 24, height: 900 } },
          async (page) => {
            const { card, check } = await subject.open(page, url, language, dark, fontSize);
            assert.equal(await card.evaluate((node) => node.getBoundingClientRect().width), width);
            await check();
          },
          language,
        );
      }
      console.log(name, width, language, fontSize, "passed");
    }
    return true;
  }
  if (name === "hop-passport") {
    const scenario = require("./hop-passport.cjs");
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        for (const manage of [false, true]) {
          await withPage(
            {
              viewport: {
                width: width + 24,
                height: width === 320 && language === "en" ? 640 : 900,
              },
            },
            (page) => scenario.deletion(page, url, width, language, manage),
            language,
          );
          console.log(name, "deletion", width, language, manage ? "manage" : "picker", "passed");
        }
      }
    }
    for (const width of [320, 360, 768]) {
      for (const [language, dark, fontSize] of [
        ["en", false, 20],
        ["en", true, 20],
        ["ru", false, 20],
        ["ru", true, 20],
      ]) {
        await withPage(
          { viewport: { width: width + 24, height: 900 } },
          (page) => scenario.check(page, url, width, language, dark, fontSize),
          language,
        );
        console.log(name, width, language, dark ? "dark" : "light", fontSize, "passed");
      }
    }
    for (const [width, language, dark] of [
      [320, "ru", true],
      [360, "en", false],
    ]) {
      await withPage(
        { viewport: { width: width + 24, height: 900 } },
        (page) => scenario.manage(page, url, language, dark),
        language,
      );
      console.log(name, "management", width, language, "20px passed");
    }
    await withPage(
      { viewport: { width: 344, height: 900 } },
      (page) => scenario.coldPicker(page, url),
      "ru",
    );
    console.log(name, "cold picker and pending save passed");
    return true;
  }
  if (
    [
      "extract-planning",
      "mead-planning",
      "hop-range",
      "hop-unavailable",
      "hop-unknown-f",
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
            // The mead workflow checks its final editor inside open(), including for visual comparisons.
            if (name !== "mead-planning") await state.check();
            await state.save?.();
            console.log(name, width, language, "20px passed");
          },
          language,
        );
      }
    }
    return true;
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
    return true;
  }
  if (name === "active-brew-header") {
    const { activeBrewHeader } = require("./recipe-notes.cjs");
    for (const lang of ["ru", "en"]) {
      await withPage(
        { viewport: { width: 384, height: 900 }, hasTouch: lang === "en" },
        (page) => activeBrewHeader(page, url, lang),
        lang,
      );
    }
    return true;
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
    return true;
  }
  if (name === "brew-hop-refinement") {
    for (const width of [320, 360]) {
      for (const language of ["en", "ru"]) {
        for (const dark of [false, true]) {
          await withPage(
            { viewport: { width: width + 24, height: 900 } },
            async (page) => {
              const state = await scenarios[name].open(
                page,
                url,
                language,
                dark,
                true,
                width === 360 && !dark,
              );
              const size = await state.card.evaluate((node) => [
                node.getBoundingClientRect().width,
                getComputedStyle(node).fontSize,
              ]);
              assert.deepEqual(size, [width, "28px"]);
              await state.check();
              if (width === 320) await state.checkRecovery(dark);
              else await state.checkWrites();
              console.log(name, width, language, dark, "28px passed");
            },
            language,
          );
        }
      }
    }
    return true;
  }
  return false;
};
