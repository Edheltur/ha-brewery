const assert = require("node:assert/strict");
const { launch } = require("@ha-brewery/visual-tools");

const url = process.env.BREW_ACTIONS_URL || "http://127.0.0.1:4182/";

async function check(browser, reducedMotion) {
  const page = await browser.newPage({ reducedMotion });
  try {
    await page.goto(new URL("?brew&spargeProgress", url).href);
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").click();
    await card.locator("#batch-tab-technology").click();
    const openBrew = card.getByText("Open brew", { exact: true });
    await openBrew.click();
    const progress = card.getByRole("progressbar", { name: "Sparge water added" });
    const add = card.locator(".commands ha-button", { hasText: "Add 2 L" });
    await progress.waitFor();
    assert.deepEqual(await card.locator(".sparge-progress dt").allTextContents(), [
      "Added",
      "Remaining",
    ]);
    const read = () =>
      progress.evaluate((track) => {
        const section = track.closest(".sparge-progress");
        const fill = track.firstElementChild;
        const style = getComputedStyle(fill);
        const ratio = new DOMMatrixReadOnly(style.transform).a;
        const animations = section.getAnimations({ subtree: true });
        return {
          ratio,
          value: Number(track.getAttribute("aria-valuenow")),
          total: section.querySelector(".sparge-total").textContent,
          remaining: section.querySelector(".sparge-remaining dd").textContent,
          animations: animations.length,
        };
      });
    const checkIdle = async (value) => {
      const { ratio, ...metrics } = await read();
      // Chromium serializes computed transform coefficients with limited precision.
      assert.ok(Math.abs(ratio - value / 15) < 1e-6);
      assert.deepEqual(metrics, {
        value,
        total: `${value}/ 15 L`,
        remaining: `${15 - value} L`,
        animations: 0,
      });
    };
    const checkChange = async (before, after, update) => {
      await progress.evaluate((track) => {
        // Inspect the CSS transition at its midpoint while reading the new numbers.
        const fill = track.firstElementChild;
        window.spargeTransition = null;
        const observer = new MutationObserver(() => {
          observer.disconnect();
          const style = getComputedStyle(fill);
          const easing = style.transitionTimingFunction;
          const animations = track.closest(".sparge-progress").getAnimations({ subtree: true });
          const [animation] = animations;
          if (animation) {
            animation.pause();
            animation.currentTime = 125;
          }
          window.spargeTransition = {
            easing,
            count: animations.length,
            property: animation?.transitionProperty,
            duration: animation?.effect.getTiming().duration,
            ratio: new DOMMatrixReadOnly(getComputedStyle(fill).transform).a,
          };
        });
        observer.observe(fill, { attributes: true, attributeFilter: ["style"] });
      });
      await update();
      const transition = await (
        await page.waitForFunction(() => window.spargeTransition)
      ).jsonValue();
      if (reducedMotion === "reduce") {
        assert.equal(transition.count, 0);
        assert.ok(Math.abs(transition.ratio - after / 15) < 1e-6);
      } else {
        assert.equal(transition.count, 1);
        assert.equal(transition.property, "transform");
        assert.equal(transition.duration, 250);
        assert.equal(transition.easing, "ease-out");
        assert.ok(transition.ratio > Math.min(before, after) / 15);
        assert.ok(transition.ratio < Math.max(before, after) / 15);
      }
      const numbers = await read();
      assert.equal(numbers.value, after);
      assert.equal(numbers.total, `${after}/ 15 L`);
      assert.equal(numbers.remaining, `${15 - after} L`);
      await progress.evaluate((track) => track.firstElementChild.getAnimations()[0]?.finish());
      await checkIdle(after);
    };
    const submit = async () => {
      await add.getByRole("button").click();
      await add.locator("ha-spinner").waitFor();
    };
    const settled = () => add.locator("ha-spinner").waitFor({ state: "detached" });

    await checkIdle(2);
    await submit();
    await checkIdle(2);
    await checkChange(2, 4, () => page.evaluate(() => window.fixture.settle()));
    await settled();

    await submit();
    await page.evaluate(() => window.fixture.refuse());
    await settled();
    await checkIdle(4);

    await submit();
    // The subscription supplies snapshots after a correction and a deletion in another client.
    await checkChange(4, 3, () => page.evaluate(() => window.fixture.publishSparge(3)));
    await checkChange(3, 2, () => page.evaluate(() => window.fixture.publishSparge(2)));
    await page.evaluate(() => window.fixture.settle());
    await settled();
    await checkIdle(2);
    assert.deepEqual(
      await page.evaluate(() =>
        window.calls.filter((call) => call.type === "brewery/brews/execute"),
      ),
      [5, 6, 6].map((expected_revision) => ({
        type: "brewery/brews/execute",
        batch_id: "batch-1",
        expected_revision,
        action: "add_sparge_water",
      })),
    );
    await checkChange(2, 0, () => page.evaluate(() => window.fixture.publishSparge(0)));
    await checkChange(0, 15, () => page.evaluate(() => window.fixture.publishSparge(15)));
    await card
      .locator(".navigation")
      .getByRole("button", { name: "Return to batch", exact: true })
      .click();
    await openBrew.click();
    await checkIdle(15);
    console.log(`Sparge progress passed (${reducedMotion})`);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await launch([]);
  try {
    for (const motion of ["no-preference", "reduce"]) await check(browser, motion);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
