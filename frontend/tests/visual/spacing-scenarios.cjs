const assert = require("node:assert/strict");

async function open(page, url, language, dark, params) {
  const query = new URLSearchParams({ lang: language, visualEvidence: "", ...params });
  if (dark) query.set("dark", "");
  await page.goto(new URL("?" + query, url).href);
  return page.locator("brewery-card");
}

async function openPicker(page, url, language, dark) {
  const card = await open(page, url, language, dark, { numericEditors: "", spacingProfiles: "" });
  await card.locator(".recipes .recipe-row").click();
  // The comparison fixture opens the candidate editor and the BASE expansion panel.
  const profileAction = card.locator(".recipe-water .profile-heading > ha-icon-button");
  const legacy = card.locator("ha-expansion-panel").first();
  await profileAction.or(legacy).first().waitFor();
  if (await profileAction.count()) {
    await profileAction.click();
  } else {
    await legacy.getByRole("button").first().click();
    await legacy.evaluate(async (element) => {
      const animations = [...element.shadowRoot.querySelectorAll("*")].flatMap((node) =>
        node.getAnimations(),
      );
      await Promise.allSettled(animations.map((animation) => animation.finished));
    });
  }
  await card.locator(".concentrations").waitFor();
  return card;
}

async function openBrew(page, url, language, dark, params = {}) {
  const card = await open(page, url, language, dark, { brew: "", ...params });
  await card.locator(".batches ha-list-item-button").click();
  const openAction = card.getByText(language === "ru" ? "Открыть варку" : "Open brew", {
    exact: true,
  });
  await openAction.waitFor({ state: "attached" });
  if (!(await openAction.isVisible())) await card.locator("#batch-tab-technology").click();
  await openAction.click();
  await card.locator(".brew-controls").waitFor();
  return card;
}

async function openWaterPlanning(page, url, language, dark, params = {}) {
  const card = await open(page, url, language, dark, {
    batch: "planned",
    waterPlanning: "target",
    ...params,
  });
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  await card
    .getByRole("button", {
      name: language === "ru" ? "Изменить водоподготовку" : "Edit water preparation",
      exact: true,
    })
    .click();
  return card;
}

async function layout(page, { card, check }) {
  return { geometryChecks: await check?.(card) };
}

const target = (selector, ...properties) => ({ selector, properties });
const screen = target("ha-card.card", "padding");
const density = '.entry:has([data-code="ui.density.temperature_outside_correction"])';
const acidity =
  '.entry:has(.instrument-detail):not(:has([data-code="ui.density.temperature_outside_correction"]))';
const volume = ".entry:has(.facts > .measurement-detail)";

async function within(element) {
  assert.ok(
    await element.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    "Unexpected horizontal overflow",
  );
}

// Scroll the real control into view, then intersect its painted content with
// every clipping ancestor, including hosts of shadow roots and slotted content.
async function visibleGeometry(locator, options = {}) {
  await locator.scrollIntoViewIfNeeded();
  const evidence = await locator.evaluate((node, { kind, neighbors }) => {
    const rect = ({ left, top, right, bottom }) => ({ left, top, right, bottom });
    const ranges = () => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects(), rect);
    };
    const host = (element) =>
      element.assignedSlot || element.parentElement || element.getRootNode().host;
    const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const clip = { ...viewport };
    for (let ancestor = host(node); ancestor; ancestor = host(ancestor)) {
      const css = getComputedStyle(ancestor);
      const box = ancestor.getBoundingClientRect();
      if (css.overflowX !== "visible") {
        clip.left = Math.max(clip.left, box.left + ancestor.clientLeft);
        clip.right = Math.min(clip.right, box.left + ancestor.clientLeft + ancestor.clientWidth);
      }
      if (css.overflowY !== "visible") {
        clip.top = Math.max(clip.top, box.top + ancestor.clientTop);
        clip.bottom = Math.min(clip.bottom, box.top + ancestor.clientTop + ancestor.clientHeight);
      }
    }
    const box = rect(node.getBoundingClientRect());
    let painted = kind === "text" ? ranges() : [box];
    if (kind === "input") {
      const css = getComputedStyle(node);
      const canvas = document.createElement("canvas").getContext("2d");
      canvas.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
      const metrics = canvas.measureText(node.value.at(-1));
      const total = canvas.measureText(node.value).width;
      const left = box.left + node.clientLeft + parseFloat(css.paddingLeft);
      const contentWidth =
        node.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      const endAligned =
        css.textAlign === "right" || (css.textAlign === "end" && css.direction === "ltr");
      const right = left + (endAligned ? Math.max(total, contentWidth) : total) - node.scrollLeft;
      const y = (box.top + box.bottom + metrics.actualBoundingBoxAscent) / 2;
      painted = [
        {
          left: right - metrics.width,
          right,
          top: y - metrics.actualBoundingBoxAscent,
          bottom: y + metrics.actualBoundingBoxDescent,
        },
      ];
      clip.left = Math.max(clip.left, left);
      clip.right = Math.min(
        clip.right,
        box.left + node.clientLeft + node.clientWidth - parseFloat(css.paddingRight),
      );
    }
    const actionHost = node.getRootNode().host;
    const actions = actionHost?.closest(".picker > .actions");
    const adjacentActions = actions
      ? [...actions.querySelectorAll("ha-button")].filter((other) => other !== actionHost)
      : [];
    const peers = [
      ...adjacentActions,
      ...(neighbors ? Array.from(node.getRootNode().querySelectorAll(neighbors)) : []),
    ]
      .filter((element) => element !== node && !element.contains(node))
      .map((element) => rect(element.getBoundingClientRect()));
    return {
      box,
      clip,
      painted,
      peers,
      visible: node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
    };
  }, options);
  const { painted, clip, peers } = evidence;
  assert.ok(evidence.visible && painted.length, "Target is not painted");
  for (const part of painted) {
    assert.ok(part.right > part.left && part.bottom > part.top, "Empty painted rectangle");
    assert.ok(
      part.left >= clip.left - 1 &&
        part.right <= clip.right + 1 &&
        part.top >= clip.top - 1 &&
        part.bottom <= clip.bottom + 1,
      "Clipped target " + JSON.stringify(evidence),
    );
    assert.ok(
      peers.every(
        (peer) =>
          Math.min(peer.right, part.right) - Math.max(peer.left, part.left) <= 1 ||
          Math.min(peer.bottom, part.bottom) - Math.max(peer.top, part.top) <= 1,
      ),
      "Target intersects a neighbor",
    );
  }
  return evidence;
}

