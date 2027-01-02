const assert = require("node:assert/strict");
const { test } = require("node:test");

const technology = require.resolve("./subjects/technology-headings.cjs");
const evidence = require.resolve("./evidence.cjs");
require(technology);
require(evidence);
require.cache[technology].exports = (page) => page.check();
require.cache[evidence].exports.observeResponses = (page) => async () => page.id;
const buttons = require.resolve("./action-menus/button-styles.cjs");
require(buttons);
require.cache[buttons].exports = async (_url, profile, withPage) => {
  assert.equal(profile.size, 14);
  const previous = await withPage({}, (page) => page.check().then(() => page.id));
  profile.size = 28;
  await withPage({}, async (page) => {
    assert.equal(profile.size, 28);
    assert.ok(page.id > previous);
    await page.check();
  });
};
const { behavior } = require("./behavior.cjs");

const card = { manifest: { sha: "candidate" }, url: "http://localhost/" };

function browserHarness(idle) {
  const started = [];
  const completed = [];
  const closed = [];
  let active = 0;
  let peak = 0;
  return {
    browser: {
      async newContext() {
        const id = started.length;
        started.push(id);
        peak = Math.max(peak, ++active);
        return {
          async newPage() {
            return {
              id,
              on() {},
              clock: { setFixedTime() {} },
              async check() {
                await idle(id);
                completed.push(id);
              },
            };
          },
          async close() {
            closed.push(id);
            active--;
          },
        };
      },
    },
    started,
    completed,
    closed,
    peak: () => peak,
  };
}

test("mixed plan keeps profile order with one or two active contexts", async () => {
  try {
    for (const slots of [1, 2]) {
      process.env.BREW_BEHAVIOR_PAGES = String(slots);
      const later = Promise.withResolvers();
      const harness = browserHarness((id) => {
        if (slots === 2 && id === 0) return later.promise;
        if (id === 1) setImmediate(later.resolve);
      });
      const expected = [0, 1, 2, 3, 4, 5, 6, 7];
      assert.deepEqual(
        await behavior(harness.browser, card, {}, ["technology-headings", "buttons"]),
        expected,
      );
      assert.deepEqual(harness.started, expected);
      assert.deepEqual(harness.closed.toSorted(), expected);
      assert.equal(harness.peak(), slots);
      if (slots === 2) assert.equal(harness.completed[0], 1);
    }
  } finally {
    delete process.env.BREW_BEHAVIOR_PAGES;
  }
});

test("profile failure stops dispatch, drains the second page and closes both contexts", async () => {
  process.env.BREW_BEHAVIOR_PAGES = "2";
  const bothStarted = Promise.withResolvers();
  const drain = Promise.withResolvers();
  const harness = browserHarness(async (id) => {
    if (id === 0) {
      await bothStarted.promise;
      throw new Error("directed failure");
    }
    bothStarted.resolve();
    await drain.promise;
  });
  const result = behavior(harness.browser, card, {}, ["technology-headings", "recipe"]);
  const rejected = assert.rejects(
    result,
    /candidate technology-headings profile 1.*directed failure/,
  );
  try {
    await new Promise(setImmediate);
    assert.deepEqual(harness.started, [0, 1]);
    assert.deepEqual(harness.closed, [0]);
    assert.deepEqual(harness.completed, []);
  } finally {
    drain.resolve();
    delete process.env.BREW_BEHAVIOR_PAGES;
  }
  await rejected;
  assert.deepEqual(harness.started, [0, 1]);
  assert.deepEqual(harness.closed, [0, 1]);
  assert.deepEqual(harness.completed, [1]);
});
