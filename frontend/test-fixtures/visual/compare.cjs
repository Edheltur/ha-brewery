const assert = require("node:assert/strict");
const fs = require("node:fs");

const path = require("node:path");
const { isDeepStrictEqual, parseArgs } = require("node:util");
const { behavior } = require("./behavior.cjs");
const { git, pixels } = require("@ha-brewery/visual-tools");
const { withCards } = require("./fixture.cjs");
const { observeResponses, fileDigest, haTokens } = require("./evidence.cjs");
const scenarios = require("./scenarios.cjs");

const dpr = 2;

const profiles = {
  mobile: { language: "ru", dark: true, width: 360, size: 14 },
  wide: { language: "ru", dark: true, width: 760, size: 14 },
  compact: { language: "en", dark: false, width: 320, size: 14 },
  light: { language: "en", dark: false, width: 760, size: 14 },
  stress: { language: "ru", dark: false, width: 320, size: 28 },
  large: { language: "en", dark: true, width: 760, size: 28 },
};
const multiple = { type: "string", multiple: true };
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    behavior: { type: "boolean" },
    strict: multiple,
    report: multiple,
    "head-only": multiple,
    output: { type: "string" },
  },
});
const [base, head] = positionals;
const output = path.resolve(values.output || "dist/visual-comparison");
const selected = [];
for (const mode of ["strict", "report", "head-only"]) {
  for (const key of values[mode] ?? []) {
    const [name, profile] = key.split("/");
    assert.ok(
      key === name + "/" + profile &&
        Object.hasOwn(scenarios, name) &&
        Object.hasOwn(profiles, profile),
      "Unknown state/profile: " + key,
    );
    assert.ok(!selected.some((item) => item.key === key), "Duplicate: " + key);
    selected.push({ key, mode, name, profile, variant: profiles[profile] });
  }
}
assert.ok(selected.length, "Select at least one state/profile");
const report = {
  base,
  head,
  selected,
  expectedPairs: selected.filter((item) => item.mode !== "head-only").length,
  actualPairs: 0,
  pairs: [],
  headOnly: [],
  failures: [],
};
let fixtureInputs, ha;
function writeReport() {
  const file = path.join(output, "report.json");
  fs.writeFileSync(file + ".tmp", JSON.stringify(report, null, 2));
  fs.renameSync(file + ".tmp", file);
}

async function waitForIcons(page) {
  await page.waitForFunction(() => {
    const card = document.querySelector("brewery-card");
    function ready(root) {
      for (const icon of root.querySelectorAll('ha-icon[icon^="mdi:"]')) {
        const { width, height } = icon.getBoundingClientRect();
        if (
          width &&
          height &&
          getComputedStyle(icon).visibility === "visible" &&
          !icon.shadowRoot?.querySelector("ha-svg-icon")?.path
        )
          return false;
      }
      return [...root.querySelectorAll("*")].every(
        (element) => !element.shadowRoot || ready(element.shadowRoot),
      );
    }
    return card?.shadowRoot && ready(card.shadowRoot);
  });
}

