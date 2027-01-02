const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { readFileSync } = require("node:fs");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

async function main() {
  const schorle = process.argv.includes("--schorle");
  const bridge = spawn(".venv/bin/python", ["tests/soda_browser_bridge.py"], {
    env: { ...process.env, PYTHONPATH: ".:tests" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const reader = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
  let requests = Promise.resolve();
  function ha(msg) {
    const next = requests.then(async () => {
      bridge.stdin.write(JSON.stringify(msg) + "\n");
      const reply = JSON.parse((await reader.next()).value);
      return reply;
    });
    requests = next.catch(() => {});
    return next;
  }
  async function send(type, fields) {
    const reply = await ha({ type: "brewery/" + type, ...fields });
    assert.ok(reply.success, JSON.stringify(reply));
    return reply.result;
  }
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--no-sandbox"],
  });
  try {
    const [{ beerjson: beer }] = JSON.parse(
      readFileSync("custom_components/brewery/schemas/recipe.json", "utf8"),
    ).examples;
    const [otherSoda] = JSON.parse(
      readFileSync(
        `tests/fixtures/${schorle ? "rokada-soda" : "apple-schorle"}.beerjson.json`,
        "utf8",
      ),
    ).beerjson.recipes;
    const mead = {
      ...beer,
      name: "Мёд с пасеки",
      type: "mead",
      color_estimate: { unit: "SRM", value: 4 },
      ingredients: {
        ...beer.ingredients,
        fermentable_additions: beer.ingredients.fermentable_additions.map((addition) => ({
          ...addition,
          name: "Honey",
          type: "sugar",
        })),
      },
    };
    for (const source of [beer, mead, otherSoda]) {
      await send("recipes/import", {
        document: JSON.stringify({ beerjson: { version: 3, recipes: [source] } }),
        position: 0,
      });
    }
    for (const [lang, width, dark] of [
      ["en", 320, false],
      ["ru", 360, true],
    ]) {
      const name = schorle ? "apple-schorle" : "rokada-soda";
      const fixture = JSON.parse(readFileSync(`tests/fixtures/${name}.beerjson.json`, "utf8"));
      const [source] = fixture.beerjson.recipes;
      source.name += ` · ${lang}`;
      const { recipe } = await send("recipes/import", {
        document: JSON.stringify(fixture),
        position: 0,
      });
      const created = await send("batches/create", {
        recipe_id: recipe.id,
        planned_at: "2026-12-10T12:15:00Z",
        mash_water_volume: schorle ? 2.5 : 5,
        sparge_water_volume: 0,
        sparge_water_reserve_volume: 0,
        recipe_scale: 5,
        expected_recipe_revision: 1,
      });
      const batch_id = created.batch.id;
      const calculation = {
        preferred_forms: schorle
          ? ["calcium_sulfate_dihydrate"]
          : source.ingredients.miscellaneous_additions.map(({ name }) => name),
      };
      const common = { batch_id, expected_revision: created.revision, calculation };
      const preview = await send("batches/preview_water_plan", common);
      const accepted = await send("batches/accept_water_plan", {
        ...common,
        confirmation: preview.confirmation,
      });
      await send("batches/start", {
        batch_id,
        expected_revision: accepted.revision,
        expected_recipe_revision: 1,
      });
      const page = await browser.newPage({ viewport: { width: width + 24, height: 650 } });
      const pageErrors = [];
      const writes = [];
      const calls = [];
      const savedPlan = Promise.withResolvers();
      const measurementAction = schorle ? "measure_mixture_volume" : "measure_water_volume";
      const measurementTemperature = schorle ? 20 : 4;
      const measurementCommitted = Promise.withResolvers();
      const releaseMeasurementAck = Promise.withResolvers();

      page.on("pageerror", (e) => pageErrors.push(e.stack));
      page.on("console", (m) => m.type() === "error" && console.error("console", m.text()));
      await page.exposeFunction("haRequest", async (msg) => {
        calls.push(msg.type);
        const reply = await ha(msg);
        if (msg.type === "brewery/batches/create") savedPlan.resolve(reply);
        if (msg.type === "brewery/brews/execute") {
          writes.push({ msg, reply });
          if (msg.action === measurementAction) {
            measurementCommitted.resolve();
            await releaseMeasurementAck.promise;
          }
        }
        return reply;
      });
      await page.route("**/fixture.js", async (route) => {
        let source = readFileSync("frontend/tests/fixtures/action-menus/fixture.js", "utf8");
        source = source.replace(
          "    subscribeBrew(cb, msg.batch_id);",
          '    cb(await callWS({type:"brewery/brews/get", batch_id:msg.batch_id}));',
        );
        source = source.replace("el.hass = client;", "window.sodaProbe = true; el.hass = client;");
        source = source.replace(
          "const callWS = async (msg) => {",
          `const callWS = async (msg) => {
  if (msg.type.startsWith("brewery/") && !msg.type.endsWith("/subscribe")) {
    const reply = await window.haRequest(msg);
    if (!reply.success) throw reply.error;
    return reply.result;
  }`,
        );
        await route.fulfill({ contentType: "text/javascript", body: source });
      });
      const card = page.locator("brewery-card");
      const ru = lang === "ru";
      const info = `lang=${lang}&batchNavigation&carbonationHistoryOff&size=28&primingVisual${dark ? "&dark" : ""}`;
      async function openFixture() {
        await page.goto(
          `${process.env.BREW_FIXTURE_URL || "http://127.0.0.1:4217/"}?${info}&sodaBrew=${batch_id}`,
        );
        await page.waitForFunction(() => window.sodaProbe, { timeout: 45000 });
        await page.evaluate(() => window.registerPrimingControls());
        await card.evaluate((node) => {
          node.style.setProperty("--ha-font-size-m", "28px");
          node.style.fontSize = "28px";
        });
      }
      await openFixture();
      async function assertSchorleControls() {
        assert.doesNotMatch(
          await card.innerText(),
          /\b(?:OG|FG|IBU|SG|ABV)\b|efficiency|КПД|fermenter|фермент[её]р|original gravity|final gravity|начальная плотность|конечная плотность|гидромодуль|mash ratio/i,
        );
        assert.equal(await card.locator("#batch-tab-fermentation").count(), 0);
      }
      async function glassOutline(glass) {
        await glass.waitFor();
        if (source.carbonation > 0) {
          await glass.locator("circle").first().waitFor();
        } else if (!schorle) {
          await glass.locator('[clip-path] > path[fill^="rgba"]').waitFor();
        }
        const evidence = await glass.evaluate((node) => {
          const box = node.getBoundingClientRect();
          const parent = node.parentElement.getBoundingClientRect();
          return {
            width: box.width,
            height: box.height,
            inBounds:
              box.left >= parent.left &&
              box.right <= parent.right &&
              box.top >= parent.top &&
              box.bottom <= parent.bottom,
            hidden: node.getAttribute("aria-hidden"),
            outline: node.querySelector(":scope > path")?.getAttribute("d"),
            foam: Boolean(node.querySelector('[fill="#f4ead6"]')),
            bubbles: node.querySelectorAll("circle").length,
            fill: node.querySelector("[clip-path] > path")?.getAttribute("fill"),
          };
        });
        assert.deepEqual([evidence.width, evidence.height], [32, 40]);
        assert.equal(evidence.inBounds, true);
        assert.equal(evidence.hidden, "true");
        assert.ok(evidence.outline);
        assert.equal(evidence.foam, false);
        assert.equal(evidence.bubbles, source.carbonation > 0 ? 3 : 0);
        if (schorle) assert.equal(evidence.fill, undefined);
        else assert.match(evidence.fill, /^rgba/);
        return evidence.outline;
      }
      const heading = card.locator(".recipe-heading > svg");
      const row = card.locator(".recipe-row").filter({ hasText: source.name });
      const rowGlass = await glassOutline(row.locator(".recipe-glass > svg"));
      const otherGlasses = card.locator(".recipe-row .recipe-glass > svg");
      const outlines = await otherGlasses.evaluateAll((glasses) =>
        glasses.map((glass) => glass.querySelector(":scope > path")?.getAttribute("d")),
      );
      assert.ok(outlines.length >= 4);
      assert.equal(new Set(outlines).size, 4);

      assert.ok((await row.ariaSnapshot()).includes(source.name));
      if (process.env.BREW_GLASS_SCREENSHOTS) {
        const path = `${process.env.BREW_GLASS_SCREENSHOTS}/BREW-0371-${name}-${lang}-${width}`;
        await card.screenshot({ path: `${path}-catalog.png` });
      }
      await row.click();
      assert.equal(await glassOutline(heading), rowGlass);
      const planReadStart = calls.length;
      await card
        .getByRole("button", { name: ru ? "Запланировать партию" : "Plan a batch", exact: true })
        .click();
      const creation = card.locator(".creation-heading > svg");
      assert.equal(await glassOutline(creation), rowGlass);
      if (process.env.BREW_GLASS_SCREENSHOTS) {
        const path = `${process.env.BREW_GLASS_SCREENSHOTS}/BREW-0371-${name}-${lang}-${width}`;
        await card.screenshot({ path: `${path}-create.png` });
      }
      assert.deepEqual(
        calls
          .slice(planReadStart)
          .filter((type) =>
            [
              "brewery/batches/create_form",
              "brewery/recipes/get",
              "brewery/batches/create",
            ].includes(type),
          ),
        ["brewery/batches/create_form"],
      );
      await card.locator('input[id$="-planned_at"]').fill("2026-12-11T12:15");
      await card
        .getByRole("button", { name: ru ? "Создать партию" : "Create batch", exact: true })
        .click();
      const savedReply = await Promise.race([
        savedPlan.promise,
        new Promise((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Create request missing: ${calls.join(", ")}`)),
            15000,
          );
          timer.unref();
        }),
      ]);
      assert.ok(savedReply.success, JSON.stringify(savedReply));
      const savedPlanId = savedReply.result.batch.id;
      assert.notEqual(savedPlanId, batch_id);
      await card.locator("#batch-tab-technology").waitFor();
      assert.equal(await glassOutline(heading), rowGlass);
      await send("batches/delete", { batch_id: savedPlanId, expected_revision: 1 });
      await openFixture();
      await card
        .locator(".batches ha-list-item-button")
        .filter({ hasText: source.name })
        .first()
        .click({ timeout: 20000 });
      const planningGlass = await glassOutline(heading);
      assert.equal(planningGlass, rowGlass);
      await card.locator("#batch-tab-technology").click();
      if (schorle) {
        const plan = card
          .getByText(ru ? "Номинальный объём смеси" : "Nominal mixture", {
            exact: true,
          })
          .locator("..");
        await plan.waitFor();
        assert.match(await plan.innerText(), /5\s*(?:l|л).*1:1/is);
        await card.getByText(ru ? /Храните в холодильнике/ : /Keep refrigerated/).waitFor();
        await assertSchorleControls();
        assert.equal(
          await plan.locator("dd").evaluate((node) => getComputedStyle(node).fontSize),
          "28px",
        );
      }
      await card.getByText(ru ? "Открыть варку" : "Open brew", { exact: true }).click();
      for (const label of ru
        ? [
            /^Вода (обратного осмоса )?готова$/,
            /^Ёмкость готова$/,
            /^Приборы готовы$/,
            /^Перейти к минерализации$/,
            /^Растворить минеральные соли$/,
          ]
        : [
            /^(RO )?Water ready$/i,
            /^Container ready$/,
            /^Instruments ready$/,
            /^Continue to mineralization$/,
            /^Dissolve mineral salts$/,
          ]) {
        const checkbox = card.getByRole("checkbox", { name: label });
        const button = card.getByRole("button", { name: label });
        await checkbox.or(button).first().waitFor({ timeout: 15000 });
        if (await checkbox.count())
          await checkbox.and(card.locator("input:not(:disabled)")).first().press("Space");
        else await button.first().click();
      }
      if (schorle) {
        await card
          .getByRole("button", {
            name: ru ? "Смешать с соком" : "Mix with juice",
            exact: true,
          })
          .click();
        await page
          .getByRole("button", {
            name: ru ? "Завершить этап" : "Finish stage",
            exact: true,
          })
          .click();
        await card.getByText(ru ? /Храните в холодильнике/ : /Keep refrigerated/).waitFor();
        await card
          .getByRole("heading", { name: ru ? "Смешивание напитка" : "Mixing the drink" })
          .waitFor();
        await assertSchorleControls();
        const addition = card.getByRole("checkbox", { name: /Пастеризованный яблочный сок/ });
        await addition.and(card.locator("input:not(:disabled)")).press("Space");
        await card
          .getByRole("checkbox", {
            name: /Пастеризованный яблочный сок/,
            checked: true,
          })
          .waitFor();
        const state = await send("brews/get", { batch_id });
        const dose = state.journal
          .flatMap(({ entries }) => entries)
          .find(({ entry }) => entry.type === "ingredient_added").entry;
        assert.equal(dose.recipe_addition_index, 0);
        assert.equal(dose.amount.value, 2.5);
      }
      await card
        .getByText(
          schorle
            ? ru
              ? "Измерить объём смеси при 20 °C"
              : "Measure mixture volume at 20 °C"
            : ru
              ? "Измерить объём и температуру воды"
              : "Measure water volume and temperature",
          { exact: true },
        )
        .click();
      for (const [field, value] of [
        ["value", ru ? "4,8" : "4.8"],
        ["temperature", String(measurementTemperature)],
      ]) {
        const input = card.locator(`[data-form-field="${field}"] input`);
        await input.fill(value);
        const geometry = await input.evaluate((node) => {
          const field = node.getRootNode().host;
          const inputBox = node.getBoundingClientRect();
          const controlBox = field.getBoundingClientRect();
          return {
            font: getComputedStyle(node).fontSize,
            width: inputBox.width,
            contained:
              inputBox.left >= controlBox.left - 1 && inputBox.right <= controlBox.right + 1,
            clipped: node.scrollWidth > node.clientWidth + 1,
          };
        });
        assert.equal(geometry.font, "28px");
        assert.ok(
          geometry.width > 0 && geometry.contained && !geometry.clipped,
          JSON.stringify(geometry),
        );
      }
      await card.getByRole("button", { name: ru ? "Подтвердить" : "Confirm", exact: true }).click();
      await measurementCommitted.promise;
      try {
        const pending = await send("brews/get", { batch_id });
        const measurements = pending.journal
          .flatMap(({ entries }) => entries)
          .map(({ entry }) => entry)
          .filter((entry) => entry.type === "measurement" && entry.metric === "volume");
        assert.equal(measurements.length, 1);
        assert.equal(measurements[0].value.volume.value, 4.8);
        assert.equal(measurements[0].value.temperature.value, measurementTemperature);
        assert.equal(writes.filter(({ msg }) => msg.action === measurementAction).length, 1);
      } finally {
        releaseMeasurementAck.resolve();
      }

      await card
        .getByRole("button", {
          name: schorle
            ? ru
              ? "Завершить смешивание"
              : "Finish mixing"
            : ru
              ? "Завершить подготовку воды"
              : "Finish preparing water",
          exact: true,
        })
        .click();
      await card.locator("article.report").waitFor({ timeout: 15000 });
      await card
        .locator("article.report header .recipe-heading")
        .getByText(source.name, { exact: true })
        .waitFor();
      assert.equal(
        await glassOutline(card.locator("article.report .recipe-heading > svg")),
        planningGlass,
      );
      const waterReport = await card.locator("article.report > section").first().innerText();
      assert.match(waterReport, /4[.,]8/);
      assert.match(waterReport, schorle ? /20\s*(?:°)?C/ : /4\s*(?:°)?C/);
      assert.doesNotMatch(waterReport, /OG|FG|IBU|efficiency|КПД/i);
      if (schorle) await assertSchorleControls();
      await card
        .getByRole("button", { name: ru ? "Детали партии" : "Batch details", exact: true })
        .click();
      await card.locator("#batch-tab-carbonation").click();
      await card
        .getByRole("button", { name: ru ? "Новый сеанс" : "New session", exact: true })
        .click();
      const temperature = card.getByLabel(
        ru
          ? /Температура (пива|воды)|^Температура$/
          : /Beer temperature|Water temperature|^Temperature$/,
      );
      await temperature.first().fill("4");
      await card
        .getByText(
          schorle
            ? ru
              ? /Для смеси с соком расчёт CO₂ недоступен/
              : /CO₂ estimates are unavailable for mixtures with juice/
            : ru
              ? /Для этого минерального состава расчёт недоступен/
              : /Estimate unavailable for this mineral composition/,
        )
        .waitFor();
      await card.getByRole("button", { name: ru ? "Начать" : "Start", exact: true }).click();
      await card
        .getByRole("button", {
          name: ru ? "Подтвердить подключение" : "Confirm connection",
          exact: true,
        })
        .waitFor();
      const carbonated = await send("carbonation/get", { batch_id });
      assert.equal(carbonated.batch.carbonations.length, 1);
      assert.equal(carbonated.batch.carbonations[0].method, "forced");
      const [session] = carbonated.batch.carbonations;
      assert.equal(session.volume_l, 4.8);
      assert.equal(carbonated.forced_processes[session.id].stage, "connecting");
      assert.equal(calls.filter((type) => type === "brewery/carbonation/execute").length, 1);
      assert.equal(
        await card.evaluate((node) => Math.round(node.getBoundingClientRect().width)),
        width,
      );
      assert.equal(writes.length, schorle ? 10 : 7);
      assert.ok(writes.every(({ reply }) => reply.success));
      assert.deepEqual(pageErrors, []);
      console.log(lang, width, name, "report and manual forced session passed");
      await page.close();
    }
  } finally {
    await browser.close();
    bridge.stdin.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
