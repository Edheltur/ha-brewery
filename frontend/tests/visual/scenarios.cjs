const assert = require("node:assert/strict");

const execute = "brewery/brews/execute";
const track = ".sparge-track";
const neighbor = ".sparge-line > span.sparge-secondary";
const labels = {
  en: { open: "Open brew" },
  ru: { open: "Открыть варку" },
};

async function sparge(page, url, language, dark) {
  const params = new URLSearchParams({
    brew: "",
    spargeProgress: "",
    lang: language,
    visualEvidence: "",
  });
  if (dark) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".batches ha-list-item-button").click();
  await card.getByText(labels[language].open, { exact: true }).click();
  await card.locator(track).waitFor();
  const add = card.locator(".sparge-command ha-button").first().getByRole("button");
  await add.waitFor();
  return { card, add, progress: card.locator(track) };
}

async function activeFocus(page) {
  const session = await page.context().newCDPSession(page);
  return async function focus() {
    const { result } = await session.send("Runtime.evaluate", {
      expression: `(() => {
        let focused = document.activeElement;
        while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
        return focused;
      })()`,
    });
    try {
      const {
        nodes: [node],
      } = await session.send("Accessibility.getPartialAXTree", {
        objectId: result.objectId,
        fetchRelatives: false,
      });
      const { result: details } = await session.send("Runtime.callFunctionOn", {
        objectId: result.objectId,
        returnByValue: true,
        functionDeclaration: `function () {
          const box = this.getBoundingClientRect();
          return { tag: this.localName, visible: box.width > 0 && box.height > 0 &&
            this.checkVisibility({ checkVisibilityCSS: true }), disabled: !!this.disabled ||
            this.getAttribute("aria-disabled") === "true" };
        }`,
      });
      return {
        role: node?.role?.value,
        name: node?.name?.value,
        ...details.value,
        nodeId: node?.backendDOMNodeId,
      };
    } finally {
      await session.send("Runtime.releaseObject", { objectId: result.objectId });
    }
  };
}

async function tabSequence(page, action, focus, neighborKey) {
  await action.focus();
  const start = await focus();
  assert.equal(start.role, "button");
  assert.ok(
    start.name && start.visible && !start.disabled,
    "Initial keyboard target is unavailable",
  );
  await page.keyboard.press("Tab");
  const next = await focus();
  assert.notDeepEqual(next, start, "Tab did not move to a different target");
  assert.ok(next.visible && !next.disabled, "Tab target is unavailable");
  assert.equal(next.role, "button");
  assert.equal(next.name, await page.evaluate((key) => fixture.message(key), neighborKey));
  await page.keyboard.press("Shift+Tab");
  const back = await focus();
  assert.deepEqual(back, start, "Shift+Tab did not return to the initial target");
}

async function callsSince(page, from) {
  // Retain every fixture WS type, including subscriptions. Only the traffic
  // before the measured keyboard/action sequence is excluded.
  return page.evaluate((offset) => window.calls.slice(offset), from);
}

async function spargeBehavior(page, { card, add, progress }) {
  const { command, progressName, failure } = await page.evaluate(() => ({
    command: fixture
      .message("brew.messages.volume_at_reference")
      .replace(
        "{volume}",
        fixture.message("brew.actions.add_sparge_portion").replace("{amount}", "2 л"),
      )
      .replace("{temperature}", "80 °C"),
    progressName: fixture.message("brew.fields.sparge_water_added"),
    failure: fixture.message("ui.catalog.request_failed"),
  }));
  const from = await page.evaluate(() => window.calls.length);
  const spinner = card.locator(".sparge-command ha-spinner");
  const button = card.locator(".sparge-command ha-button").first();
  const error = card.locator('ha-alert[alert-type="error"]');
  const focus = await activeFocus(page);
  const phase = async (name, value, pending = false) => {
    const first = await focus();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const target = await focus();
    assert.deepEqual(target, first, `Focus did not settle in ${name}`);
    if (name !== "initial" && (!target.visible || target.tag === "body" || target.role === "none"))
      console.log("Known focus loss after sparge submission", name);
    assert.equal(
      await progress
        .and(card.getByRole("progressbar", { name: progressName, exact: true }))
        .count(),
      1,
      "Missing progress name",
    );
    assert.equal(await progress.getAttribute("aria-valuenow"), value, name);
    assert.equal(await button.getAttribute("aria-busy"), String(pending), name);
    assert.equal(
      await button.getByRole("button", { name: command, exact: true, disabled: pending }).count(),
      1,
      "Wrong sparge command name or availability: " + name,
    );
    assert.equal(await error.count(), Number(name === "refused"), name);
    if (name === "refused") {
      const alert = error.and(card.getByRole("alert"));
      assert.ok(await alert.isVisible());
      assert.ok((await alert.ariaSnapshot()).includes(failure), "Missing accessible refusal");
    }
  };
  await phase("initial", "2");
  await tabSequence(page, add, focus, "brew.actions.other_sparge_portion");
  const submit = async (value) => {
    await add.press("Enter");
    await spinner.waitFor();
    await phase("pending", value, true);
  };
  const settle = async (method, name, value) => {
    await page.evaluate((key) => window.fixture[key](), method);
    await spinner.waitFor({ state: "detached" });
    await phase(name, value);
  };
  await submit("2");
  await settle("refuse", "refused", "2");
  await submit("2");
  await settle("settle", "confirmed", "4");
  await submit("4");
  await page.evaluate(() => {
    window.fixture.publishSparge(3);
    window.fixture.publishSparge(2);
  });
  await page.waitForFunction(() => {
    const card = document.querySelector("brewery-card");
    return card.shadowRoot.querySelector(".sparge-track")?.getAttribute("aria-valuenow") === "2";
  });
  await phase("updated-while-pending", "2", true);
  await settle("settle", "late", "2");
  const calls = await callsSince(page, from);
  const expected = [5, 5, 6].map((expected_revision) => ({
    type: execute,
    batch_id: "batch-1",
    expected_revision,
    action: "add_sparge_water",
  }));
  assert.deepEqual(calls, expected, "Unexpected WS command trace");
}

