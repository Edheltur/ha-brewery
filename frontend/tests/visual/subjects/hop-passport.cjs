const assert = require("node:assert/strict");

async function check(page, url, width, language, dark, fontSize) {
  const params = new URLSearchParams({ batch: "planned", hopPassport: "", lang: language });
  if (dark) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.locator("#batch-tab-technology").click();
  const ru = language === "ru";
  await card
    .getByRole("button", { name: ru ? "Изменить план охмеления" : "Edit hop plan" })
    .click();
  const choose = card.getByRole("button", { name: ru ? "Выбрать пачку" : "Choose package" });
  await choose.click();
  const choices = card.locator("ha-list-item-button.passport-choice");
  await choices.nth(1).waitFor();
  const sizing = await card.evaluate((element, size) => {
    document.documentElement.style.fontSize = element.style.fontSize = size;
    element.style.setProperty("--ha-font-size-m", size);
    return [element.getBoundingClientRect().width, getComputedStyle(element).fontSize];
  }, fontSize + "px");
  assert.deepEqual(sizing, [width, fontSize + "px"]);
  const list = card.locator("ul.passports");
  assert.match(await list.innerText(), /Magnum · №1/);
  assert.match(await list.innerText(), /Magnum · №2/);
  assert.match(await list.innerText(), /0 %/);
  assert.doesNotMatch(await list.innerText(), /ea3cc848/);
  assert.ok(await list.evaluate((element) => element.scrollWidth <= element.clientWidth));
  assert.ok((await choices.nth(1).boundingBox()).height >= 44);
  if (width === 320) {
    await choices.nth(0).focus();
    await page.keyboard.press("ArrowDown");
    assert.ok(await choices.nth(1).evaluate((element) => element.matches(":focus-visible")));
    await page.keyboard.press("Enter");
  } else {
    await choices.nth(1).click();
  }
  await choose.click();
  assert.equal(await choices.nth(1).getAttribute("aria-current"), "true");
  const pencil = card.locator("ul.passports ha-icon-button").nth(0);
  await pencil.focus();
  await pencil.press("Enter");
  const editor = card.locator(".passport-editor");
  await editor.waitFor();
  const geometry = await editor.evaluate((element) => [element.scrollWidth, element.clientWidth]);
  assert.ok(geometry[0] <= geometry[1], `Passport editor widths: ${geometry.join("/")}`);
  const month = editor.locator("input[type=month]");
  assert.equal(await month.nth(1).inputValue(), "2026-11");
  assert.equal(await month.nth(2).inputValue(), "2026-12");
  const heading = editor.locator("ha-expansion-panel [part=summary]");
  const originName = ru ? "Место выращивания" : "Growing location";
  const origin = editor.getByRole("textbox", { name: originName, exact: true });
  const updates = () =>
    page.evaluate(() =>
      window.calls.filter(({ type }) => /^brewery\/hop_packages\/(create|update)$/.test(type)),
    );
  const before = await updates();
  await origin.waitFor();
  await origin.fill("Yakima Valley");
  const panelState = () =>
    heading.evaluate((node) => ({
      expanded: node.getAttribute("aria-expanded"),
      focused: node.isConnected && node.getRootNode().activeElement === node,
      top: node.getBoundingClientRect().top,
    }));
  await page.waitForFunction(() =>
    window.calls.some(
      ({ type, facts }) =>
        type === "brewery/hop_packages/preview" && facts.growing_origin?.place === "Yakima Valley",
    ),
  );
  await editor
    .getByRole("status")
    .filter({ hasText: /0[.,]96/ })
    .waitFor();
  assert.equal(await origin.inputValue(), "Yakima Valley");
  await heading.focus();
  await heading.press("Enter");
  await heading.and(card.locator('[aria-expanded="true"]')).waitFor();
  const shown = await panelState();
  assert.equal(shown.focused, true);
  assert.equal(shown.expanded, "true");
  for (const control of [origin, heading]) {
    assert.ok(
      await control.evaluate((node, font) => {
        const bounds = node.getBoundingClientRect();
        return (
          parseFloat(getComputedStyle(node).fontSize) >= font - 0.1 &&
          bounds.left >= 0 &&
          bounds.right <= innerWidth &&
          node.scrollWidth <= node.clientWidth + 1
        );
      }, fontSize),
    );
  }
  await heading.press("Space");
  await heading.and(card.locator('[aria-expanded="false"]')).waitFor();
  await origin.waitFor();
  assert.equal((await panelState()).focused, true);
  await heading.press("Enter");
  await heading.and(card.locator('[aria-expanded="true"]')).waitFor();
  await origin.waitFor();
  const reopened = await panelState();
  assert.equal(reopened.focused, true);
  assert.ok(Math.abs(shown.top - reopened.top) <= 1);
  assert.equal(await origin.inputValue(), "Yakima Valley");
  assert.deepEqual(await updates(), before);
  if (width === 320) {
    await checkPartialMonths(page, card, editor, ru);
    return;
  }
  await month.nth(2).fill("2027-01");
  await editor.locator(".date-field ha-icon-button").nth(1).click();
  assert.equal(await month.nth(1).inputValue(), "");
  await editor.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true }).click();
  await choices.nth(0).waitFor();
  assert.equal(await choices.nth(1).getAttribute("aria-current"), "true");
  const saved = await page.evaluate(() =>
    window.calls.find((call) => call.type === "brewery/hop_packages/update"),
  );
  assert.equal(saved.package_id, "ea3cc848-5505-474d-b01b-ec8f4b9965a1");
  assert.equal(saved.facts.retail_repacked, undefined);
  assert.deepEqual(saved.facts.purchased, {
    precision: "month",
    value: "2027-01",
    source: "reported",
  });
  assert.equal(saved.facts.home_storage.packaging, "air");
  assert.deepEqual(saved.facts.growing_origin, { place: "Yakima Valley", source: "reported" });
  if (width === 360 && ru) await checkNewPassport(page, card);
}

