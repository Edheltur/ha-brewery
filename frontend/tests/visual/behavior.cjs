const assert = require("node:assert/strict");
const planSubject = require("./subjects/checks.cjs");
const scenarios = require("./scenarios.cjs");
const { withCards } = require("./fixture.cjs");
const { observeResponses } = require("./evidence.cjs");

function planChecks(url, names) {
  const plan = [];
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
    let profile = 0;
    const add = (run) => plan.push({ name, profile: ++profile, run, messages: [] });
    const addPage = (options, run, locale) => add((withPage) => withPage(options, run, locale));
    const passed = (...message) => plan.at(-1).messages.push(message);
    if (planSubject(name, scenarios, url, { addPage, passed })) continue;
    if (name === "brew-action-details") {
      const matrix = require("./action-menus/matrix.cjs");
      matrix(url, addPage);
      matrix.plannedAdditions(url, addPage);
      continue;
    }
    if (name === "transfer-cards") {
      require("./action-menus/matrix.cjs").transferCards(url, addPage);
      continue;
    }
    if (name === "buttons") {
      // The catalog comparison and final font-size change share one ordered job.
      add((withPage) =>
        require("./action-menus/button-styles.cjs")(
          url,
          { width: 360, lang: "ru", size: 14, dark: true },
          withPage,
        ),
      );
      continue;
    }
    const stress = name === "measurement-journal" || name === "water-editor";
    const width = stress ? 320 : name === "spacing-current-measurements" ? 760 : 360;
    const size = stress ? 28 : 14;
    addPage(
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
  return plan;
}

async function behavior(browser, { url, manifest }, inputs, names = []) {
  const slots = process.env.BREW_BEHAVIOR_PAGES ?? "1";
  assert.ok(slots === "1" || slots === "2", "BREW_BEHAVIOR_PAGES must be 1 or 2");
  const plan = planChecks(url, names);
  const results = [];
  let next = 0;
  let failure;

  async function worker() {
    while (!failure && next < plan.length) {
      const index = next++;
      const { name, profile, run } = plan[index];
      const http = [];
      let step = 0;
      const fail = (error, details = "") => {
        failure ??= new Error(
          `${manifest.sha} ${name} profile ${profile}${details}: ${error.message}`,
          { cause: error },
        );
      };
      try {
        await run(async (options, check, locale = "ru") => {
          if (failure) throw failure;
          const details = ` page ${++step} (${locale}, ${JSON.stringify(options)})`;
          let context;
          try {
            context = await browser.newContext({ deviceScaleFactor: 2, ...options });
            const page = await context.newPage();
            const received = observeResponses(page, url, manifest, inputs, locale);
            const errors = [];
            page.on("pageerror", (error) => errors.push(error.message));
            await page.clock.setFixedTime(new Date("2026-10-25T02:05:00Z"));
            const result = await check(page);
            http.push(await received());
            assert.deepEqual(errors, []);
            return result;
          } catch (error) {
            fail(error, details);
            throw error;
          } finally {
            await context?.close();
          }
        });
        results[index] = http;
      } catch (error) {
        fail(error);
      }
    }
  }

  await Promise.all(Array.from({ length: Number(slots) }, worker));
  if (failure) throw failure;
  let previous;
  for (const { name, messages } of plan) {
    if (previous !== name) console.log(manifest.sha, name);
    previous = name;
    for (const message of messages) console.log(...message);
  }
  return results.flat();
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
