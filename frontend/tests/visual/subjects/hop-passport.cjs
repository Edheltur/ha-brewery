const assert = require("node:assert/strict");

async function checkBounds(locator, { text = false, fontSize = 0 } = {}) {
  const result = await locator.evaluate(
    (node, { text, fontSize }) => {
      const editor = document
        .querySelector("brewery-card, brewery-hop-packages-card")
        .shadowRoot.querySelector(".passport-editor");
      const outer = editor.getBoundingClientRect();
      const container = node.closest("button, ha-list-item-button, .selected-card") ?? editor;
      const frame = container.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = text ? [...range.getClientRects()] : [node.getBoundingClientRect()];
      const font = parseFloat(getComputedStyle(node).fontSize);
      return {
        font,
        inside:
          font >= fontSize - 0.1 &&
          rects.length > 0 &&
          rects.every(
            ({ left, right, top, bottom, width, height }) =>
              width > 0 &&
              height > 0 &&
              left >= Math.max(0, outer.left, frame.left) - 1 &&
              right <= Math.min(innerWidth, outer.right, frame.right) + 1 &&
              top >= Math.max(outer.top, frame.top) - 1 &&
              bottom <= Math.min(outer.bottom, frame.bottom) + 1,
          ) &&
          (text || node.scrollWidth <= node.clientWidth + 1),
      };
    },
    { text, fontSize },
  );
  assert.ok(result.inside, `Passport bounds/font: ${JSON.stringify(result)}`);
}

async function checkMixedCountry(editor, ru) {
  const search = editor.getByRole("button", {
    name: ru ? "Найти карточку сорта" : "Find variety card",
    exact: true,
  });
  const country = ru ? "Великобритания" : "United Kingdom";
  const place = editor.getByRole("textbox", {
    name: ru ? "Место выращивания" : "Growing location",
    exact: true,
  });
  const before = await place.inputValue();
  await search.click();
  const candidates = editor.locator(".candidates ha-list-item-button");
  const mixedName = new RegExp(`${country}.*Territoire expérimental`, "u");
  const candidate = candidates.filter({ hasText: mixedName });
  const headline = candidate.locator(".candidate-label");
  await headline.waitFor();
  await checkBounds(headline, { text: true, fontSize: 20 });
  await candidate.click();
  const selected = editor.locator(".selected-card");
  await checkBounds(selected.getByText(mixedName), { text: true, fontSize: 20 });
  await checkBounds(selected.locator("ha-icon-button").getByRole("button"));
  const remove = selected.getByRole("button", {
    name: ru ? "Снять карточку сорта" : "Remove variety card",
    exact: true,
  });
  await checkBounds(remove);
  await checkBounds(place, { fontSize: 20 });
  assert.equal(await place.inputValue(), before);
  assert.equal(
    await editor
      .getByRole("button", {
        name: ru ? /^Указать место выращивания/ : /^Use growing location/,
      })
      .count(),
    0,
  );
  await remove.click();
  await selected.waitFor({ state: "detached" });
  assert.equal(await place.inputValue(), before);
}

