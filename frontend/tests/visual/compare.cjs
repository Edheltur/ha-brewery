const assert = require("node:assert/strict");
const fs = require("node:fs");

const path = require("node:path");
const { isDeepStrictEqual, parseArgs } = require("node:util");
const { behavior, validateChecks } = require("./behavior.cjs");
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
  tablet: { language: "ru", dark: true, width: 768, size: 14 },
  "tablet-large": { language: "en", dark: true, width: 768, size: 28 },
  stress: { language: "ru", dark: false, width: 320, size: 28 },
  large: { language: "en", dark: true, width: 760, size: 28 },
};
const multiple = { type: "string", multiple: true };
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    behavior: { type: "boolean" },
    check: multiple,
    strict: multiple,
    report: multiple,
    "head-only": multiple,
    output: { type: "string" },
  },
});
const [base, head] = positionals;
const output = path.resolve(values.output || "dist/visual-comparison");
const selected = [];
const report = {
  base,
  head,
  selected,
  expectedPairs: 0,
  actualPairs: 0,
  pairs: [],
  headOnly: [],
  failures: [],
};
let fixtureInputs, ha;
function writeReport() {
  const file = path.join(output, "report.json");
  fs.writeFileSync(file + ".tmp", JSON.stringify(report));
  fs.renameSync(file + ".tmp", file);
  require("./report.cjs")(output, report);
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
  const measurements = await Promise.all(
    Object.entries(targets).map(async ([name, { selector, properties }]) => {
      const target = page.locator("brewery-card").locator(selector);
      const details = await target.evaluate((node, names) => {
        const rect = (box) => [box.x, box.y, box.width, box.height];
        const css = getComputedStyle(node);
        const border = node.getBoundingClientRect();
        const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        const lines = [];
        while (text.nextNode()) {
          if (!text.currentNode.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(text.currentNode);
          lines.push(...Array.from(range.getClientRects(), rect));
        }
        return {
          box: rect(border),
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
            return (
              (["clip", "hidden"].includes(css.overflowX) &&
                (x < border.left || x + width > border.right)) ||
              (["clip", "hidden"].includes(css.overflowY) &&
                (y < border.top || y + height > border.bottom))
            );
          }),
        };
      }, properties);
      return [name, details];
    }),
  );
  return Object.fromEntries(measurements);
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
    const result = { key, mode, status: "incomplete" };
    (mode === "head-only" ? report.headOnly : report.pairs).push(result);
    const sides = mode === "head-only" ? ["head"] : ["base", "head"];
    const images = [];
    for (const side of sides) {
      const index = side === "head" ? 1 : 0;
      const filename = prefix + "-" + side + ".png";
      const record = (result[side] = { sha: builds[index].sha, file: null });
      try {
        const { screenshot, ...details } = await capture(
          context,
          urls[index],
          builds[index],
          scenario,
          variant,
          filename,
          mode === "head-only",
        );
        Object.assign(record, details, { file: path.basename(filename) });
        images.push(screenshot);
      } catch (error) {
        // A capture can fail after writing its first PNG. Retain every available side.
        if (fs.existsSync(filename)) record.file = path.basename(filename);
        for (const saved of [result.base, result.head]) {
          if (!saved?.file) continue;
          const { frames } = await pixels(
            pixelPage,
            fs.readFileSync(path.join(output, saved.file)),
          );
          Object.assign(saved, frames[0]);
        }
        throw error;
      }
    }
    const geometryChanged =
      mode !== "head-only" && !isDeepStrictEqual(result.base.geometry, result.head.geometry);
    const { frames, total, png } = await pixels(pixelPage, images[0], images[1], geometryChanged);
    for (const side of sides) Object.assign(result[side], frames.shift());
    for (const side of sides) {
      assert.equal(result[side].sha, report[side]);
      assert.deepEqual(
        result[side].actual,
        { ...variant, zone: "Europe/Riga", dpr },
        side + " environment mismatch",
      );
    }
    if (mode === "head-only") {
      result.status = "HEAD only";
      return;
    }
    const a = result.base,
      b = result.head;
    result.changedPixels = total;
    result.geometryChanged = geometryChanged;
    result.reviewRequired = mode === "report";
    const different =
      total ||
      result.geometryChanged ||
      a.width !== b.width ||
      a.height !== b.height ||
      a.rgba256 !== b.rgba256;
    if (different) {
      result.diff = path.basename(prefix) + "-diff.png";
      fs.writeFileSync(path.join(output, result.diff), Buffer.from(png, "base64"));
      if (mode === "strict") report.failures.push(key + " Strict difference");
    } else {
      fs.unlinkSync(path.join(output, b.file));
      b.file = a.file;
    }
    result.status = different ? "different" : "equal";
    report.actualPairs++;
  } finally {
    await context.close();
  }
}

async function main() {
  try {
    validateChecks(values.check);
    assert.equal(positionals.length, 2, "Supply the full base and head SHAs");
    for (const mode of ["strict", "report", "head-only"]) {
      for (const key of values[mode] ?? []) {
        const [name, profile] = key.split("/");
        assert.ok(
          key === name + "/" + profile &&
            Object.hasOwn(scenarios, name) &&
            Object.hasOwn(profiles, profile),
          "Unknown state/profile: " + key,
        );

        selected.push({ key, mode, name, profile, variant: profiles[profile] });
      }
    }
    assert.ok(selected.length, "Select at least one state/profile");

    report.expectedPairs = selected.filter((item) => item.mode !== "head-only").length;
    const keys = new Set();
    for (const { key } of selected) {
      assert.ok(!keys.has(key), "Duplicate: " + key);
      keys.add(key);
    }
    writeReport();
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
          server: fileDigest(path.resolve(__dirname, "../fixtures/action-menus/serve.py")),
          runner: git("rev-parse", "HEAD").trim(),
        };

        report.builds = cards.map((card) => card.manifest);
        report.versions = {
          chromium: browser.version(),
          haFrontend: fs
            .readFileSync(
              path.resolve(__dirname, "../fixtures/action-menus/ha-frontend.txt"),
              "utf8",
            )
            .trim()
            .replace(/^home-assistant-frontend==/, ""),
        };
        if (values.behavior || values.check)
          report.behavior = await behavior(browser, right, inputs, values.check);
        const pixelPage = await browser.newPage();
        // WebCrypto requires a secure context. Serve an empty loopback document without card scripts.
        await pixelPage.route(right.url, (route) =>
          route.fulfill({ contentType: "text/html", body: "<title>Pixels</title>" }),
        );
        await pixelPage.goto(right.url);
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
      !isDeepStrictEqual(
        [...report.pairs, ...report.headOnly]
          .filter((r) => r.status !== "incomplete")
          .map((r) => [r.key, r.mode]),
        selected.map((r) => [r.key, r.mode]),
      )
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
