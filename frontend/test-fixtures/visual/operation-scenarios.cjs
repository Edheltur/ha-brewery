const assert = require("node:assert/strict");

async function checkOperation(page, rows, compact, revision) {
  const row = rows.nth(compact ? 2 : 0);
  const neighbor = rows.nth(compact ? 3 : 1);
  const name = await row.getAttribute("aria-label");
  assert.match(name, compact ? /3\. Cascade.*35/ : /Засыпь готова/);
  const box = row.getByRole("checkbox", { name, exact: true });
  const control = row.locator('[part~="control"]');
  const alert = page.locator('.brew-controls ha-alert[role="alert"]');
  const focused = async (target) =>
    assert.ok(await target.evaluate((e) => e.matches(":focus-within")));
  const writes = () =>
    page.evaluate(() =>
      window.calls.filter((m) =>
        ["brewery/brews/execute", "brewery/brews/delete_entry"].includes(m.type),
      ),
    );
  await box.focus();
  await page.keyboard.press("Tab");
  await focused(neighbor);
  await page.keyboard.press("Shift+Tab");
  await focused(row);
  assert.ok(await box.evaluate((e) => e.matches(":focus-visible")));
  assert.equal((await writes()).length, 0);
  assert.ok(await control.evaluate((e) => parseFloat(getComputedStyle(e).borderWidth) > 0));
  assert.equal(await control.evaluate((e) => getComputedStyle(e).outlineStyle), "solid");
  const initial = await row.boundingBox();
  for (const [i, activate] of [
    () => row.locator('span[aria-hidden="true"]').first().click(),
    () => control.click(),
    () => page.keyboard.press("Space"),
    () => page.keyboard.press("Enter"),
    () => control.click(),
  ].entries()) {
    const removing = i === 2 || i === 3;
    await activate();
    const spinner = row.locator("ha-spinner");
    await spinner.waitFor();
    const mark = await control.boundingBox();
    const progress = await spinner.boundingBox();
    assert.ok(Math.abs(mark.x - progress.x) < 1 && Math.abs(mark.y - progress.y) < 1);
    assert.equal(await control.evaluate((e) => getComputedStyle(e).opacity), "1");
    assert.equal(await box.isChecked(), removing);
    assert.equal(await row.getAttribute("aria-busy"), "true");
    assert.equal(await box.isDisabled(), true);
    await focused(row);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await control.click({ force: true });
    assert.ok(await neighbor.getByRole("checkbox").isDisabled());
    await neighbor.evaluate((e) => e.click());
    assert.equal(await box.isChecked(), removing);
    const requests = await writes();
    assert.equal(requests.length, i + 1);
    assert.deepEqual(requests.at(-1), {
      batch_id: "batch-1",
      expected_revision: revision,
      ...(removing
        ? { type: "brewery/brews/delete_entry", entry_id: compact ? "addition-1" : "grain-1" }
        : {
            type: "brewery/brews/execute",
            action: compact ? "add_hop" : "prepare_grain",
            ...(compact && { values: { recipe_addition_index: "4" } }),
          }),
    });
    const refused = i === 0 || i === 2;
    if (i === 4)
      await page.evaluate((compact) => {
        const refresh = () =>
          compact ? window.fixture.setAdditions("boil") : window.fixture.setStage("preparation");
        refresh();
        refresh();
      }, compact);
    await page.evaluate(
      (failed) => (failed ? window.fixture.refuse() : window.fixture.settle()),
      refused,
    );
    await spinner.waitFor({ state: "detached" });
    if (!refused) revision++;
    assert.equal(await alert.isVisible(), refused);
    assert.equal(await box.isChecked(), i === 1 || i === 2);
    assert.equal(await row.getAttribute("aria-busy"), "false");
    assert.equal(await box.isDisabled(), false);
    if (i === 1) {
      const background = () =>
        control.evaluate(async (node) => {
          await new Promise(requestAnimationFrame);
          await Promise.allSettled(node.getAnimations().map((animation) => animation.finished));
          return getComputedStyle(node).backgroundColor;
        });
      const original = await background();
      for (const [value, expected] of [
        ["initial", "rgb(56, 142, 60)"],
        ["#0d395b", "rgb(13, 57, 91)"],
      ]) {
        await row.evaluate(
          (node, color) => node.style.setProperty("--success-color", color),
          value,
        );
        assert.equal(await background(), expected);
      }
      await row.evaluate((node) => node.style.removeProperty("--success-color"));
      assert.equal(await background(), original);
    }
    await focused(row);
    const rect = await row.boundingBox();
    assert.deepEqual([rect.width, rect.height], [initial.width, initial.height]);
  }
}
module.exports = checkOperation;

module.exports.snapshots = function (scenarios) {
  const cases = {};
  for (const kind of ["preparation", "additions"]) {
    const source = scenarios["spacing-" + kind];
    for (const phase of ["pending", "confirmed", "error"]) {
      cases[kind + "-" + phase] = {
        ...source,
        async open(...args) {
          const [page] = args;
          const { card } = await source.open(...args);
          const row = card.locator(source.targets.operation.selector);
          await row.click();
          const spinner = row.locator("ha-spinner");
          await spinner.waitFor();
          if (phase !== "pending") {
            await page.evaluate(
              (ok) => (ok ? window.fixture.settle() : window.fixture.refuse()),
              phase === "confirmed",
            );
            await spinner.waitFor({ state: "detached" });
            if (phase === "error")
              await card.locator('.brew-controls ha-alert[role="alert"]').waitFor();
            else
              assert.ok(
                await row.evaluate(
                  (e) => e.getAttribute("aria-pressed") === "true" || e.checked === true,
                ),
              );
          }
          return { card };
        },
      };
    }
  }
  return cases;
};
