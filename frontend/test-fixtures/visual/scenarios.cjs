const assert = require("node:assert/strict");

const execute = "brewery/brews/execute";
const track = ".sparge-track";
const neighbor = ".sparge-line > span.sparge-secondary";
const labels = {
  en: { open: "Open brew" },
  ru: { open: "Открыть варку" },
};

async function sparge(page, url, language, dark) {
  const params = new URLSearchParams({ brew: "", spargeProgress: "", lang: language });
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

async function spargeBehavior(page, { card, add, progress }) {
  const trace = [];
  const spinner = card.locator(".sparge-command ha-spinner");
  const read = () => progress.getAttribute("aria-valuenow");
  await add.focus();
  const session = await page.context().newCDPSession(page);
  async function focus() {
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
      return { role: node?.role?.value, name: node?.name?.value };
    } finally {
      await session.send("Runtime.releaseObject", { objectId: result.objectId });
    }
  }
  const start = await focus();
  assert.equal(start.role, "button");
  assert.ok(start.name);
  await page.keyboard.press("Tab");
  trace.push(await focus());
  await page.keyboard.press("Shift+Tab");
  assert.deepEqual(await focus(), start);
  trace.push(start);
  const submit = async () => {
    await add.press("Enter");
    await spinner.waitFor();
    trace.push(await read(), await add.isDisabled());
  };
  const settle = async (method, value) => {
    await page.evaluate((name) => window.fixture[name](), method);
    await spinner.waitFor({ state: "detached" });
    assert.equal(await read(), value);
    trace.push(value, await focus());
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
  await settle("settle", "2");
  const calls = await page.evaluate(
    (type) => window.calls.filter((call) => call.type === type),
    execute,
  );
  assert.deepEqual(
    calls,
    [5, 5, 6].map((expected_revision) => ({
      type: execute,
      batch_id: "batch-1",
      expected_revision,
      action: "add_sparge_water",
    })),
  );
  return { trace, calls };
}

async function recipe(page, url, language, dark) {
  const params = new URLSearchParams({ lang: language });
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
  recipe: {
    open: recipe,
    async behavior(page, { action }) {
      await action.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      assert.ok(await action.evaluate((node) => node.getRootNode().activeElement === node));
      return page.evaluate(() => window.calls);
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
