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

async function tabSequence(page, action, focus) {
  await action.focus();
  const start = await focus();
  assert.equal(start.role, "button");
  assert.ok(start.name && start.visible, "Initial keyboard target is unavailable");
  await page.keyboard.press("Tab");
  const next = await focus();
  assert.notDeepEqual(next, start, "Tab did not move to a different target");
  assert.ok(next.visible && next.tag !== "body", "Tab lost keyboard focus");
  await page.keyboard.press("Shift+Tab");
  const back = await focus();
  assert.deepEqual(back, start, "Shift+Tab did not return to the initial target");
  return [
    { key: "focus", target: start },
    { key: "Tab", target: next },
    { key: "Shift+Tab", target: back },
  ];
}

async function callsSince(page, from) {
  // Retain every fixture WS type, including subscriptions. Only the traffic
  // before the measured keyboard/action sequence is excluded.
  return page.evaluate((offset) => window.calls.slice(offset), from);
}

async function spargeBehavior(page, { card, add, progress }) {
  const trace = [];
  const from = await page.evaluate(() => window.calls.length);
  const spinner = card.locator(".sparge-command ha-spinner");
  const read = () => progress.getAttribute("aria-valuenow");
  await add.focus();
  const focus = await activeFocus(page);
  trace.push(...(await tabSequence(page, add, focus)));
  const phase = async (name) => {
    const first = await focus();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const target = await focus();
    assert.deepEqual(target, first, `Focus did not settle in ${name}`);
    trace.push({
      phase: name,
      target,
      focusLost: !target.visible || target.tag === "body" || target.role === "none",
      progress: await progress.ariaSnapshot(),
      value: await read(),
      command: await add.ariaSnapshot(),
      busy: await card.locator(".sparge-command ha-button").first().getAttribute("aria-busy"),
      alert: await card.locator('ha-alert[alert-type="error"]').count(),
    });
  };
  const submit = async () => {
    await add.press("Enter");
    await spinner.waitFor();
    await phase("pending");
  };
  const settle = async (method, value) => {
    await page.evaluate((name) => window.fixture[name](), method);
    await spinner.waitFor({ state: "detached" });
    assert.equal(await read(), value);
    await phase(method === "refuse" ? "refused" : value === "4" ? "confirmed" : "late");
  };
  await submit();
  await settle("refuse", "2");
  const error = card.locator('ha-alert[alert-type="error"]');
  await error.waitFor();
  trace.push(await error.ariaSnapshot());
  await submit();
  await settle("settle", "4");
  await error.waitFor({ state: "detached" });
  await submit();
  await page.evaluate(() => {
    window.fixture.publishSparge(3);
    window.fixture.publishSparge(2);
  });
  await page.waitForFunction(() => {
    const card = document.querySelector("brewery-card");
    return card.shadowRoot.querySelector(".sparge-track")?.getAttribute("aria-valuenow") === "2";
  });
  await phase("updated-while-pending");
  await settle("settle", "2");
  const calls = await callsSince(page, from);
  const expected = [5, 5, 6].map((expected_revision) => ({
    type: execute,
    batch_id: "batch-1",
    expected_revision,
    action: "add_sparge_water",
  }));
  return {
    trace,
    calls,
    expected,
  };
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
      const trace = await tabSequence(page, action, await activeFocus(page));
      const calls = await callsSince(page, from);
      return {
        trace,
        calls,
        expected: [],
      };
    },
    targets: {
      primary: {
        selector: ".planning-actions > ha-button[appearance=filled]",
        properties: ["padding", "color", "background-color"],
      },
      block: { selector: ".planning-actions", properties: ["gap"] },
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
