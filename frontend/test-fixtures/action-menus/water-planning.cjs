const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const previews = (page) =>
  page.evaluate(() =>
    calls.filter(({ type }) => type === "brewery/batches/preview_draft_water_plan"),
  );
const waitForPreviews = (page, count) =>
  page.waitForFunction((count) => waterReplies.length === count, count);
const writes = (page) =>
  page.evaluate(() => calls.filter(({ type }) => type === "brewery/batches/set_water_volumes"));

async function open(page, mode, width) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}?batch=planned&waterPlanning=${mode}`);
  const card = await enterBatch(page);
  await card.getByText("Edit water preparation", { exact: true }).click();
  return card;
}

async function enterBatch(page) {
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  return card;
}

async function remount(page) {
  await page.reload();
  await page.locator("brewery-card").getByText("Save water preparation", { exact: true }).waitFor();
}

async function targeted(page) {
  const card = await open(page, "target", 320);
  const previewCount = (count) => waitForPreviews(page, count);
  const editor = card.locator(".mineralization");
  const save = card.getByText("Save water preparation", { exact: true });
  const required = editor.getByText("Saving will replace the accepted salt additions", {
    exact: false,
  });
  const mass = (value) => editor.locator("table").getByText(value, { exact: true });
  await previewCount(1);
  const reserve = card.getByRole("textbox", { name: "Sparge water reserve", exact: true });
  await page.evaluate(() => waterReplies[0].resolve("first", 1.2));
  await mass("1.2").waitFor();
  assert.equal(await save.evaluate((button) => button.disabled), false);
  assert.ok(Number.isInteger((await previews(page))[0].id));
  await reserve.fill("3");
  await previewCount(2);
  await reserve.fill("4.125");
  await previewCount(3);
  await page.evaluate(() => waterReplies[2].resolve("newer", 1.24));
  await required.waitFor();
  await editor.getByText(/Outside tolerance/).waitFor();
  await mass("1.24").waitFor();
  await page.evaluate(() => waterReplies[1].resolve("obsolete", 9.99));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await mass("1.24").count(), 1);
  assert.equal(await mass("9.99").count(), 0);

  await reserve.fill("4.25");
  await previewCount(4);
  await page.evaluate(() => waterReplies[3].reject());
  const retry = editor.getByText("Retry", { exact: true });
  await retry.waitFor();
  assert.equal(await save.evaluate((button) => button.disabled), true);
  assert.deepEqual(await writes(page), []);
  await retry.click();
  await previewCount(5);
  await page.evaluate(() => waterReplies[4].resolve("retried", 1.24));
  await required.waitFor();

  await editor.locator("ha-icon-button").getByRole("button").click();
  await required.waitFor({ state: "hidden" });
  assert.equal(await reserve.inputValue(), "4.25");
  assert.deepEqual(await writes(page), []);
  await editor.getByText("Set up mineralization", { exact: true }).click();
  await previewCount(6);
  await page.evaluate(() => waterReplies[5].resolve("reopened", 1.24));
  await required.waitFor();
  await save.click();
  await card.getByText("Edit water preparation", { exact: true }).waitFor();
  const [write, ...extra] = await writes(page);
  assert.deepEqual(extra, []);
  assert.equal(write.sparge_water_reserve_volume, 4.25);
  assert.equal(write.mineralization.confirmation, "reopened");
  assert.ok(
    write.mineralization.calculation.preferred_forms.includes("calcium_chloride_dihydrate"),
  );
}

async function legacy(page) {
  const card = await open(page, "legacy", 760);
  const editor = card.locator(".mineralization");
  const edit = card.getByText("Edit water preparation", { exact: true });
  const save = card.getByText("Save water preparation", { exact: true });
  const remove = editor.getByText("Remove salt additions", { exact: true });
  const storedMass = () =>
    card.locator("#batch-panel-technology table").getByText("1.15", { exact: true });
  await save.click();
  const ordinary = await writes(page);
  assert.equal(ordinary.length, 1);
  assert.ok(!Object.hasOwn(ordinary[0], "mineralization"));
  await edit.waitFor();
  await edit.click();
  await remove.click();
  await editor.getByText(/Saving will remove/).waitFor();
  await remount(page);
  await editor.getByText(/Saving will remove/).waitFor();
  assert.deepEqual(await writes(page), []);
  await editor.getByText("Cancel", { exact: true }).click();
  await remount(page);
  await remove.waitFor();
  assert.equal(await editor.getByText(/Saving will remove/).count(), 0);
  await save.click();
  await edit.waitFor();
  await edit.click();
  await storedMass().waitFor();
  const cancelled = await writes(page);
  assert.equal(cancelled.length, 1);
  assert.ok(!Object.hasOwn(cancelled[0], "mineralization"));
  await remove.click();
  await editor.getByText(/Saving will remove/).waitFor();

  await page.evaluate(() => setWaterTargets({ sulfate: 50 }));
  await waitForPreviews(page, 1);
  assert.equal(await editor.getByText(/Saving will remove/).count(), 0);
  await page.evaluate(() => setWaterTargets({}));
  await remove.waitFor();
  assert.equal(await editor.getByText(/Saving will remove/).count(), 0);
  assert.deepEqual(await writes(page), cancelled);

  await remove.click();
  await editor.getByText(/Saving will remove/).waitFor();
  await remount(page);
  await editor.getByText(/Saving will remove/).waitFor();
  assert.deepEqual(await writes(page), []);
  await save.click();
  await card.getByText("Add water preparation", { exact: true }).waitFor();
  assert.equal(await storedMass().count(), 0);
  assert.equal(await page.evaluate(() => waterReplies.length), 0);
  const requests = await writes(page);
  assert.equal(requests.length, 1);
  for (const write of requests) {
    assert.equal(write.mash_water_volume, 23);
    assert.equal(write.sparge_water_volume, 15);
    assert.equal(write.sparge_water_reserve_volume, 2);
  }
  assert.equal(requests[0].mineralization, null);
}

async function scaledForms(page) {
  const card = await open(page, "target", 760);
  const editor = card.locator(".mineralization");
  const save = card.getByText("Save water preparation", { exact: true });
  const formsPanel = editor.locator("ha-expansion-panel").first();
  const openForms = () => formsPanel.getByRole("button").first().click();
  const forms = editor.locator(".forms").getByRole("checkbox");
  const checkbox = (title) =>
    editor.locator(".forms li").filter({ hasText: title }).getByRole("checkbox");
  const anhydrous = "calcium_chloride_anhydrous";
  const dihydrate = "calcium_chloride_dihydrate";
  const selection = async () => (await previews(page)).at(-1).calculation.preferred_forms;
  const input = (name) => card.getByRole("textbox", { name, exact: true });

  await waitForPreviews(page, 1);
  const initial = await selection();
  await openForms();
  assert.equal(await forms.count(), initial.length);
  for (const form of await forms.all()) await form.press("Space");
  await formsPanel.getByText("Salt forms selected: 0", { exact: true }).waitFor();
  await page.waitForFunction(() =>
    calls.some(
      ({ type, calculation }) =>
        type === "brewery/batches/preview_draft_water_plan" &&
        calculation.preferred_forms.length === 0,
    ),
  );
  await remount(page);
  await waitForPreviews(page, 1);
  assert.deepEqual(await selection(), []);
  await page.evaluate(() => waterReplies[0].resolve("empty", 0));
  await openForms();
  assert.equal(await forms.and(editor.getByRole("checkbox", { checked: true })).count(), 0);

  await checkbox(/Calcium chloride, anhydrous/).press("Space");
  await checkbox(/Calcium chloride dihydrate/).press("Space");
  await page.waitForFunction(() =>
    calls.some(
      ({ type, calculation }) =>
        type === "brewery/batches/preview_draft_water_plan" &&
        calculation.preferred_forms.join(",") ===
          "calcium_chloride_anhydrous,calcium_chloride_dihydrate",
    ),
  );
  assert.deepEqual(await selection(), [anhydrous, dihydrate]);
  await editor
    .locator(".forms li")
    .filter({ hasText: /Calcium chloride dihydrate/ })
    .locator("ha-button")
    .click();
  await page.waitForFunction(() =>
    calls.some(
      ({ type, calculation }) =>
        type === "brewery/batches/preview_draft_water_plan" &&
        calculation.preferred_forms.join(",") ===
          "calcium_chloride_dihydrate,calcium_chloride_anhydrous",
    ),
  );
  assert.deepEqual(await selection(), [dihydrate, anhydrous]);

  await card.getByRole("switch", { name: "Scale recipe" }).press("Space");
  await page.waitForFunction(() => scalingReplies.length === 1);
  await input("Mash water volume").fill("46");
  await page.waitForFunction(() => scalingReplies.length === 2);
  const previewsBeforeScale = (await previews(page)).length;
  assert.equal(await save.evaluate((button) => button.disabled), true);
  await page.evaluate(() => scalingReplies[0]());
  await page.waitForTimeout(300);
  assert.equal((await previews(page)).length, previewsBeforeScale);
  await page.evaluate(() => scalingReplies[1]());
  await waitForPreviews(page, previewsBeforeScale + 1);
  assert.equal(await input("Sparge water volume").inputValue(), "30");
  const { id, ...request } = (await previews(page)).at(-1);
  assert.ok(Number.isInteger(id));
  assert.deepEqual(request, {
    type: "brewery/batches/preview_draft_water_plan",
    recipe_id: "stout",
    expected_recipe_revision: 1,
    batch_id: "batch-1",
    expected_revision: 5,
    mash_water_volume: 46,
    sparge_water_volume: 30,
    sparge_water_reserve_volume: 2,
    calculation: { preferred_forms: [dihydrate, anhydrous] },
  });
  assert.equal(await save.evaluate((button) => button.disabled), true);
  await page.evaluate(() => waterReplies.at(-1).resolve("scaled-current", 2.48));
  await editor.locator("table").nth(0).getByText("1.15", { exact: true }).waitFor();
  await editor.locator("table").nth(1).getByText("2.48", { exact: true }).waitFor();
  assert.deepEqual(await writes(page), []);
  await save.click();
  await card.getByText("Edit water preparation", { exact: true }).waitFor();
  const [write, ...extra] = await writes(page);
  assert.deepEqual(extra, []);
  delete write.id;
  assert.deepEqual(write, {
    type: "brewery/batches/set_water_volumes",
    batch_id: "batch-1",
    expected_revision: 5,
    expected_recipe_revision: 1,
    mash_water_volume: 46,
    sparge_water_volume: 30,
    sparge_water_reserve_volume: 2,
    recipe_scale: 2,
    mineralization: { calculation: request.calculation, confirmation: "scaled-current" },
  });
  await card.locator("#batch-tab-ingredients").click();
  const saved = card.locator("#batch-panel-ingredients table");
  await saved.getByText("2.48", { exact: true }).waitFor();
  assert.equal(await saved.getByText("1.15", { exact: true }).count(), 0);
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    for (const scenario of [targeted, legacy, scaledForms]) {
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await scenario(page);
      assert.deepEqual(errors, []);
      await page.close();
      console.log("PASS", scenario.name);
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
