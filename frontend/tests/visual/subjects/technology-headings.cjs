const assert = require("node:assert/strict");

const headings = [
  ["Водоподготовка", "Water preparation", "mdi:water", "rgb(115, 197, 238)", "rgb(23, 111, 155)"],
  [
    "Подготовка засыпи",
    "Grain preparation",
    "mdi:barley",
    "rgb(227, 181, 80)",
    "rgb(145, 103, 18)",
  ],
  ["Целевой pH", "Target pH", "mdi:flask-outline", "rgb(172, 181, 191)", "rgb(98, 105, 112)"],
  ["Охлаждение", "Cooling", "mdi:snowflake", "rgb(113, 134, 222)", "rgb(59, 81, 169)"],
  ["Охмеление", "Hopping", "mdi:hops", "rgb(142, 198, 120)", "rgb(57, 115, 50)"],
];

async function measureHeading(page, label, icon) {
  const snapshot = await page.waitForFunction(
    ({ label, icon }) => {
      if (!icon.shadowRoot?.querySelector("ha-svg-icon")?.path) return false;

      const text = [...label.childNodes].find(
        (child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim(),
      );
      const range = document.createRange();
      range.setStart(text, text.textContent.search(/\S/));
      range.setEnd(text, text.textContent.trimEnd().length);

      const { left, right } = range.getBoundingClientRect();
      const bounds = icon.getBoundingClientRect();
      return {
        label: { left, right },
        icon: {
          name: icon.icon,
          hidden: icon.getAttribute("aria-hidden"),
          tabIndex: icon.tabIndex,
          width: bounds.width,
          height: bounds.height,
          right: bounds.right,
          color: getComputedStyle(icon).color,
          token: icon.style.getPropertyValue("--technology-icon-color"),
        },
      };
    },
    { label: await label.elementHandle(), icon: await icon.elementHandle() },
  );
  return snapshot.jsonValue();
}

function checkIcon(actual, name, color) {
  assert.equal(actual.name, name);
  assert.equal(actual.hidden, "true");
  assert.equal(actual.tabIndex, -1);
  assert.equal(actual.width, 24);
  assert.equal(actual.height, 24);
  if (color) assert.equal(actual.color, color);
  else assert.equal(actual.token, "var(--secondary-text-color)");
}

module.exports = async function technologyHeadings(page, url, { width, language, size, extract }) {
  const ru = language === "ru";
  const params = new URLSearchParams({
    batch: "planned",
    lang: language,
    size: String(size),
    standaloneTheme: "",
  });
  if (ru) params.set("dark", "");
  if (extract) params.set("extractPlanning", "");
  else
    for (const key of ["batchShopping", "numericEditors", "hopRange", "assignedHopRange"])
      params.set(key, "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").first().click();
  if (!extract) {
    await page.waitForFunction(() => typeof fixture.releasePreparationRead === "function");
    await page.evaluate(() => fixture.releasePreparationRead());
  }
  const tab = card.locator("#batch-tab-technology");
  await tab.click();
  const panel = card.locator("#batch-panel-technology");
  assert.equal(await card.evaluate((node) => node.getBoundingClientRect().width), width);
  const checkHeading = async ([russian, english, mdi, dark, light]) => {
    const title = panel.getByRole("heading", { name: ru ? russian : english, exact: true });
    const { icon, label } = await measureHeading(page, title, title.locator("ha-icon"));
    checkIcon(icon, mdi, ru ? dark : light);
    assert.ok(Math.abs(label.left - icon.right - 8) <= 1, english);
    const action = title.locator("xpath=..").locator("> ha-icon-button:visible").first();
    if (await action.count()) assert.ok(label.right <= (await action.boundingBox()).x, english);
  };
  if (extract) {
    await checkHeading(["Приготовление сусла", "Wort preparation", "mdi:beaker-outline"]);
    // The existing extract fixture starts in mix mode, which excludes pH and cooling.
    for (const name of ["Target pH", "Cooling"]) {
      assert.equal(await panel.getByRole("heading", { name, exact: true }).count(), 0, name);
    }
    return;
  }
  for (const heading of headings) await checkHeading(heading);

  const tasks = panel.locator("ha-expansion-panel:has(> ul.tasks)");
  const summary = tasks.getByRole("button", {
    name: ru ? "Задачи подготовки" : "Preparation tasks",
    exact: true,
  });
  const icon = tasks.locator('ha-icon[slot="leading-icon"]');
  const measured = await measureHeading(page, summary.locator(".header"), icon);
  checkIcon(measured.icon, "mdi:clipboard-list-outline");
  const { label } = measured;
  assert.ok(Math.abs(label.left - measured.icon.right - 8) <= 1);
  assert.ok(label.right <= (await summary.locator(".summary-icon").boundingBox()).x);
  const expanded = (value) =>
    page.waitForFunction(({ node, value }) => node.getAttribute("aria-expanded") === value, {
      node: summaryNode,
      value,
    });
  const summaryNode = await summary.elementHandle();
  await expanded("false");
  await icon.click();
  await expanded("true");
  const task = tasks.getByRole("checkbox");
  await task.waitFor();
  await task.press("Space");
  assert.equal(await task.getAttribute("aria-checked"), "false");
  await summary.press("Space");
  await expanded("false");
  await summary.press("Enter");
  await expanded("true");
  assert.equal(await task.getAttribute("aria-checked"), "false");
  await summary.press("Enter");
  await expanded("false");

  const edit = panel.getByRole("button", {
    name: ru ? "Изменить план охмеления" : "Edit hop plan",
  });
  await edit.press("Enter");
  const hopHeading = panel.getByRole("heading", {
    name: ru ? "Охмеление" : "Hopping",
    exact: true,
  });
  await page.waitForFunction((node) => node.matches(":focus"), await hopHeading.elementHandle());
  await panel.getByRole("button", { name: ru ? "Отмена" : "Cancel", exact: true }).click();
  await page.waitForFunction((node) => node.matches(":focus"), await edit.elementHandle());
  assert.equal(await panel.evaluate((node) => node.scrollWidth - node.clientWidth), 0);
};
