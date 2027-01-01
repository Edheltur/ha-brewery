const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { withCards } = require("../fixture.cjs");

const tileModule = 86316;
const tileChunks = JSON.parse(
  execFileSync(
    process.execPath,
    [
      path.join(__dirname, "../../fixtures/action-menus/ha-chunks.cjs"),
      path.join(process.env.BREW_HA_FRONTEND, "frontend_latest"),
      "app.b5128a74bf2d8376.js",
      String(tileModule),
    ],
    { encoding: "utf8" },
  ),
);

const entries = ["en", "ru"].map((lang) => [
  lang,
  JSON.parse(
    execFileSync(
      ".venv/bin/python",
      [
        "-c",
        'from pathlib import Path; import yaml,json,sys; print(json.dumps(yaml.safe_load(Path(sys.argv[1]).read_text().split("\x60\x60\x60yaml", 1)[1].split("\x60\x60\x60", 1)[0])))',
        `docs/user/${lang}/hopping.md`,
      ],
      { encoding: "utf8" },
    ),
  ),
]);

withCards([process.argv[2]], async (browser, [{ url }]) => {
  for (const [language, config] of entries) {
    const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
    try {
      page.on("pageerror", (error) => console.error(error));
      await page.goto(url);
      await page.evaluate(
        async ({ config, language, tileChunks, tileModule }) => {
          await import("/modules.js");
          const { load } = await import("/runtime.js");
          const chunks = await Promise.all(tileChunks.map((name) => import("/ha/" + name)));
          for (const chunk of chunks) {
            for (const [id, factory] of Object.entries(chunk.__webpack_modules__)) {
              load.m[id] ??= factory;
            }
          }
          load(tileModule);
          await customElements.whenDefined("hui-tile-card");
          const tile = document.createElement("hui-tile-card");
          tile.setConfig(config);
          tile.id = "hop-tile";
          const unit = language === "ru" ? "шт" : "pc";
          const unavailable = language === "ru" ? "Недоступно" : "Unavailable";
          const localize = (key) => (key.endsWith(".unavailable") ? unavailable : key);
          const formatEntityState = (entity) =>
            entity.state === "unavailable"
              ? unavailable
              : `${entity.state} ${entity.attributes.unit_of_measurement}`;
          window.renderHopCount = async (state) => {
            tile.hass = {
              states: {
                [config.entity]: {
                  entity_id: config.entity,
                  state,
                  attributes: { unit_of_measurement: unit },
                },
              },
              formatEntityName: (_entity, name) => name,
              formatEntityState,
              localize,
              language,
              locale: { language },
              config: { unit_system: {} },
              entities: {},
              devices: {},
            };
            await tile.updateComplete;
            const stateDisplay = tile.shadowRoot.querySelector("state-display");
            stateDisplay._formatters = { formatEntityState };
            stateDisplay._i18n = { language, locale: { language }, localize };
            await stateDisplay.updateComplete;
          };
          document.querySelector("main").replaceChildren(tile);
        },
        { config, language, tileChunks, tileModule },
      );

      const tile = page.locator("#hop-tile");
      const stateDisplay = tile.locator("state-display");
      const labels =
        language === "ru"
          ? ["0 шт", "1 шт", "5 шт", "Недоступно"]
          : ["0 pc", "1 pc", "5 pc", "Unavailable"];
      const states = [];
      for (const [index, state] of ["0", "1", "5", "unavailable"].entries()) {
        await page.evaluate((value) => window.renderHopCount(value), state);
        const label = stateDisplay.getByText(labels[index], { exact: true });
        await label.waitFor();
        states.push({ state, rendered: await label.innerText() });
      }
      const geometry = await tile.evaluate((node) => {
        const card = node.shadowRoot.querySelector("ha-card");
        return { width: card.getBoundingClientRect().width, font: getComputedStyle(card).fontSize };
      });
      const targets = [];
      for (const field of ["ha-tile-info", "ha-tile-icon"]) {
        await page.evaluate(() => history.replaceState(null, "", "/brewery/ingredients"));
        const bounds = await tile.locator(field).boundingBox();
        assert.ok(bounds.width > 0 && bounds.height > 0);
        await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.waitForURL("**/brewery/hops");
        targets.push({
          tag: field,
          width: bounds.width,
          height: bounds.height,
          path: new URL(page.url()).pathname,
        });
      }
      console.log(
        JSON.stringify({ language, viewport: page.viewportSize(), geometry, states, targets }),
      );
    } finally {
      await page.close();
    }
  }
});