async function check(page, url, width, language, dark, fontSize) {
  const params = new URLSearchParams({ batch: "planned", hopPassport: "", lang: language });
  if (dark) params.set("dark", "");
  const cold = width === 360 && language === "ru";
  let releaseNotes;
  if (cold) {
    params.set("coldPassport", "");
    const held = new Promise((resolve) => (releaseNotes = resolve));
    await page.route(/\/ha\/85840\.[a-f0-9]+\.js$/, async (route) => {
      await held;
      await route.continue();
    });
  }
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
  await card.getByRole("button", { name: ru ? "Заменить пачку" : "Replace package" }).click();
  assert.equal(await choices.nth(1).getAttribute("aria-current"), "true");
  const pencil = card.locator("ul.passports ha-icon-button").nth(0);
  await pencil.focus();
  await pencil.press("Enter");
  const editor = card.locator(".passport-editor");
  await editor.waitFor();
  if (cold) {
    const fallback = editor.getByRole("textbox", { name: "Примечание", exact: true });
    try {
      await fallback.pressSequentially("Ввод до регистрации");
      await fallback.press("Enter");
      await fallback.pressSequentially("Вторая строка");
      assert.equal(await fallback.evaluate((node) => node.localName), "textarea");
      assert.equal(await page.evaluate(() => Boolean(customElements.get("ha-textarea"))), false);
      assert.ok(await fallback.evaluate((node) => node.getRootNode().activeElement === node));
      await page.evaluate(() => fixture.setPassportLanguage("en"));
      const englishFallback = editor.getByRole("textbox", { name: "Notes", exact: true });
      await englishFallback.waitFor();
      assert.equal(await englishFallback.inputValue(), "Ввод до регистрации\nВторая строка");
      assert.ok(
        await englishFallback.evaluate((node) => node.getRootNode().activeElement === node),
      );
      await page.evaluate(() => fixture.setPassportLanguage("ru"));
      await fallback.waitFor();
      await page.waitForFunction(() =>
        [
          ...document
            .querySelector("brewery-card")
            .shadowRoot.querySelectorAll("ha-selector[inert]"),
        ].some((node) => node.selector?.text?.multiline),
      );
      // Hold the real module past loader cleanup, then recover with the draft focused.
      await card.locator("ha-selector[inert]").first().waitFor({ state: "detached" });
      assert.equal(await fallback.inputValue(), "Ввод до регистрации\nВторая строка");
      assert.ok(
        await fallback.evaluate((node) => {
          const style = getComputedStyle(node.closest("label"));
          return style.borderBottomWidth === "1px" && style.borderTopWidth === "0px";
        }),
      );
    } finally {
      releaseNotes();
    }
    await page.waitForFunction(() => Boolean(customElements.get("ha-textarea")));
    assert.equal(await fallback.evaluate((node) => node.localName), "textarea");
    assert.ok(await fallback.evaluate((node) => node.getRootNode().activeElement === node));
    await fallback.press("Tab");
    const material = editor.locator("ha-textarea").getByRole("textbox");
    await material.waitFor();
    assert.equal(await material.inputValue(), "Ввод до регистрации\nВторая строка");
    await material.fill("");
  }
  if (width <= 360) {
    const picker = editor.locator("ha-select").first().locator("ha-picker-field");
    const trigger = picker.getByRole("button");
    const textarea = editor.locator("ha-textarea").getByRole("textbox");
    await checkBounds(trigger);
    await checkBounds(textarea, { fontSize });
    const pickerValue = trigger.locator('[slot="headline"]');
    await checkBounds(pickerValue, { text: true, fontSize });
  }
  const geometry = await editor.evaluate((element) => [element.scrollWidth, element.clientWidth]);
  assert.ok(geometry[0] <= geometry[1], `Passport editor widths: ${geometry.join("/")}`);
  const name = editor.getByRole("textbox", {
    name: ru ? "Название на упаковке" : "Name on the package",
    exact: true,
  });
  assert.equal(await editor.locator("ha-input").first().getAttribute("appearance"), "material");
  await name.waitFor();
  const storage = editor.locator(".storage-fields");
  const temperatures = await storage.locator("ha-select").all();
  assert.equal(temperatures.length, 2);
  const [retail, home] = await Promise.all(temperatures.map((node) => node.boundingBox()));
  assert.ok(
    retail && home && (width === 768 ? Math.abs(retail.y - home.y) < 2 : home.y >= retail.y),
  );
  assert.ok(retail.height >= 44 && home.height >= 44);
  assert.ok((await editor.locator("ha-input").first().boundingBox()).height >= 44);
  if (width === 320) {
    await storage.evaluate((node) => (node.style.inlineSize = "200px"));
    const [upper, lower] = await Promise.all(temperatures.map((node) => node.boundingBox()));
    assert.ok(lower.y >= upper.y + upper.height);
    await storage.evaluate((node) => node.style.removeProperty("inline-size"));
  }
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
  const passportQueries = () =>
    page.evaluate(() =>
      window.calls.filter(({ type }) => type.startsWith("brewery/hop_packages/")),
    );
  const beforeBasis = await passportQueries();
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
  assert.deepEqual(await passportQueries(), beforeBasis);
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
  await card
    .getByRole("button", { name: ru ? "Новый паспорт" : "New passport", exact: true })
    .click();
  await editor.locator("ha-input").first().getByRole("textbox").fill("East Kent Golding");
  await checkMixedCountry(editor, ru);
}

