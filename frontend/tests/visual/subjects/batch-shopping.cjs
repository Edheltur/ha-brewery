const assert = require("node:assert/strict");

module.exports = async function batchShopping(page, url, width, language) {
  const params = new URLSearchParams({
    batch: "planned",
    batchShopping: "",
    numericEditors: "",
    size: "28",
    lang: language,
  });
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  assert.equal(await card.evaluate((node) => node.getBoundingClientRect().width), width);
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-ingredients").click();
  const panel = card.locator("#batch-panel-ingredients");
  const expansion = panel.locator("ha-expansion-panel:has(> .row)");
  await expansion.getByRole("button").first().click();
  const row = panel.locator(".batch-actions");
  const send = row.locator("> ha-button");
  const trigger = row.locator("ha-icon-button");
  const count = await panel.locator("ha-checkbox").count();
  assert.ok(count > 1);
  // Send all but one so the primary and menu share the constrained row.
  const choice = panel.locator("ha-checkbox").first();
  await choice.click();
  await send.getByRole("button").click();
  await trigger.getByRole("button").waitFor();
  await choice.click();
  const expected = language === "ru" ? "Добавить в список покупок (1)" : "Add to shopping list (1)";
  assert.equal((await send.textContent()).trim(), expected);
  await page.waitForFunction(
    (node) => {
      const base = node.shadowRoot?.querySelector('[part~="base"]');
      const label = node.shadowRoot?.querySelector('[part~="label"]');
      if (!base || !label || getComputedStyle(label).fontSize !== "28px") return false;
      const bounds = base.getBoundingClientRect();
      const labelText = [...node.childNodes].find(
        (child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim(),
      );
      if (!labelText) return false;
      const range = document.createRange();
      range.setStart(labelText, labelText.textContent.search(/\S/));
      range.setEnd(labelText, labelText.textContent.trimEnd().length);
      const lines = [...range.getClientRects()];
      const menu = node.nextElementSibling.getBoundingClientRect();
      return (
        lines.length > 1 &&
        lines.every(
          (line) =>
            line.width > 0 &&
            line.left >= bounds.left - 1 &&
            line.right <= bounds.right + 1 &&
            line.top >= bounds.top - 1 &&
            line.bottom <= bounds.bottom + 1,
        ) &&
        bounds.right < menu.left
      );
    },
    await send.elementHandle(),
  );

  const requests = await page.evaluate(() => window.calls.length);
  await trigger.getByRole("button").click();
  await row.locator("ha-dropdown-item").waitFor();
  await page.keyboard.press("Escape");
  await card.locator("#batch-tab-overview").click();
  await card.locator("#batch-tab-ingredients").click();
  assert.equal(await page.evaluate(() => window.calls.length), requests);
  await send.getByRole("button").focus();
  await page.keyboard.press("Enter");
  await send.waitFor({ state: "detached" });
  await page.waitForFunction((node) => node.matches(":focus"), await panel.elementHandle());
  assert.equal(await trigger.count(), 1);
  assert.equal(
    await page.evaluate(() => window.calls.filter((call) => call.service === "add_item").length),
    count,
  );
  console.log("batch-shopping", width, language, "28px passed");
};
