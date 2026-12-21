const assert = require("node:assert/strict");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";
const writes = (page) =>
  page.evaluate(() => calls.filter(({ type }) => type === "brewery/batches/set_water_volumes"));

async function open(page, mode, width) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}?batch=planned&waterPlanning=${mode}`);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  await card.getByText("Edit water preparation", { exact: true }).click();
  return card;
}

async function targeted(page) {
  const card = await open(page, "target", 320);
  const previewCount = (count) =>
    page.waitForFunction((count) => waterReplies.length === count, count);
  const editor = card.locator(".mineralization");
  const save = card.getByText("Save water preparation", { exact: true });
  const required = editor.getByText("Saving will replace the accepted salt additions", {
    exact: false,
  });
  const mass = (value) => editor.locator("table").getByText(value, { exact: true });
  await previewCount(1);
  const reserve = card.getByRole("textbox", { name: "Sparge water reserve", exact: true });
  await reserve.fill("4.125");
  await previewCount(2);
  await page.evaluate(() => waterReplies[1].resolve("newer", 1.24));
  await required.waitFor();
  await editor.getByText(/Outside tolerance/).waitFor();
  await mass("1.24").waitFor();
  await page.evaluate(() => waterReplies[0].resolve("obsolete", 9.99));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await mass("1.24").count(), 1);
  assert.equal(await mass("9.99").count(), 0);

  await reserve.fill("4.25");
  await previewCount(3);
  await page.evaluate(() => waterReplies[2].reject());
  const retry = editor.getByText("Retry", { exact: true });
  await retry.waitFor();
  assert.equal(await save.evaluate((button) => button.disabled), true);
  assert.deepEqual(await writes(page), []);
  await retry.click();
  await previewCount(4);
  await page.evaluate(() => waterReplies[3].resolve("retried", 1.24));
  await required.waitFor();

  await editor.locator("ha-icon-button").getByRole("button").click();
  await required.waitFor({ state: "hidden" });
  assert.equal(await reserve.inputValue(), "4.25");
  assert.deepEqual(await writes(page), []);
  await editor.getByText("Set up mineralization", { exact: true }).click();
  await previewCount(5);
  await page.evaluate(() => waterReplies[4].resolve("reopened", 1.24));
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
  await edit.waitFor();
  await edit.click();
  await remove.click();
  await editor.getByText("Cancel", { exact: true }).click();
  await save.click();
  await edit.waitFor();
  await edit.click();
  await storedMass().waitFor();
  await remove.click();
  await editor.getByText(/Saving will remove/).waitFor();
  await save.click();
  await card.getByText("Add water preparation", { exact: true }).waitFor();
  assert.equal(await storedMass().count(), 0);
  assert.equal(await page.evaluate(() => waterReplies.length), 0);
  const requests = await writes(page);
  assert.equal(requests.length, 3);
  for (const write of requests) {
    assert.equal(write.mash_water_volume, 23);
    assert.equal(write.sparge_water_volume, 15);
    assert.equal(write.sparge_water_reserve_volume, 2);
  }
  assert.ok(!Object.hasOwn(requests[0], "mineralization"));
  assert.ok(!Object.hasOwn(requests[1], "mineralization"));
  assert.equal(requests[2].mineralization, null);
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.BREW_CHROMIUM,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    for (const scenario of [targeted, legacy]) {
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