async function checkNewPassport(page, card) {
  await page.clock.setFixedTime(new Date("2026-12-28T15:00:00Z"));
  await card.getByRole("button", { name: "Новый паспорт", exact: true }).click();
  const editor = card.locator(".passport-editor");
  const name = editor.getByRole("textbox", { name: "Название на упаковке" });
  await name.fill("East Kent Golding");
  const searchLabel = "Найти карточку сорта";
  await editor.getByRole("button", { name: searchLabel, exact: true }).click();
  const candidates = editor.locator(".candidates ha-list-item-button");
  await candidates.nth(1).waitFor();
  await candidates.nth(1).click();
  const mixed = editor.locator(".selected-card");
  assert.match(await mixed.innerText(), /Великобритания.*Territoire expérimental/u);
  assert.ok(await mixed.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  assert.equal(await editor.getByRole("button", { name: /Указать место выращивания/ }).count(), 0);
  await mixed.locator("ha-icon-button").click();
  await candidates.first().waitFor();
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
  const select = (name) =>
    editor.locator("ha-select").filter({ has: page.getByText(name, { exact: true }) });
  async function choose(label, value) {
    const control = select(label);
    const picker = control
      .locator("ha-picker-field")
      .getByRole("button", { name: new RegExp("^" + label) });
    await picker.click();
    const item = control.locator("ha-dropdown-item").getByText(value, { exact: true });
    await item.click();
    await item.waitFor({ state: "hidden" });
  }
  await choose("Форма хмеля", "Гранулы");
  await choose("В магазине", "4 °C");
  await choose("Дома", "-18 °C");
  await choose("Упаковка дома", "Воздух");
  const year = select("Год урожая");
  assert.equal(await year.evaluate((node) => node.value), "__brewery_unspecified__");
  await editor.getByRole("button", { name: "Более ранние годы" }).click();
  await choose("Год урожая", "2005");
  const notes = editor.locator("ha-textarea").getByRole("textbox");
  await notes.fill("Ароматная партия\nВторая строка");
  await editor.getByRole("button", { name: "Сохранить", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  const create = await page.evaluate(() =>
    window.calls.find(({ type }) => type === "brewery/hop_packages/create"),
  );
  const month = (value) => ({ precision: "month", value, source: "reported" });
  assert.deepEqual(create, {
    type: "brewery/hop_packages/create",
    facts: {
      name: "East Kent Golding",
      observed_on: "2026-12-28",
      declared_aa_pct: 5.5,
      growing_origin: { place: "Великобритания", source: "reported" },
      industrial_packed: month("2025-11"),
      retail_repacked: month("2026-11"),
      purchased: month("2026-12"),
      form: { kind: "pellet", source: "reported" },
      harvest_year: { value: 2005, source: "reported" },
      retail_storage: { temperature_c: 4 },
      home_storage: { temperature_c: -18, packaging: "air" },
      notes: "Ароматная партия\nВторая строка",
    },
    selection: { slug: "east-kent-golding", source: "listehoublon", version: "fixture" },
  });
  const choice = card.locator(".passport-choice").filter({ hasText: "East Kent Golding" });
  const reads = () =>
    page.evaluate(() => window.calls.filter(({ type }) => type === "brewery/hop_packages/list"));
  const readsBefore = await reads();
  await choice.click();
  await card.getByRole("button", { name: "Заменить пачку" }).click();
  await choice.waitFor();
  assert.equal(await choice.getAttribute("aria-current"), "true");
  assert.deepEqual(await reads(), [...readsBefore, { type: "brewery/hop_packages/list" }]);
  await choice.locator("..").locator("ha-icon-button").click();
  await editor.waitFor();
  assert.equal(await notes.inputValue(), create.facts.notes);
  assert.equal(await name.inputValue(), create.facts.name);
  assert.match(await editor.locator(".decimal").getByRole("textbox").inputValue(), /^5[.,]5$/);
  assert.deepEqual(await months.evaluateAll((fields) => fields.map((field) => field.value)), [
    "2025-11",
    "2026-11",
    "2026-12",
  ]);
  for (const [label, value] of [
    ["Форма хмеля", "pellet"],
    ["В магазине", "4"],
    ["Дома", "-18"],
    ["Упаковка дома", "air"],
    ["Год урожая", "2005"],
  ]) {
    assert.equal(await select(label).evaluate((node) => node.value), value);
  }
  await editor.getByRole("button", { name: "Отмена", exact: true }).click();
  await choice.waitFor();
  await card.getByRole("button", { name: "Отмена", exact: true }).click();
  const dose = card.locator(".editor .dose");
  const replace = dose.getByRole("button", { name: "Заменить пачку" });
  const input = dose.locator(".decimal").getByRole("textbox");
  await replace.waitFor();
  assert.equal(await dose.locator(".package-name").innerText(), create.facts.name);
  await input.fill("15,123456");
  await replace.click();
  const none = card.getByRole("button", { name: "Без упаковки", exact: true });
  await none.click();
  const variety = dose.getByRole("textbox", { name: "Сорт", exact: true });
  await variety.waitFor();
  assert.equal(await variety.inputValue(), "Cascade");
  assert.equal(await input.inputValue(), "15,123456");
  assert.equal(await dose.locator(".package").count(), 0);
  assert.equal(
    await page.evaluate(
      () => window.calls.filter(({ type }) => type.endsWith("/save_hop_plan")).length,
    ),
    0,
  );
}

async function coldPicker(page, url) {
  const held = Promise.withResolvers();
  let requests = 0;
  await page.route(/\/ha\/68338\.[a-f0-9]+\.js$/, async (route) => {
    requests++;
    await held.promise;
    await route.continue();
  });
  const params = new URLSearchParams({
    hopPassport: "",
    managePassports: "",
    coldPassport: "",
    coldPassportPicker: "",
    lang: "ru",
    dark: "",
  });
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-hop-packages-card");
  await card.evaluate((node) => {
    document.documentElement.style.fontSize = node.style.fontSize = "20px";
    node.style.setProperty("--ha-font-size-m", "20px");
  });
  const first = card.locator(".passport-choice").first();
  const editor = card.locator(".passport-editor");
  await first.click();
  const native = editor.getByRole("combobox", { name: "Форма хмеля", exact: true });
  const original = await native.elementHandle();
  try {
    assert.equal(await native.evaluate((node) => node.localName), "select");
    assert.equal(await page.evaluate(() => Boolean(customElements.get("ha-select"))), false);
    await native.focus();
    await native.selectOption("cone");
    assert.equal(await native.inputValue(), "cone");
    await native.selectOption({ label: "Не указано" });
    assert.equal(await native.inputValue(), "__brewery_unspecified__");
    await native.selectOption("pellet");
    await page.evaluate(() => fixture.setPassportLanguage("en"));
    const translated = editor.getByRole("combobox", { name: "Hop form", exact: true });
    await translated.waitFor();
    assert.equal(await translated.inputValue(), "pellet");
    await page.evaluate(() => fixture.setPassportLanguage("ru"));
    await native.waitFor();
    assert.equal(requests, 1, "The real picker module must be held");
  } finally {
    held.resolve();
  }
  await page.waitForFunction(() => Boolean(customElements.get("ha-select")));
  assert.ok(
    await original.evaluate(
      (node) =>
        node.isConnected && node.getRootNode().activeElement === node && node.value === "pellet",
    ),
  );
  await original.press("Tab");
  await native.waitFor({ state: "detached" });
  const picker = editor.locator("ha-select").filter({
    has: page.getByText("Форма хмеля", { exact: true }),
  });
  const button = picker.locator("ha-picker-field").getByRole("button");
  await button.waitFor();
  assert.deepEqual(
    await picker.evaluate(({ label, value, options }) => [
      label,
      value,
      options.find((option) => option.value === "cone")?.label,
    ]),
    ["Форма хмеля", "pellet", "Шишки"],
  );
  await button.click();
  await picker.locator("ha-dropdown-item").getByText("Шишки", { exact: true }).click();
  assert.equal(await picker.evaluate((node) => node.value), "cone");

  const notes = editor.locator("ha-textarea").getByRole("textbox");
  const draft = "Примечание\nДо подтверждения";
  await notes.fill(draft);
  await page.evaluate(() => fixture.holdPassportUpdate());
  await editor.getByRole("button", { name: "Сохранить", exact: true }).click();
  await picker.locator("ha-picker-field").locator("button:disabled").waitFor();
  assert.equal(await button.isDisabled(), true);
  assert.equal(await notes.isDisabled(), true);
  await button.press("Enter");
  await notes.press("X");
  assert.equal(await picker.locator("ha-dropdown-item").filter({ visible: true }).count(), 0);
  assert.equal(await picker.evaluate((node) => node.value), "cone");
  assert.equal(await notes.inputValue(), draft);
  const writes = await page.evaluate(() =>
    window.calls.filter(({ type }) => type === "brewery/hop_packages/update"),
  );
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].facts.form, { kind: "cone", source: "reported" });
  assert.equal(writes[0].facts.notes, draft);
  await page.evaluate(() => fixture.finishPassportUpdate());
  await first.waitFor();
  await first.click();
  await button.waitFor();
  assert.equal(await button.isEnabled(), true);
  assert.equal(await notes.isEnabled(), true);
  assert.equal(await picker.evaluate((node) => node.value), "cone");
  assert.equal(await notes.inputValue(), draft);
}

async function manage(page, url, language, dark) {
  const params = new URLSearchParams({ hopPassport: "", managePassports: "", lang: language });
  if (dark) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-hop-packages-card");
  await card.evaluate((node) => {
    document.documentElement.style.fontSize = node.style.fontSize = "20px";
    node.style.setProperty("--ha-font-size-m", "20px");
  });
  const first = card.locator(".passport-choice").first();
  const editor = card.locator(".passport-editor");
  const save = editor.getByRole("button", {
    name: language === "ru" ? "Сохранить" : "Save",
    exact: true,
  });
  const notes = editor.locator("ha-textarea").getByRole("textbox");
  const packaging = editor.locator("ha-select").filter({
    has: page.getByText(language === "ru" ? "Упаковка дома" : "Home packaging", { exact: true }),
  });
  const aa = editor.locator(".decimal").getByRole("textbox");
  await first.click();
  await packaging.locator("ha-picker-field").getByRole("button").click();
  await packaging
    .locator("ha-dropdown-item")
    .getByText(language === "ru" ? "Не указано" : "Unspecified", { exact: true })
    .click();
  await aa.fill("0");
  await notes.fill("First line\nSecond line");
  await save.click();
  await first.waitFor();
  await first.click();
  assert.equal(await notes.inputValue(), "First line\nSecond line");
  assert.equal(await aa.inputValue(), "0");
  assert.equal(await packaging.evaluate((node) => node.value), "__brewery_unspecified__");
  await notes.fill("");
  await aa.fill("");
  await save.click();
  await first.waitFor();
  const writes = await page.evaluate(() =>
    window.calls.filter(({ type }) => type === "brewery/hop_packages/update"),
  );
  assert.equal(writes.length, 2);
  assert.equal(writes[0].facts.declared_aa_pct, 0);
  assert.equal(writes[0].facts.home_storage?.packaging, undefined);
  assert.equal(writes[1].facts.declared_aa_pct, undefined);
  assert.equal(writes[1].facts.notes, "");
  await first.click();
  assert.equal(await notes.inputValue(), "");
  assert.equal(await aa.inputValue(), "");
}

async function deletion(page, url, width, language, manage) {
  const params = new URLSearchParams({ hopPassport: "", passportDeletion: "", lang: language });
  if (manage) params.set("managePassports", "");
  else params.set("batch", "planned");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator(manage ? "brewery-hop-packages-card" : "brewery-card");
  assert.deepEqual(
    await card.evaluate((element) => {
      element.style.fontSize = "28px";
      document.body.style.fontSize = "28px";
      // The fixture omits the HA shell that normally supplies the safe viewport height.
      document.body.style.setProperty("--safe-height", "100dvh");
      document.body.style.setProperty("--ha-space-20", "80px");
      for (const token of ["--ha-font-size-m", "--ha-font-size-s"])
        document.body.style.setProperty(token, "28px");
      return [element.getBoundingClientRect().width, getComputedStyle(element).fontSize];
    }),
    [width, "28px"],
  );
  const ru = language === "ru";
  const saved = card.locator("ul.passports > li").filter({ hasText: /5[,.]01/ });
  if (manage) {
    await saved.locator(".passport-choice").click();
  } else {
    await card.locator(".batches ha-list-item-button").click();
    await card.locator("#batch-tab-technology").click();
    await card
      .getByRole("button", { name: ru ? "Изменить план охмеления" : "Edit hop plan" })
      .click();
    await card.getByRole("button", { name: ru ? "Выбрать пачку" : "Choose package" }).click();
    await saved.locator("ha-icon-button").click();
  }
  const editor = card.locator(".passport-editor");
  const notes = editor.getByRole("textbox", { name: ru ? "Примечание" : "Notes", exact: true });
  await notes.fill("Unsaved deletion draft");
  const trigger = editor.getByRole("button", { name: ru ? "Удалить" : "Delete", exact: true });
  const dialog = page.locator("brewery-delete-dialog");
  const label = dialog.locator("li");
  const cancel = dialog
    .locator("ha-button")
    .getByRole("button", { name: ru ? "Отмена" : "Cancel", exact: true });
  const confirm = dialog
    .locator("ha-button")
    .getByRole("button", { name: ru ? "Удалить" : "Delete", exact: true });
  const actions = [cancel, confirm];
  async function checkGeometry(locator, text = false) {
    await locator.scrollIntoViewIfNeeded();
    const geometry = await locator.evaluate((node, text) => {
      const frame = node.getBoundingClientRect();
      let top = 0;
      let bottom = innerHeight;
      let left = 0;
      let right = innerWidth;
      let scroller;
      for (let ancestor = node; ancestor;) {
        ancestor =
          ancestor.assignedSlot ??
          ancestor.parentElement ??
          (ancestor.getRootNode() instanceof ShadowRoot ? ancestor.getRootNode().host : null);
        if (!ancestor) break;
        const { overflowX, overflowY } = getComputedStyle(ancestor);
        const box = ancestor.getBoundingClientRect();
        if (/auto|scroll|hidden|clip/.test(overflowX)) {
          left = Math.max(left, box.left + ancestor.clientLeft);
          right = Math.min(right, box.left + ancestor.clientLeft + ancestor.clientWidth);
        }
        if (/auto|scroll|hidden|clip/.test(overflowY)) {
          top = Math.max(top, box.top + ancestor.clientTop);
          bottom = Math.min(bottom, box.top + ancestor.clientTop + ancestor.clientHeight);
        }
        if (
          !scroller &&
          /auto|scroll/.test(overflowY) &&
          ancestor.scrollHeight > ancestor.clientHeight
        )
          scroller = ancestor;
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = text ? [...range.getClientRects()] : [frame];
      const horizontal = rects.every(
        (rect) =>
          rect.width > 0 &&
          rect.left >= Math.max(left, frame.left) - 1 &&
          rect.right <= Math.min(right, frame.right) + 1,
      );
      const inView = (rect) => rect.height > 0 && rect.top >= top - 1 && rect.bottom <= bottom + 1;
      const visible = rects.every(inView) || Boolean(text && scroller && rects.some(inView));
      let scrolls = false;
      if (text && scroller) {
        const previous = scroller.scrollTop;
        scroller.scrollTop = previous ? 0 : scroller.scrollHeight;
        scrolls = scroller.scrollTop !== previous;
        scroller.scrollTop = previous;
      }
      return {
        font: getComputedStyle(node).fontSize,
        horizontal,
        visible,
        lines: rects.length,
        scrolls,
      };
    }, text);
    assert.equal(geometry.font, "28px", JSON.stringify(geometry));
    assert.ok(geometry.horizontal && geometry.visible, JSON.stringify(geometry));
    if (text) assert.ok(geometry.lines > 1, JSON.stringify(geometry));
    return geometry.scrolls;
  }
  async function openConfirmation(requireScroll = false) {
    await trigger.click();
    await label.waitFor();
    assert.equal(await dialog.evaluate((node) => node.parentElement === document.body), true);
    assert.match(await label.innerText(), /Magnum ExperimentalNorthernBrewer.*5[,.]01/);
    assert.doesNotMatch(await label.innerText(), /Unsaved|ea3cc848/);
    const scrolls = await checkGeometry(label, true);
    if (requireScroll)
      assert.ok(scrolls, "The dialog text must be scrollable on the short viewport");
    for (const button of actions) {
      await checkGeometry(button);
      await button.click({ trial: true });
    }
  }
  for (const close of [
    () => cancel.click(),
    () => page.keyboard.press("Escape"),
    () => page.goBack(),
  ]) {
    await openConfirmation();
    await close();
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.dialog);
    await trigger.evaluate((button) => {
      if (button.getRootNode().activeElement !== button) throw Error("Delete did not regain focus");
    });
    assert.equal(await notes.inputValue(), "Unsaved deletion draft");
  }
  assert.equal(
    await page.evaluate(
      () => calls.filter(({ type }) => type === "brewery/hop_packages/delete").length,
    ),
    0,
  );
  if (width === 320 && language === "en") {
    await openConfirmation(true);
    await confirm.click();
    await dialog.waitFor({ state: "detached" });
    await editor.waitFor({ state: "detached" });
    await saved.waitFor({ state: "detached" });
    assert.deepEqual(
      await page.evaluate(() => calls.filter(({ type }) => type === "brewery/hop_packages/delete")),
      [
        {
          type: "brewery/hop_packages/delete",
          package_id: "ea3cc848-5505-474d-b01b-ec8f4b9965a1",
          expected_revision: 1,
        },
      ],
    );
  }
}

module.exports = { check, manage, coldPicker, deletion };