async function measure(page, targets) {
  const details = {};
  for (const [name, { selector, properties }] of Object.entries(targets)) {
    const target = page.locator("brewery-card").locator(selector);
    details[name] = await target.evaluate((node, names) => {
      const rect = (box) => [box.x, box.y, box.width, box.height];
      const css = getComputedStyle(node);
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const lines = [];
      while (text.nextNode()) {
        if (!text.currentNode.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(text.currentNode);
        lines.push(...Array.from(range.getClientRects(), rect));
      }
      return {
        box: rect(node.getBoundingClientRect()),
        styles: Object.fromEntries(names.map((name) => [name, css.getPropertyValue(name)])),
        scroll: [
          node.clientWidth,
          node.scrollWidth,
          node.clientHeight,
          node.scrollHeight,
          node.scrollLeft,
          node.scrollTop,
        ],
        overflow: [css.overflowX, css.overflowY],
        lines,
        clippedLines: lines.filter(([x, y, width, height]) => {
          // A scroll container may deliberately show only its current viewport.
          const border = node.getBoundingClientRect();
          return (
            (["clip", "hidden"].includes(css.overflowX) &&
              (x < border.left || x + width > border.right)) ||
            (["clip", "hidden"].includes(css.overflowY) &&
              (y < border.top || y + height > border.bottom))
          );
        }),
      };
    }, properties);
  }
  return details;
}

function overlaps(geometry, peers) {
  return peers.filter(([first, second]) => {
    const [left, top, width, height] = geometry[first].box;
    const [otherLeft, otherTop, otherWidth, otherHeight] = geometry[second].box;
    return (
      left < otherLeft + otherWidth &&
      otherLeft < left + width &&
      top < otherTop + otherHeight &&
      otherTop < top + height
    );
  });
}

async function capture(context, url, build, scenario, variant, filename, headOnly) {
  const { width, language, dark, size } = variant;
  const page = await context.newPage();
  const received = observeResponses(page, url, build, fixtureInputs, language);
  await page.setViewportSize({ width: width + 24, height: 1100 });
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const state = await scenario.open(page, url, language, dark);
    const { card } = state;
    await page.addStyleTag({ content: ha.css });
    await card.evaluate((node, font) => {
      document.documentElement.style.fontSize = `${font}px`;
      node.style.fontSize = `${font}px`;
      node.style.setProperty("--ha-font-size-m", `${font}px`);
    }, size);
    await waitForIcons(page);
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => document.fonts.status === "loaded");
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      document.body.tabIndex = -1;
      document.body.focus({ preventScroll: true });
    });
    let stable = 0;
    let previous;
    for (let frame = 0; frame < 60 && stable < 4; frame++) {
      await page.waitForFunction(async () => {
        await new Promise(requestAnimationFrame);
        return true;
      });
      const next = await measure(page, scenario.targets);
      stable = JSON.stringify(next) === JSON.stringify(previous) ? stable + 1 : 0;
      previous = next;
    }
    assert.equal(stable, 4, "Unstable geometry");
    const options = {
      animations: "disabled",
      caret: "hide",
      fullPage: true,
    };
    const screenshot = await page.screenshot({ ...options, path: filename });
    assert.ok(screenshot.equals(await page.screenshot(options)), "Unstable screenshot");
    assert.deepEqual(
      await measure(page, scenario.targets),
      previous,
      "Geometry changed during screenshot",
    );
    const actual = await card.evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      ...window.fixture.environment(),
      size: parseFloat(getComputedStyle(node).fontSize),
      dpr: devicePixelRatio,
    }));

    if (headOnly) {
      assert.equal(typeof state.check, "function", "New state needs absolute HEAD assertions");
      await state.check(card);
    }
    assert.deepEqual(errors, [], "Card errors");
    return {
      actual,
      overlaps: overlaps(previous, scenario.peers ?? []),
      geometry: previous,
      screenshot,
      http: await received(),
    };
  } finally {
    await page.close();
  }
}
async function compare(browser, pixelPage, urls, builds, { key, name, mode, variant }) {
  const scenario = scenarios[name];
  const context = await browser.newContext({
    deviceScaleFactor: dpr,
    locale: variant.language,
    timezoneId: "Europe/Riga",
  });
  try {
    await context.clock.setFixedTime(new Date("2026-10-25T02:05:00Z"));
    const prefix = path.join(output, key.replace("/", "-"));
    const result = { key, mode };
    const images = [];
    for (const index of mode === "head-only" ? [1] : [0, 1]) {
      const side = index ? "head" : "base";
      const { screenshot, ...details } = await capture(
        context,
        urls[index],
        builds[index],
        scenario,
        variant,
        prefix + "-" + side + ".png",
        mode === "head-only",
      );
      result[side] = details;
      images.push(screenshot);
    }
    if (mode === "head-only") report.headOnly.push(result);
    else report.pairs.push(result);
    for (const side of mode === "head-only" ? ["head"] : ["base", "head"]) {
      assert.deepEqual(
        result[side].actual,
        { ...variant, zone: "Europe/Riga", dpr },
        side + " environment mismatch",
      );
    }
    if (mode === "head-only") return;
    const { total, png } = await pixels(pixelPage, ...images);
    fs.writeFileSync(prefix + "-diff.png", Buffer.from(png, "base64"));
    result.changedPixels = total;
    result.geometryChanged = !isDeepStrictEqual(result.base.geometry, result.head.geometry);
    result.reviewRequired = mode === "report";
    report.actualPairs++;
    if (mode === "strict" && (total || result.geometryChanged))
      report.failures.push(key + " Strict difference");
  } finally {
    await context.close();
  }
}

async function main() {
  try {
    assert.equal(positionals.length, 2, "Supply the full base and head SHAs");
    await withCards(
      report.expectedPairs ? [base, head] : [head],
      async (browser, cards, inputs) => {
        fixtureInputs = inputs;
        const right = cards.at(-1);
        const urls = [cards[0].url, right.url];
        const builds = [cards[0].manifest, right.manifest];
        ha = haTokens(process.env.BREW_HA_FRONTEND);
        report.ha = { file: ha.file, sha256: ha.sha256 };
        report.fixture = {
          inputs: fixtureInputs,
          server: fileDigest(path.resolve(__dirname, "../action-menus/serve.py")),
          runner: git("rev-parse", "HEAD").trim(),
        };

        report.builds = cards.map((card) => card.manifest);
        report.versions = { chromium: browser.version(), haFrontend: "20261028.4" };
        if (values.behavior) report.behavior = await behavior(browser, right, inputs);
        const pixelPage = await browser.newPage();
        for (const item of selected) {
          try {
            await compare(browser, pixelPage, urls, builds, item);
          } catch (error) {
            report.failures.push(item.key + " " + error.stack);
          }
          writeReport();
        }
      },
    );
  } catch (error) {
    report.failures.push(error.stack);
  } finally {
    if (
      report.actualPairs !== report.expectedPairs ||
      report.actualPairs + report.headOnly.length !== selected.length
    )
      report.failures.push("Missing screenshot pairs or HEAD states");
    report.completed = true;
    writeReport();
    console.log(report.actualPairs + "/" + report.expectedPairs, "pairs", report.failures, output);
    if (report.failures.length) process.exitCode = 1;
  }
}
fs.mkdirSync(output, { recursive: true });
assert.equal(fs.readdirSync(output).length, 0, "Output directory must be empty");
writeReport();
main();