async function narrowLarge(card) {
  return card.evaluate(
    (node) =>
      node.getBoundingClientRect().width <= 360 &&
      parseFloat(getComputedStyle(node).fontSize) === 28,
  );
}

module.exports = {
  "water-tiles": {
    async open(page, url, language, dark) {
      return this.select(await openPicker(page, url, language, dark));
    },
    async select(card) {
      await card.locator('ha-tab-group-tab[panel="functional"]').click();
      await card.locator(".matrix .cell:has(.star)").click();
      await card.locator(".summary-description").waitFor();
      return {
        card,
        async check() {
          const matrix = card.locator(".matrix");
          await within(matrix);
          const columns = await matrix.evaluate(
            (node) => getComputedStyle(node).gridTemplateColumns,
          );
          assert.equal(columns.split(" ").length, 4);
          const cell = matrix.locator(".cell:has(.star)");
          return cell.evaluate(
            (node, root) => {
              const star = node.querySelector(".star");
              const icon = node.querySelector("ha-icon");
              const rect = (element) => {
                const { left, top, right, bottom } = element.getBoundingClientRect();
                return { left, top, right, bottom };
              };
              const read = () => ({
                tile: rect(node),
                star: rect(star),
                icon: rect(icon),
                starFont: getComputedStyle(star).fontSize,
                radius: getComputedStyle(node).borderTopLeftRadius,
                paddingStart: parseFloat(getComputedStyle(node).paddingBlockStart),
                paddingEnd: parseFloat(getComputedStyle(node).paddingBlockEnd),
              });
              const token = "--ha-space-1";
              const old = root.getAttribute("style");
              const before = read();
              try {
                root.style.setProperty(token, "7px");
                const after = read();
                const { tile, star: badge, icon: glyph } = after;
                if (
                  badge.left < tile.left ||
                  badge.right > tile.right ||
                  badge.top < tile.top ||
                  badge.bottom > tile.bottom ||
                  badge.bottom > glyph.top ||
                  before.starFont !== after.starFont ||
                  before.radius !== after.radius ||
                  Math.abs(
                    after.paddingStart -
                      before.paddingStart -
                      (after.paddingEnd - before.paddingEnd),
                  ) > 0.02 ||
                  Math.abs(after.paddingStart - parseFloat(after.starFont) - after.paddingEnd) >
                    0.02
                ) {
                  throw new Error(
                    "Star clearance or size changed " + JSON.stringify({ before, after }),
                  );
                }
                return { before, after };
              } finally {
                if (old === null) root.removeAttribute("style");
                else root.setAttribute("style", old);
              }
            },
            await card.elementHandle(),
          );
        },
      };
    },
    behavior: layout,
    targets: {
      screen,
      matrix: target(".matrix", "grid-template-columns", "row-gap", "column-gap"),
      tiles: target(".matrix .tile:first-of-type", "border-radius", "padding-inline-end"),
      picker: target(".picker", "margin-block-start", "margin-block-end"),
    },
  },
  "water-editor": {
    async open(page, url, language, dark) {
      const card = await openPicker(page, url, language, dark);
      await card.locator(".author-preview ha-button").press("Enter");
      await card.locator(".author-preview ha-button").waitFor({ state: "hidden" });
      await card
        .locator(".diagnosis")
        .getByText(language === "ru" ? "В допусках" : "Within tolerance", { exact: true })
        .waitFor();
      return {
        card,
        async check() {
          await within(card.locator(".concentrations"));
          const input = card.locator(".concentrations ha-input input").first();
          assert.equal(await input.inputValue(), "13.987654321098764");
          if (await narrowLarge(card)) {
            const lastDigit = await visibleGeometry(input, { kind: "input" });
            const unit = await visibleGeometry(card.locator(".target-heading > span"), {
              kind: "text",
              neighbors: ".target-heading > strong",
            });
            const actions = [];
            for (const action of await card.locator(".picker > .actions > ha-button").all()) {
              actions.push(await visibleGeometry(action.getByRole("button")));
            }
            return { lastDigit, unit, actions };
          }
        },
      };
    },
    behavior: layout,
    targets: {
      screen,
      grid: target(".concentrations", "grid-template-columns", "row-gap", "column-gap"),
      firstField: target(
        ".concentrations .decimal:first-child .measure",
        "column-gap",
        "padding-inline-start",
      ),
      actions: target(".picker > .actions", "row-gap", "column-gap"),
    },
  },
  "spacing-author-preview": {
    async open(page, url, language, dark) {
      const card = await openPicker(page, url, language, dark);
      await card.locator(".author-preview > ha-button").waitFor();
      await card
        .locator(".diagnosis")
        .getByText(language === "ru" ? "В допусках" : "Within tolerance", { exact: true })
        .waitFor();
      return { card };
    },
    behavior: layout,
    targets: {
      preview: target(".author-preview", "row-gap", "column-gap"),
    },
  },
  "water-history": {
    async open(page, url, language, dark) {
      return this.select(await openPicker(page, url, language, dark));
    },
    async select(card) {
      await card.locator('ha-tab-group-tab[panel="historical"]').click();
      await card.locator(".thumbnail img").scrollIntoViewIfNeeded();
      await card.locator(".thumbnail img").evaluate((image) => image.decode());
      return {
        card,
        async check() {
          await within(card.locator(".cities"));
          return visibleGeometry(card.locator(".thumbnail"), { neighbors: ".city-copy" });
        },
      };
    },
    behavior: layout,
    targets: {
      screen,
      thumbnail: target(".thumbnail", "border-radius", "overflow"),
      neighbor: target(".city-copy", "row-gap"),
    },
    peers: [["thumbnail", "neighbor"]],
  },
  "spacing-catalog": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { batch: "planned" });
      await card.locator(".batches .batch-calendar").waitFor();
      return { card };
    },
    behavior: layout,
    targets: { screen },
  },
  "spacing-batch-overview": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { batch: "planned" });
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-panel-overview .batch-actions").waitFor();
      return { card };
    },
    behavior: layout,
    targets: { screen },
  },
  "spacing-start": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, {
        batch: "planned",
        blockers: "",
        spacingStart: "",
      });
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-tab-technology").click();
      await card
        .getByRole("button", {
          name: language === "ru" ? "Начать варку" : "Start brew",
          exact: true,
        })
        .click();
      await card.locator("fieldset.instruments > ha-expansion-panel").first().waitFor();
      return { card };
    },
    behavior: layout,
    targets: { screen },
  },
  "import-selected": {
    async open(page, url, language, dark) {
      const { card } = await module.exports["import-frame"].open(page, url, language, dark);
      await card.locator("input[type=file]").setInputFiles({
        name: "brew.json",
        mimeType: "application/json",
        buffer: Buffer.from("{}"),
      });
      await card.locator("ha-radio-group").waitFor();
      return { card };
    },
    behavior: layout,
    targets: {
      selected: target(".selected-file", "column-gap"),
      recipes: target("ha-radio-group", "margin-block-start", "margin-block-end"),
    },
  },
  "spacing-shopping": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { numericEditors: "", batch: "planned" });
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-tab-ingredients").click();
      const panel = card.locator("ha-expansion-panel:has(> .row)");
      await panel.getByRole("button").first().click();
      await panel.locator(".row").first().waitFor();
      return { card };
    },
    behavior: layout,
    targets: {
      panel: target("ha-expansion-panel:has(> .row)", "margin-block-start", "margin-block-end"),
    },
  },
  "import-frame": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { spacingImport: "" });
      await card.locator(".catalog-import-action").first().getByRole("button").click();
      await card.locator(".drop-target").waitFor();
      return { card };
    },
    behavior: layout,
    targets: {
      frame: target(".drop-target", "border-radius", "padding", "row-gap", "column-gap"),
    },
  },
  "water-planning": {
    async open(page, url, language, dark) {
      const card = await openWaterPlanning(page, url, language, dark);
      await page.waitForFunction(() => window.waterReplies.length === 1);
      await page.evaluate(() => window.waterReplies[0].resolve("first", 1.2));
      await card
        .locator(".mineralization table")
        .getByText(language === "ru" ? "1,2" : "1.2", { exact: true })
        .waitFor();
      return { card, check: () => within(card.locator(".mineralization")) };
    },
    behavior: layout,
    targets: {
      editor: target(".mineralization", "row-gap", "column-gap"),
      actions: target(
        "#batch-panel-technology form > .actions",
        "row-gap",
        "column-gap",
        "margin-block-start",
        "padding-block-start",
      ),
    },
  },
  "non-grain-water": {
    async open(page, url, language, dark) {
      const card = await openWaterPlanning(page, url, language, dark, { waterPlanning: "mead" });
      const field = (name) => card.locator(`[data-form-field="${name}"] input`);
      const main = field("mash_water_volume");
      const dilution = field("sparge_water_volume");
      const reserve = field("sparge_water_reserve_volume");
      await main.fill("16");
      await dilution.fill("4");
      await page.waitForFunction(() =>
        window.calls.some(
          ({ type, mash, sparge, reserve }) =>
            type === "brewery/batches/preview_scaling" &&
            mash === 16 &&
            sparge === 4 &&
            reserve === 2,
        ),
      );
      const form = card.locator("#batch-panel-technology form");
      return {
        card,
        async check() {
          await within(form);
          assert.equal(await main.inputValue(), "16");
          assert.equal(await dilution.inputValue(), "4");
          assert.equal(await reserve.inputValue(), "2");
          assert.ok(
            await form
              .locator('[data-form-field="mash_water_volume"] span[slot="start"]')
              .filter({ hasText: language === "ru" ? "Основная вода" : "Main water" })
              .isVisible(),
          );
          assert.equal(
            await page.evaluate(
              () =>
                window.calls.filter(({ type }) => type === "brewery/batches/set_water_volumes")
                  .length,
            ),
            0,
          );
        },
      };
    },
    behavior: layout,
    targets: { form: target("#batch-panel-technology form", "width") },
  },
  "kettle-residual": {
    async open(page, url, language, dark, stale = false) {
      const card = await openWaterPlanning(page, url, language, dark, {
        waterPlanning: "legacy",
        kettleResidual: "",
        ...(stale && { kettleScaleOutdated: "" }),
      });
      const isRu = language === "ru";
      const field = card.getByRole("textbox", {
        name: isRu ? "Ожидаемый остаток в котле" : "Expected kettle residue",
      });
      const save = card.getByText(isRu ? "Сохранить водоподготовку" : "Save water preparation", {
        exact: true,
      });
      return {
        card,
        async check() {
          await within(card.locator("#batch-panel-technology form"));
          const edit = card.getByRole("button", {
            name: isRu ? "Изменить водоподготовку" : "Edit water preparation",
            exact: true,
          });
          if (stale) {
            assert.equal(await field.inputValue(), "3");
            assert.equal(
              await card.getByText(isRu ? "Недоступно" : "Unavailable", { exact: true }).count(),
              2,
            );
            await field.fill("1");
            await save.click();
            await edit.waitFor();
            await card.getByText(isRu ? "1 л" : "1 L", { exact: true }).waitFor();
            await edit.click();
            assert.equal(await field.inputValue(), "1");
            const staleWrites = await page.evaluate(() =>
              calls.filter(({ type }) => type === "brewery/batches/set_water_volumes"),
            );
            assert.equal(staleWrites.length, 1);
            assert.equal(staleWrites[0].recipe_scale, 0.5);
            assert.equal(staleWrites[0].expected_kettle_residual_volume, 1);
            return;
          }
          assert.equal(await field.inputValue(), "");
          await field.fill("3");
          assert.equal(await field.evaluate((input) => input.matches(":focus")), true);
          await save.click();
          await edit.waitFor();
          await card.getByText(isRu ? "28 л" : "28 L", { exact: true }).waitFor();
          await edit.click();
          assert.equal(await field.inputValue(), "3");
          await field.fill("1");
          await card
            .getByText(isRu ? "Отменить изменения" : "Discard changes", { exact: true })
            .click();
          await edit.waitFor();
          await edit.click();
          assert.equal(await field.inputValue(), "3");
          const writes = await page.evaluate(() =>
            calls.filter(({ type }) => type === "brewery/batches/set_water_volumes"),
          );
          assert.equal(writes.length, 1);
          assert.equal(writes[0].expected_kettle_residual_volume, 3);
        },
      };
    },
    behavior: layout,
    targets: {},
  },
  "kettle-volumes": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { brew: "" });
      await card.locator(".batches ha-list-item-button").click();
      const openAction = card.getByText(language === "ru" ? "Открыть варку" : "Open brew", {
        exact: true,
      });
      await openAction.waitFor({ state: "attached" });
      if (!(await openAction.isVisible())) await card.locator("#batch-tab-technology").click();
      await openAction.click();
      await card.locator(".brew-controls").waitFor();
      await page.evaluate(() => window.fixture.setActionDetails("boil"));
      const kettle = card.locator(".kettle");
      await kettle.waitFor();
      return {
        card,
        async check() {
          await within(kettle);
          const volume = await kettle.locator("dd").nth(2).textContent();
          assert.match(volume, /25/);
          assert.equal(await kettle.evaluate((node) => getComputedStyle(node).rowGap), "6px");
        },
      };
    },
    behavior: layout,
    targets: {
      kettle: target(".kettle", "grid-template-columns", "row-gap", "column-gap"),
    },
  },
  "spacing-creation": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { spacingCreation: "" });
      await card.locator(".recipes .recipe-row").click();
      await card
        .getByRole("button", {
          name: language === "ru" ? "Запланировать партию" : "Plan a batch",
          exact: true,
        })
        .click();
      await card.locator(".creation-heading").waitFor();
      const confirm = card.locator("form .confirm").getByRole("button");
      const field = card.locator('[data-form-field="mash_water_volume"]');
      const input = field.locator("input");
      await input.fill("20");
      await page.waitForFunction(
        () =>
          document.querySelector("brewery-card").shadowRoot.querySelector("form .confirm")
            .disabled === false,
      );
      await input.fill("");
      // BASE can submit the empty field. HEAD blocks it immediately and reports on blur.
      if (await confirm.isEnabled()) {
        await confirm.click();
      } else {
        assert.ok(await input.evaluate((element) => element.matches(":focus")));
        assert.ok(await field.locator(".helper").isHidden());
        await input.blur();
      }
      await field.locator(".helper").waitFor();
      return { card, check: async () => assert.ok(await confirm.isDisabled()) };
    },
    behavior: layout,
    targets: { screen },
  },
  "spacing-no-scale": {
    async open(page, url, language, dark) {
      const card = await openWaterPlanning(page, url, language, dark, { spacingNoScale: "" });
      await card.locator(".scale-unavailable").waitFor();
      await page.waitForFunction(() => window.waterReplies.length === 1);
      await page.evaluate(() => window.waterReplies[0].resolve("first", 1.2));
      await card.locator(".mineralization .water-warning").waitFor();
      return { card };
    },
    behavior: layout,
    targets: { scale: target(".scale-unavailable", "gap") },
  },
  "batch-overview-menu": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, {
        batch: "planned",
        waterPlanning: "target",
      });
      await card.locator(".batches ha-list-item-button").click();
      const overview = card.locator("#batch-panel-overview");
      const menu = overview.locator(".batch-actions ha-dropdown");
      const callCount = await page.evaluate(() => window.calls.length);
      await menu.locator('ha-icon-button[slot="trigger"]').getByRole("button").press("Enter");
      const exportItem = menu.getByText(
        language === "ru" ? "Экспорт плана партии в BeerJSON" : "Export batch plan as BeerJSON",
        { exact: true },
      );
      await exportItem.waitFor();
      return {
        card,
        async check() {
          await within(overview);
          assert.equal(await overview.getAttribute("aria-labelledby"), "batch-tab-overview");
          assert.ok(await exportItem.isVisible());
          assert.deepEqual(await page.evaluate((from) => window.calls.slice(from), callCount), []);
          assert.ok(await card.locator("#batch-panel-technology").isHidden());
        },
      };
    },
    behavior: layout,
    targets: {
      actions: target("#batch-panel-overview .batch-actions", "gap", "grid-template-columns"),
    },
  },
  "technology-inline": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, {
        batch: "planned",
        waterPlanning: "target",
        technologyInline: "",
      });
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-tab-technology").click();
      const panel = card.locator("#batch-panel-technology");
      const lower = panel.locator('[data-form-field="mash_ph_lower"] input');
      const upper = panel.locator('[data-form-field="mash_ph_upper"] input');
      await lower.waitFor();
      const prechiller = panel.locator('[data-form-field="use_prechiller"] ha-switch');
      await prechiller.waitFor();
      await panel.locator("fieldset ha-checkbox").last().waitFor();
      return {
        card,
        async check() {
          await within(panel);
          assert.equal(await panel.locator("fieldset ha-checkbox").count(), 2);
          assert.equal(await panel.locator(".water-proportions > span").count(), 3);
          assert.equal(await prechiller.evaluate((element) => element.checked), true);
          const track = prechiller.locator(".switch");
          assert.notEqual(
            await track.evaluate((element) => getComputedStyle(element).backgroundColor),
            "rgba(0, 0, 0, 0)",
          );
          assert.ok(Math.abs(Number((await lower.inputValue()).replace(",", ".")) - 5.25) < 0.0001);
          await lower.focus();
          await lower.press("Tab");
          assert.ok(await upper.evaluate((input) => input.matches(":focus")));
          await upper.press("Shift+Tab");
          assert.ok(await lower.evaluate((input) => input.matches(":focus")));
          await lower.blur();
          assert.equal(
            await page.evaluate(
              () =>
                window.calls.filter((call) =>
                  /patch_(grain|cooling)|set_mash_ph_target/.test(call.type),
                ).length,
            ),
            0,
          );
        },
      };
    },
    behavior: layout,
    targets: { technology: target("#batch-panel-technology", "width", "font-size") },
  },
  "spacing-mash-ph": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, {
        batch: "planned",
        waterPlanning: "target",
        spacingPh: "",
      });
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-tab-technology").click();
      const edit = card.getByText(
        language === "ru" ? "Изменить целевой pH" : "Edit mash pH target",
        {
          exact: true,
        },
      );
      const row = card.locator('[data-form-row="mash_ph_lower"]');
      await row.or(edit).waitFor();
      if (await edit.isVisible()) await edit.click();
      await card.locator('[data-form-row="mash_ph_lower"] .row-help').waitFor();
      return { card };
    },
    behavior: layout,
    targets: {
      row: target('[data-form-row="mash_ph_lower"]', "column-gap"),
      field: target('[data-form-field="mash_ph_lower"]', "margin-bottom"),
      neighbor: target('[data-form-field="mash_ph_upper"]', "margin-bottom"),
    },
    peers: [["field", "neighbor"]],
  },
  cooling: {
    async open(page, url, language, dark) {
      const card = await openBrew(page, url, language, dark);
      await page.evaluate(() => window.fixture.setCooling());
      await card.locator(".report-chart .apexcharts-line").first().waitFor();
      return {
        card,
        async check(card) {
          const color = dark ? "rgba(113, 134, 222, 0.85)" : "rgba(59, 81, 169, 0.85)";
          const plot = card.locator(".report-chart");
          assert.equal(
            await plot
              .locator(".apexcharts-line")
              .first()
              .evaluate((node) => getComputedStyle(node).stroke),
            color,
          );
          await within(plot);
          const copy = await page.evaluate(() => fixture.message("brew.hop_refinement.cooling"));
          const advice = card.getByText(copy, { exact: true });
          assert.equal(await advice.count(), 0, "Cooling outside the kettle");
          await page.evaluate(() => fixture.setCooling({ kettle: true, readings: false }));
          await advice.waitFor();
          await card.locator(".report-chart .apexcharts-line").first().waitFor({ state: "hidden" });
          const bounds = await advice.evaluate((node) => {
            const { left, right, height } = node.getBoundingClientRect();
            return { left, right, height, viewport: window.innerWidth };
          });
          assert.ok(bounds.left >= 0 && bounds.right <= bounds.viewport && bounds.height > 0);
          const transition = card.locator(".transition").getByRole("button");
          assert.equal(await transition.count(), 1);
          assert.equal(await transition.isEnabled(), true, "Transfer without cooling readings");
        },
      };
    },
    behavior: layout,
    targets: {
      plot: target(".report-chart", "width", "height"),
      line: target(".report-chart .apexcharts-line", "stroke"),
    },
  },
  "spacing-preparation": {
    async open(page, url, language, dark) {
      const card = await openBrew(page, url, language, dark, { operationRows: "" });
      const revision = await page.evaluate(() => window.fixture.setStage("preparation"));
      await card.locator(".operation:not(.compact)").first().waitFor();
      return {
        card,
        check: () =>
          require("./operation-scenarios.cjs")(
            page,
            card.locator(".operations .operation:not(.compact)"),
            false,
            revision,
          ),
      };
    },
    behavior: layout,
    targets: {
      operation: target(".operations > .operation:first-child", "row-gap", "column-gap", "padding"),
    },
  },
  "spacing-additions": {
    async open(page, url, language, dark) {
      const card = await openBrew(page, url, language, dark, { operationRows: "" });
      const revision = await page.evaluate(() => window.fixture.setAdditions("boil"));
      await card.locator(".additions .operation.compact").first().waitFor();
      return {
        card,
        check: () =>
          require("./operation-scenarios.cjs")(
            page,
            card.locator(".additions .operation.compact"),
            true,
            revision,
          ),
      };
    },
    behavior: layout,
    targets: {
      operation: target(".additions > .operation.compact:first-child", "padding", "gap"),
      next: target(".additions > .operation.compact:nth-of-type(2)", "padding"),
    },
    peers: [["operation", "next"]],
  },
  "spacing-current-measurements": {
    async open(page, url, language, dark) {
      const card = await openBrew(page, url, language, dark, { spacingJournal: "" });
      await card.locator(".measurements > li:first-child").waitFor();
      return {
        card,
        async check() {
          const detail = card.locator(".measurements > li:first-child .measurement-detail");
          return detail.evaluate(
            (node, root) => {
              const readings = node.querySelector(".readings");
              const property = "--ha-space-3";
              const old = root.getAttribute("style");
              const read = () => {
                const css = getComputedStyle(readings);
                return { columns: css.gridTemplateColumns, gap: css.columnGap };
              };
              const before = read();
              const style = getComputedStyle(node);
              const applicable = parseFloat(style.width) >= 34 * parseFloat(style.fontSize);
              try {
                root.style.setProperty(property, "15px");
                const after = read();
                if (
                  before.gap !== (applicable ? "12px" : "normal") ||
                  after.gap !== (applicable ? "15px" : "normal")
                ) {
                  throw new Error(JSON.stringify({ applicable, before, after }));
                }
                return { applicable, before, after };
              } finally {
                if (old === null) root.removeAttribute("style");
                else root.setAttribute("style", old);
              }
            },
            await card.elementHandle(),
          );
        },
      };
    },
    behavior: layout,
    targets: {
      first: target(".measurements > li:first-child", "padding-block-start"),
      second: target(".measurements > li:nth-child(2)", "padding-block-start"),
      header: target(".measurements > li:first-child header", "row-gap", "column-gap"),
      readings: target(".measurements > li:first-child .readings", "column-gap"),
    },
    peers: [["first", "second"]],
  },
  "stale-hop-start": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, {
        batch: "planned",
        staleHopStart: "",
        nativeControlFont: "",
      });
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-tab-technology").click();
      const ru = language === "ru";
      const label = ru ? "Начать варку" : "Start brew";
      const openStart = () => card.getByRole("button", { name: label, exact: true }).click();
      await openStart();
      const checkbox = card.locator("ha-checkbox.use-recipe-hops");
      const checkName = ru
        ? "План охмеления устарел. Начать с внесениями хмеля по рецепту."
        : "The hop plan is out of date. Start with the recipe hop additions.";
      const control = checkbox.getByRole("checkbox", { name: checkName, exact: true });
      const confirm = card.locator("form").getByRole("button", { name: label, exact: true });
      const requests = () =>
        page.evaluate(() => window.calls.filter(({ type }) => type === "brewery/batches/start"));
      const checked = () => checkbox.evaluate((node) => node.checked);
      const disabled = () => confirm.evaluate((node) => node.disabled);
      assert.equal(await checked(), false);
      assert.equal(await disabled(), true);
      await control.press("Space");
      assert.equal(await checked(), true);
      assert.equal(await disabled(), false);
      await control.press("Space");
      assert.equal(await disabled(), true);
      await control.press("Space");
      await card
        .locator("form")
        .getByRole("button", { name: ru ? "Отмена" : "Cancel", exact: true })
        .press("Enter");
      await checkbox.waitFor({ state: "detached" });
      await openStart();
      assert.equal(await checked(), false);
      assert.equal(await disabled(), true);
      assert.deepEqual(await requests(), []);
      await within(checkbox);
      assert.ok(
        await checkbox.evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 20),
      );
      await control.press("Space");
      await confirm.press("Enter");
      await page.waitForFunction(() => Boolean(window.fixture.releaseHopStart));
      assert.equal(await checkbox.evaluate((node) => node.disabled), true);
      assert.equal(await disabled(), true);
      await control.press("Space");
      await confirm.press("Enter");
      assert.equal(await checked(), true);
      const command = {
        type: "brewery/batches/start",
        batch_id: "batch-1",
        expected_revision: 5,
        expected_recipe_revision: 1,
        instruments: [],
      };
      assert.deepEqual(await requests(), [{ ...command, use_recipe_hops: true }]);
      async function verifyStarted(screen, source, grams) {
        await screen.locator(".brew-controls").waitFor();
        const addition = screen
          .locator(".brew-controls .additions .addition-name")
          .filter({ hasText: /^1\. Magnum$/ });
        await addition.waitFor();
        const amount = new RegExp(
          `\\b${String(grams).replace(".", "[.,]")}\\s*(?:g|г)(?:\\s|$)`,
          "u",
        );
        assert.match(await screen.locator(".brew-controls .additions").innerText(), amount);
        const { batch, state } = await screen.evaluate(async () => {
          const batch_id = "batch-1";
          const batch = await window.fixture.request({ type: "brewery/batches/get", batch_id });
          const state = await window.fixture.request({ type: "brewery/brews/get", batch_id });
          return { batch, state };
        });
        assert.deepEqual(
          [batch.batch.id, batch.revision, batch.batch.hop_plan_at_start],
          ["batch-1", 6, source],
        );
        assert.deepEqual(batch.batch.brew.recipe.beerjson.ingredients.hop_additions[0].amount, {
          value: 24,
          unit: "g",
        });
        assert.deepEqual(batch.batch.hop_plan.additions, [
          { recipe_addition_index: 0, variety: "Magnum", grams: 31.5 },
        ]);
        assert.deepEqual([state.batch_id, state.revision], ["batch-1", 6]);
        assert.deepEqual(
          state.additions.map(({ kind, index, name, amount }) => ({ kind, index, name, amount })),
          [{ kind: "hop", index: 0, name: "Magnum", amount: { value: grams, unit: "g" } }],
        );
      }
      await page.evaluate(() => window.fixture.releaseHopStart());
      await verifyStarted(card, "recipe", 24);
      assert.deepEqual(await requests(), [{ ...command, use_recipe_hops: true }]);

      const current = await page.context().browser().newPage({ viewport: page.viewportSize() });
      try {
        const currentCard = await open(current, url, language, dark, {
          batch: "planned",
          staleHopStart: "current",
          nativeControlFont: "",
        });
        await currentCard.locator(".batches ha-list-item-button").click();
        await currentCard.getByRole("button", { name: label, exact: true }).click();
        const currentConfirm = currentCard
          .locator("form")
          .getByRole("button", { name: label, exact: true });
        assert.equal(await currentCard.locator("ha-checkbox.use-recipe-hops").count(), 0);
        await currentConfirm.press("Enter");
        await current.waitForFunction(() => Boolean(window.fixture.releaseHopStart));
        await current.evaluate(() => window.fixture.releaseHopStart());
        await verifyStarted(currentCard, "plan", 31.5);
        assert.deepEqual(
          await current.evaluate(() =>
            window.calls.filter(({ type }) => type === "brewery/batches/start"),
          ),
          [command],
        );
      } finally {
        await current.close();
      }
      return { card, check: () => within(card) };
    },
  },
  "gravity-portion-preview": {
    async open(page, url, language, dark) {
      const card = await openBrew(page, url, language, dark, {
        gravityPortions: "",
        nativeControlFont: "",
      });
      await page.evaluate(() => window.fixture.setActionDetails("boil", "belowTarget"));
      const editor = card.locator(".gravity-raise");
      const ru = language === "ru";
      await editor
        .getByRole("button", { name: ru ? "Повысить плотность" : "Raise gravity" })
        .click();
      const option = (index) => editor.locator("ha-radio-option").nth(index);
      const portion = (value) => option(["a", "b", "c"].indexOf(value)).click();
      const extract = editor.locator("form input");
      const preview = editor.locator("form > ha-button");
      await extract.waitFor();
      assert.ok(
        await extract.evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 20),
      );
      assert.equal(await extract.isDisabled(), true);
      const longOption = option(1);
      const label = longOption.locator('[part~="label"]');
      await label.waitFor();
      await editor.locator(".expandable-section.moving").waitFor({ state: "detached" });
      const { box } = await visibleGeometry(label);
      const { painted } = await visibleGeometry(longOption, { kind: "text" });
      for (const { left, right, top, bottom } of painted)
        assert.ok(
          left >= box.left - 1 &&
            right <= box.right + 1 &&
            top >= box.top - 1 &&
            bottom <= box.bottom + 1,
        );
      assert.equal(await label.evaluate((node) => parseFloat(getComputedStyle(node).fontSize)), 20);
      await portion("c");
      assert.equal(await extract.isDisabled(), true);
      assert.equal(await preview.evaluate((button) => button.disabled), true);
      await portion("a");
      await extract.fill("0");
      await preview.press("Enter");
      const status = editor.locator("form [role=status]");
      const unreachable = await page.evaluate(() =>
        window.fixture.message("brew.gravity_raise.unreachable"),
      );
      await status.getByText(unreachable, { exact: true }).waitFor();
      await extract.fill("");
      assert.equal(await preview.evaluate((button) => button.disabled), true);
      async function holdPreview() {
        await portion("b");
        await extract.fill(ru ? "82,5" : "82.5");
        assert.deepEqual(
          await preview.evaluate(async (button) => {
            button.click();
            await Promise.resolve();
            return [button.disabled, Boolean(button.querySelector("ha-spinner"))];
          }),
          [true, false],
        );
        await preview.locator("ha-spinner").waitFor();
        await page.waitForFunction(() => Boolean(window.fixture.releaseGravity));
      }
      async function releaseObsoletePreview() {
        await page.evaluate(async () => {
          window.fixture.releaseGravity();
          await new Promise(requestAnimationFrame);
        });
        assert.equal(await extract.inputValue(), "");
        assert.equal(await status.locator("p").count(), 0);
      }

      await holdPreview();
      await portion("a");
      await releaseObsoletePreview();

      await holdPreview();
      await page.evaluate(() => window.fixture.updateGravityReading());
      await page.waitForFunction(() => {
        const input = document
          .querySelector("brewery-card")
          .shadowRoot.querySelector(".gravity-raise form :is(ha-input, input)");
        return input?.value === "";
      });
      await releaseObsoletePreview();
      await portion("a");
      await extract.fill("75");
      await preview.click();
      await status.getByText(/1[\s,]?700/).waitFor();
      const previews = await page.evaluate(() =>
        window.calls.filter((call) => call.type === "brewery/brews/preview_gravity_raise"),
      );
      const request = (portion_id, expected_revision, extract_percent) => ({
        type: "brewery/brews/preview_gravity_raise",
        batch_id: "batch-1",
        expected_revision,
        portion_id,
        extract_percent,
      });
      assert.deepEqual(previews, [
        request("a", 6, 0),
        request("b", 6, 82.5),
        request("b", 6, 82.5),
        request("a", 7, 75),
      ]);
      assert.equal(
        await page.evaluate(() =>
          window.calls.some(({ type }) => type === "brewery/brews/execute"),
        ),
        false,
      );
      return {
        card,
        check: async () => {
          assert.ok(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
        },
      };
    },
  },
  "cold-measurement-destination": {
    async open(page, url, language, dark) {
      // The fixture delays the real HA editor modules for this query.
      const card = await openBrew(page, url, language, dark, {
        coldDestination: "",
        nativeControlFont: "",
      });
      await page.evaluate(() => window.fixture.setActionDetails("boil"));
      assert.equal(await page.evaluate(() => Boolean(customElements.get("ha-radio-group"))), false);
      const measure = card.getByRole("button", {
        name: language === "ru" ? "Измерить сусло" : "Measure wort",
        exact: true,
      });
      const calls = () => page.evaluate(() => window.calls.map(({ type }) => type));
      const before = await calls();
      await measure.click();
      const native = card.locator("select.measurement-destination");
      const alternative = await native.locator("option").nth(1).getAttribute("value");
      assert.ok(alternative);
      await native.selectOption(alternative);
      await native.focus();
      const picker = await native.elementHandle();
      await page.evaluate(async () => {
        window.registerMeasurementControls();
        await Promise.all(
          ["ha-radio-group", "ha-radio-option"].map((tag) => customElements.whenDefined(tag)),
        );
        await new Promise(requestAnimationFrame);
      });
      assert.deepEqual(
        await picker.evaluate((node) => [
          node.isConnected,
          node.getRootNode().activeElement === node,
          node.value,
        ]),
        [true, true, alternative],
      );
      await card
        .locator("form")
        .getByRole("button", {
          name: language === "ru" ? "Отмена" : "Cancel",
          exact: true,
        })
        .press("Enter");
      await native.waitFor({ state: "detached" });
      await measure.click();
      const radio = card.locator("ha-radio-group.measurement-destination");
      await radio.locator(`ha-radio-option[value="${alternative}"]`).click();
      assert.equal(await radio.evaluate((node) => node.value), alternative);
      assert.deepEqual(await calls(), before);
      return { card, check: () => within(radio) };
    },
  },
  "spacing-measurement-form": {
    async open(page, url, language, dark) {
      const card = await openBrew(page, url, language, dark);
      await page.evaluate(() => window.fixture.setActionDetails("boil"));
      const button = card.getByRole("button", {
        name: language === "ru" ? "Измерить сусло" : "Measure wort",
        exact: true,
      });
      await button.waitFor();
      await page.waitForFunction(
        () => customElements.get("ha-radio-group") && customElements.get("ha-radio-option"),
      );
      await button.click();
      await card.locator("ha-radio-group.measurement-destination").waitFor();
      return { card };
    },
    behavior: layout,
    targets: { destinations: target(".measurement-destination", "gap") },
  },
  "spacing-program": {
    async open(page, url, language, dark) {
      const card = await openBrew(page, url, language, dark);
      await page.evaluate(() => window.fixture.setActionDetails("mashing", "spacingProgram"));
      await card.locator(".brew-controls > h4").waitFor();
      return { card };
    },
    behavior: layout,
    targets: {
      program: target(".brew-controls > dl", "row-gap", "column-gap"),
      rests: target(".brew-controls > table", "width"),
    },
    peers: [["program", "rests"]],
  },
  "spacing-recipe-error": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark);
      await card.locator(".recipes .recipe-row").click();
      await card.locator(".planning-actions").waitFor();
      await page.evaluate(() => window.fixture.refuseRecipeRefresh());
      await card.locator("ha-card.card > .status[role=alert]").waitFor();
      return { card };
    },
    behavior: layout,
    targets: { alert: target("ha-card.card > .status[role=alert]", "margin-block-start") },
  },
  "spacing-profile-invalid": {
    async open(page, url, language, dark) {
      const card = await openPicker(page, url, language, dark);
      await card.locator(".concentrations ha-input input").first().fill("invalid");
      await card.locator('ha-tab-group-tab[panel="functional"]').click();
      await card.locator(".save-reason").waitFor();
      return { card, check: () => within(card.locator(".save-reason")) };
    },
    behavior: layout,
    targets: {
      reason: target(".save-reason", "row-gap", "column-gap"),
      actions: target(".picker > .actions", "row-gap", "column-gap"),
    },
  },
  "measurement-journal": {
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { brew: "", spacingJournal: "" });
      await card.locator(".batches ha-list-item-button").click();
      const openAction = card.getByText(language === "ru" ? "Открыть варку" : "Open brew", {
        exact: true,
      });
      await openAction.waitFor({ state: "attached" });
      if (!(await openAction.isVisible())) await card.locator("#batch-tab-technology").click();
      await openAction.click();
      const menu = card.locator(".brew-controls ha-dropdown");
      await menu.locator('ha-icon-button[slot="trigger"]').getByRole("button").press("Enter");
      await menu
        .getByText(language === "ru" ? "Открыть журнал" : "Open log", { exact: true })
        .click();
      await card.locator(".entry .reading-amount").first().waitFor();
      return {
        card,
        async check() {
          const row = card.locator(density);
          const amount = row.locator(".reading-amount");
          const expected = language === "ru" ? "13,987654321098764 °Bx" : "13.987654321098764 °Bx";
          assert.equal((await amount.textContent()).replaceAll("\u00a0", " "), expected);
          assert.equal(
            (await amount.locator("span:last-child").textContent()).replaceAll("\u00a0", " "),
            "4 °Bx",
          );
          await within(row);
          await within(
            card.locator(acidity).filter({ hasText: language === "ru" ? "5,43" : "5.43" }),
          );
          await within(
            card.locator(volume).filter({ hasText: language === "ru" ? "29,5" : "29.5" }),
          );
          const suffix = await amount.locator("span:last-child").boundingBox();
          const edit = await row.locator("ha-icon-button").boundingBox();
          assert.ok(suffix.y >= edit.y + edit.height - 1, "The reading overlaps editing");
          if (await narrowLarge(card)) {
            return {
              suffix: await visibleGeometry(amount.locator("span:last-child"), {
                kind: "text",
                neighbors: ".entry-content ha-icon-button, " + acidity + ", " + volume,
              }),
              edit: await visibleGeometry(row.locator("ha-icon-button").getByRole("button"), {
                neighbors: ".entry .reading-amount",
              }),
            };
          }
        },
      };
    },
    behavior: layout,
    targets: {
      density: target(density, "row-gap", "column-gap"),
      amount: target(density + " .reading-amount", "white-space", "overflow-wrap"),
      acidity: target(acidity + " .results", "row-gap", "column-gap"),
      volume: target(volume + " .results", "row-gap", "column-gap"),
      sample: target(".sample-results", "row-gap", "column-gap"),
    },
  },
};
Object.assign(module.exports, require("./operation-scenarios.cjs").snapshots(module.exports));
