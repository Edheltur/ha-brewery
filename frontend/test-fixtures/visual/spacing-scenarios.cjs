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
  const panel = card.locator("ha-expansion-panel").first();
  await panel.getByRole("button").first().click();
  await card.locator(".concentrations").waitFor();
  await panel.evaluate(async (element) => {
    const animations = [...element.shadowRoot.querySelectorAll("*")].flatMap((node) =>
      node.getAnimations(),
    );
    await Promise.allSettled(animations.map((animation) => animation.finished));
  });
  return card;
}

async function layout(page, { card, check }) {
  await check?.(card);
  return {};
}

const target = (selector, ...properties) => ({ selector, properties });
const screen = target("ha-card.card", "padding");
const density = '.entry:has([data-code="ui.density.temperature_outside_correction"])';

async function within(element) {
  assert.ok(
    await element.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    "Unexpected horizontal overflow",
  );
}

module.exports = {
  "water-tiles": {
    useHaTokens: true,
    async open(page, url, language, dark) {
      const card = await openPicker(page, url, language, dark);
      await card.locator('ha-tab-group-tab[panel="functional"]').click();
      await card.locator(".matrix").waitFor();
      return {
        card,
        async check() {
          const matrix = card.locator(".matrix");
          await within(matrix);
          const columns = await matrix.evaluate(
            (node) => getComputedStyle(node).gridTemplateColumns,
          );
          assert.equal(columns.split(" ").length, 4);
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
    useHaTokens: true,
    async open(page, url, language, dark) {
      const card = await openPicker(page, url, language, dark);
      await card.locator(".author-preview ha-button").press("Enter");
      await card.locator(".author-preview ha-button").waitFor({ state: "hidden" });
      return {
        card,
        async check() {
          await within(card.locator(".concentrations"));
          assert.equal(
            await card.locator(".concentrations ha-input input").first().inputValue(),
            "13.987654321098764",
          );
        },
      };
    },
    behavior: layout,
    targets: {
      screen,
      grid: target(".concentrations", "grid-template-columns", "row-gap", "column-gap"),
      firstField: target(".concentrations .decimal:first-child", "--field-gap", "--field-padding"),
      actions: target(".picker > .actions", "row-gap", "column-gap"),
    },
  },
  "water-planning": {
    useHaTokens: true,
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, {
        batch: "planned",
        waterPlanning: "target",
      });
      await card.locator(".batches ha-list-item-button").click();
      await card.locator("#batch-tab-technology").click();
      await card
        .getByText(language === "ru" ? "Изменить водоподготовку" : "Edit water preparation", {
          exact: true,
        })
        .click();
      await page.waitForFunction(() => window.waterReplies.length === 1);
      await page.evaluate(() => window.waterReplies[0].resolve("first", 1.2));
      await card.locator(".mineralization table").waitFor();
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
  "kettle-volumes": {
    useHaTokens: true,
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { brew: "" });
      await card.locator(".batches ha-list-item-button").click();
      await card
        .getByText(language === "ru" ? "Открыть варку" : "Open brew", { exact: true })
        .click();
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
  "measurement-journal": {
    useHaTokens: true,
    async open(page, url, language, dark) {
      const card = await open(page, url, language, dark, { brew: "", spacingJournal: "" });
      await card.locator(".batches ha-list-item-button").click();
      await card
        .getByText(language === "ru" ? "Открыть варку" : "Open brew", { exact: true })
        .click();
      const menu = card.locator(".brew-controls ha-dropdown");
      await menu.locator('ha-icon-button[slot="trigger"]').getByRole("button").click();
      await menu.locator('ha-dropdown-item[value="journal"]').click();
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
          const entries = card.locator(".entry");
          const ph = language === "ru" ? "5,43" : "5.43";
          const volume = language === "ru" ? "29,5" : "29.5";
          await within(entries.filter({ hasText: ph }));
          await within(entries.filter({ hasText: volume }));
          const suffix = await amount.locator("span:last-child").boundingBox();
          const edit = await row.locator("ha-icon-button").boundingBox();
          assert.ok(suffix.y >= edit.y + edit.height - 1, "The reading overlaps editing");
        },
      };
    },
    behavior: layout,
    targets: {
      density: target(density, "row-gap", "column-gap"),
      amount: target(density + " .reading-amount", "white-space", "overflow-wrap"),
      sample: target(".sample-detail .readings", "row-gap", "column-gap"),
    },
  },
};