async function recipe(page, url, language, dark) {
  const params = new URLSearchParams({ lang: language, visualEvidence: "" });
  if (dark) params.set("dark", "");
  await page.goto(new URL("?" + params, url).href);
  const card = page.locator("brewery-card");
  await card.locator(".recipes .recipe-row").click();
  const action = card.getByRole("button", {
    name: language === "ru" ? "Запланировать партию" : "Plan a batch",
    exact: true,
  });
  await action.waitFor();
  return { card, action };
}

module.exports = {
  "extract-planning": require("./extract-planning.cjs"),
  "mead-planning": require("./mead-planning.cjs"),
  "priming-editor": require("./priming-editor.cjs"),
  "forced-co2": require("./forced-co2.cjs"),
  "spunding-editor": require("./spunding-editor.cjs"),
  "spunding-gravity": require("./spunding-gravity.cjs"),
  "hop-range": require("./hop-range.cjs"),
  "non-grain-transfer": require("./non-grain-report.cjs")("transfer"),
  "non-grain-transfer-missing": require("./non-grain-report.cjs")("transfer-missing"),
  "non-grain-heat": require("./non-grain-report.cjs")("heat"),
  "non-grain-split": require("./non-grain-report.cjs")("split"),
  "report-hops": require("./report-hops.cjs"),
  "brew-hop-refinement": require("./brew-hop-refinement.cjs"),
  "report-refinement": require("./report-hops.cjs").refinement,
  "report-calendar": require("./report-hops.cjs").calendar,
  ...require("./spacing-scenarios.cjs"),
  empty: {
    async open(page, url, language, dark) {
      const params = new URLSearchParams({
        lang: language,
        empty: "",
        buttonStyles: "",
        visualEvidence: "",
      });
      if (dark) params.set("dark", "");
      await page.goto(new URL("?" + params, url).href);
      const card = page.locator("brewery-card");
      await card.locator(".catalog-import-action").waitFor();
      return { card };
    },
    targets: {
      importButton: { selector: ".catalog-import-action", properties: ["height"] },
      content: { selector: ".catalog-empty .content", properties: ["gap"] },
    },
  },
  recipe: {
    open: recipe,
    async behavior(page, { action }) {
      const from = await page.evaluate(() => window.calls.length);
      await tabSequence(page, action, await activeFocus(page), "brew.messages.more_actions");
      assert.deepEqual(await callsSince(page, from), [], "Unexpected WS command trace");
    },
    targets: {
      primary: {
        selector: ".planning-actions > ha-button[appearance=filled]",
        properties: ["padding", "color", "background-color"],
      },
      block: { selector: ".planning-actions", properties: ["gap"] },
    },
  },
  "recipe-water-overview": {
    async open(page, url, language, dark) {
      const { card } = await recipe(page, url, language, dark);
      return {
        card,
        async check() {
          const section = card.locator(".recipe-water");
          const overview = section.locator(".profile-overview");
          assert.deepEqual(await overview.locator("dd").allTextContents(), [
            "55",
            "—",
            "—",
            "—",
            "—",
            "—",
          ]);
          assert.equal(await section.locator("form").count(), 0);
          assert.equal(await section.locator("ha-icon-button").count(), 1);
          assert.ok(await section.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
        },
      };
    },
    targets: {
      overview: { selector: ".recipe-water .profile-overview", properties: ["width"] },
      readings: { selector: ".recipe-water dl", properties: ["grid-template-columns", "gap"] },
    },
  },
  sparge: {
    open: sparge,
    peers: [["track", "neighbor"]],
    behavior: spargeBehavior,
    targets: {
      track: {
        selector: track,
        properties: ["border-radius", "background-color", "padding-inline-start"],
      },
      neighbor: { selector: neighbor, properties: ["color", "transform"] },
      readout: { selector: ".sparge-total strong", properties: ["color"] },
      block: { selector: ".sparge-progress", properties: ["color"] },
    },
  },
};