async function checkPartialMonths(page, card, editor, ru) {
  const save = editor.getByRole("button", { name: ru ? "Сохранить" : "Save", exact: true });
  const month = editor.locator("input[type=month]");
  const writes = () =>
    page.evaluate(() =>
      window.calls.filter(({ type }) => /^brewery\/hop_packages\/(create|update)$/.test(type)),
    );
  const assertPartial = async (field, count) => {
    const nativeState = () => field.evaluate((input) => [input.value, input.validity.badInput]);
    assert.deepEqual(await nativeState(), ["", true]);
    // Blur first so any aging preview from before the partial edit is
    // cancelled before measuring traffic caused by Save.
    await save.focus();
    assert.deepEqual(await nativeState(), ["", true]);
    assert.equal(await field.getAttribute("aria-invalid"), "true");
    const passportCalls = () =>
      page.evaluate(() =>
        window.calls
          .filter(({ type }) => type.startsWith("brewery/hop_packages/"))
          .map(({ type }) => type),
      );
    const beforeSave = await passportCalls();
    await save.press("Enter");
    assert.deepEqual(await nativeState(), ["", true]);
    assert.deepEqual(await passportCalls(), beforeSave);
    assert.equal((await writes()).length, count);
  };
  // Chromium builds may focus different segments first. Clear or enter
  // whichever segment has focus, then finish the month with a known value.
  for (const [index, completed] of [
    [0, "2024-11"],
    [1, "2024-12"],
    [2, "2024-11"],
  ]) {
    const field = month.nth(index);
    await field.focus();
    await page.keyboard.press("Backspace");
    await assertPartial(field, 0);
    await field.fill(completed);
    assert.equal(await field.inputValue(), completed);
  }

  await month.nth(2).fill("2026-12");
  await editor.locator(".date-field ha-icon-button").nth(1).click();
  await save.click();
  await editor.waitFor({ state: "hidden" });
  const [update] = await writes();
  assert.equal(update.package_id, "ea3cc848-5505-474d-b01b-ec8f4b9965a1");
  assert.equal(update.facts.retail_repacked, undefined);
  assert.deepEqual(update.facts.purchased, {
    precision: "month",
    value: "2026-12",
    source: "reported",
  });
  assert.deepEqual(update.facts.industrial_packed, {
    precision: "month",
    value: "2024-11",
    source: "reported",
  });
  assert.equal(update.facts.home_storage.packaging, "air");
  assert.deepEqual(update.facts.growing_origin, { place: "Yakima Valley", source: "reported" });

  await card
    .getByRole("button", { name: ru ? "Новый паспорт" : "New passport", exact: true })
    .click();
  await editor.waitFor();
  await editor.locator("ha-input").first().getByRole("textbox").fill("Magnum new");
  for (const index of [0, 1, 2]) {
    const field = month.nth(index);
    await field.focus();
    await page.keyboard.press("1");
    await assertPartial(field, 1);
    await field.fill("2024-12");
    assert.equal(await field.inputValue(), "2024-12");
  }
  await save.click();
  await editor.waitFor({ state: "hidden" });
  const allWrites = await writes();
  assert.equal(allWrites.length, 2);
  assert.equal(allWrites[1].type, "brewery/hop_packages/create");
  for (const key of ["retail_repacked", "purchased", "industrial_packed"]) {
    assert.deepEqual(allWrites[1].facts[key], {
      precision: "month",
      value: "2024-12",
      source: "reported",
    });
  }
}

async function checkNewPassport(page, card) {
  await card.getByRole("button", { name: "Новый паспорт", exact: true }).click();
  const editor = card.locator(".passport-editor");
  const name = editor.getByRole("textbox", { name: "Название на упаковке" });
  await name.fill("East Kent Golding");
  const searchLabel = "Найти карточку сорта";
  await editor.getByRole("button", { name: searchLabel, exact: true }).click();
  const candidates = editor.locator(".candidates ha-list-item-button");
  await candidates.nth(1).waitFor();
  assert.match(await candidates.first().innerText(), /Великобритания/);
  assert.doesNotMatch(await editor.innerText(), /east-kent-golding/);
  await candidates.first().click();
  await editor.getByRole("button", { name: /Указать место выращивания.*Великобритания/ }).click();
  await editor.getByRole("button", { name: searchLabel, exact: true }).click();
  await candidates.nth(1).waitFor();
  await editor.getByRole("button", { name: "Отмена", exact: true }).first().click();
  assert.match(await editor.locator(".selected-card").innerText(), /5[.,]5/);
  await editor.locator(".decimal").getByRole("textbox").fill("5,5");
  const months = editor.locator("input[type=month]");
  await months.nth(0).fill("2025-11");
  await months.nth(1).fill("2026-11");
  await months.nth(2).fill("2026-12");
  await editor.getByRole("button", { name: "Сохранить", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  const create = await page.evaluate(() =>
    window.calls.find(({ type }) => type === "brewery/hop_packages/create"),
  );
  assert.equal(create.selection.slug, "east-kent-golding");
  assert.equal(create.facts.declared_aa_pct, 5.5);
  assert.deepEqual(create.facts.growing_origin, { place: "Великобритания", source: "reported" });
  const choice = card.locator(".passport-choice").filter({ hasText: "East Kent Golding" });
  await choice.click();
  await card.getByRole("button", { name: "Выбрать пачку" }).click();
  assert.equal(await choice.getAttribute("aria-current"), "true");
}

module.exports = { check };
