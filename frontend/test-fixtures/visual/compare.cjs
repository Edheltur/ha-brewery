const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isDeepStrictEqual, parseArgs } = require("node:util");
const { chromium } = require(process.env.BREW_PLAYWRIGHT || "playwright");
const { audit, git, mechanical } = require("./semantics.cjs");
const { buildEvidence, observeResponses, fileDigest, haTokens } = require("./evidence.cjs");
const scenarios = require("./scenarios.cjs");

const dpr = 2;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    scenario: { type: "string", multiple: true },
    output: { type: "string" },
    plan: { type: "string" },
    "fail-fast": { type: "boolean" },
  },
});
const [base, head] = positionals;
const output = path.resolve(values.output || "dist/visual-comparison");
const plan = values.plan ? JSON.parse(fs.readFileSync(values.plan, "utf8")) : {};
const names = values.scenario || Object.keys(scenarios);
const variants = [320, 360, 760].flatMap((width) =>
  ["ru", "en"].flatMap((language) =>
    [false, true].flatMap((dark) => [14, 28].map((size) => ({ width, language, dark, size }))),
  ),
);
const report = {
  base,
  head,
  expectedPairs: names.length * variants.length,
  actualPairs: 0,
  pairs: [],
  failures: [],
};

function writeReport() {
  const file = path.join(output, "report.json");
  fs.writeFileSync(file + ".tmp", JSON.stringify(report, null, 2));
  fs.renameSync(file + ".tmp", file);
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function build(sha, work) {
  const checkout = path.join(work, sha);
  fs.mkdirSync(checkout);
  const archive = path.join(work, sha + ".tar");
  git("archive", "--output", archive, sha);
  run("tar", ["-xf", archive, "-C", checkout]);
  fs.unlinkSync(archive);
  if (process.env.BREW_VISUAL_NODE_MODULES) {
    // Reuse a prepared installation only if the lockfile is identical.
    assert.deepEqual(
      fs.readFileSync(path.join(checkout, "package-lock.json")),
      fs.readFileSync("package-lock.json"),
    );
    fs.symlinkSync(
      path.resolve(process.env.BREW_VISUAL_NODE_MODULES),
      path.join(checkout, "node_modules"),
    );
  } else {
    run("npm", ["ci", "--ignore-scripts"], checkout);
  }
  run(
    "npm",
    [
      "exec",
      "--no",
      "--",
      "vite",
      "build",
      "--logLevel",
      "warn",
      "--config",
      "frontend/vite.config.ts",
    ],
    checkout,
  );
  return path.join(checkout, "dist/card");
}

async function serve(card, servers) {
  const frontend = process.env.BREW_HA_FRONTEND;
  assert.ok(frontend, "Set BREW_HA_FRONTEND to the installed hass_frontend directory");
  const child = spawn(
    "python",
    [
      path.join(__dirname, "../action-menus/serve.py"),
      path.resolve(frontend),
      "--card",
      card,
      "--port",
      "0",
      "--numeric-rows",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  servers.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(Error(`Fixture server startup timed out: ${stderr}`)),
      7500,
    );
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timeout);
      reject(Error(`Fixture server exited (${code}): ${stderr}`));
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("\n")) {
        clearTimeout(timeout);
        resolve(Number(stdout.trim()));
      }
    });
  });
  assert.ok(Number.isInteger(port) && port > 0, "Invalid fixture server port");
  return `http://127.0.0.1:${port}/`;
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

async function probe(card, bindings) {
  const results = [];
  for (const { selector, roles } of bindings) {
    const consumer = card.locator(selector);
    const entries = Object.entries(roles);
    const read = () =>
      consumer.evaluate(
        (node, properties) =>
          properties.map((name) => getComputedStyle(node).getPropertyValue(name)),
        entries.map(([name]) => name),
      );
    const set = (token, value) =>
      card.evaluate((node, [name, next]) => node.style.setProperty(name, next), [token, value]);
    const original = await card.evaluate((node) => node.getAttribute("style"));
    try {
      for (const [, { token, initial }] of entries) await set(token, initial);
      const initial = await read();
      assert.deepEqual(
        initial,
        entries.map(([, item]) => item.initialComputed ?? item.initial),
      );
      for (const [index, [, { token, changed, changedComputed }]] of entries.entries()) {
        await set(token, changed);
        const actual = await read();
        const expected = initial.with(index, changedComputed ?? changed);
        results.push({ selector, token, expected, actual });
        await set(token, entries[index][1].initial);
      }
    } finally {
      await card.evaluate((node, style) => {
        if (style === null) node.removeAttribute("style");
        else node.setAttribute("style", style);
      }, original);
    }
  }
  return results;
}

async function capture(
  context,
  url,
  build,
  scenario,
  variant,
  bindings,
  filename,
  changes,
  assessment,
) {
  const { width, language, dark, size } = variant;
  const page = await context.newPage();
  const received = observeResponses(page, url, build, fixtureInputs, language);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await page.setViewportSize({ width: width + 24, height: 1100 });
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const state = await scenario.open(page, url, language, dark);
    const { card } = state;
    if (assessment) {
      await page.evaluate(
        (tokens) => {
          for (const sheet of document.styleSheets) {
            for (const rule of sheet.cssRules) {
              if (rule.selectorText === "body" || rule.selectorText === "body.dark") {
                for (const token of tokens) rule.style.removeProperty(token);
              }
            }
          }
        },
        Object.keys(ha.registry).filter((token) => /^--ha-(?:space|border-radius)-/.test(token)),
      );
      await page.addStyleTag({ content: ha.css });
    }
    await card.evaluate((node, font) => {
      document.documentElement.style.fontSize = `${font}px`;
      node.style.fontSize = `${font}px`;
      node.style.setProperty("--ha-font-size-m", `${font}px`);
    }, size);
    const actual = await card.evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      ...window.fixture.environment(),
      size: parseFloat(getComputedStyle(node).fontSize),
      dpr: devicePixelRatio,
    }));
    assert.deepEqual(actual, { ...variant, zone: "Europe/Riga", dpr });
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
    const screenshot = await page.screenshot({
      path: filename,
      animations: "disabled",
      caret: "hide",
      fullPage: true,
    });
    assert.deepEqual(
      await measure(page, scenario.targets),
      previous,
      "Geometry changed during screenshot",
    );
    const accessibility = await card.ariaSnapshot();
    const consumerDOM =
      assessment &&
      (await card.locator(assessment.selector).evaluate((node) => {
        const structure = (element) => [
          element.localName,
          element.getAttribute("role"),
          Array.from(element.children, structure),
          element.shadowRoot ? Array.from(element.shadowRoot.children, structure) : null,
        ];
        return structure(node);
      }));
    const mechanicalValue =
      assessment &&
      (await card.locator(assessment.selector).evaluate((node, spec) => {
        const css = getComputedStyle(node);
        return {
          tokenAtRoot: getComputedStyle(document.documentElement)
            .getPropertyValue(spec.token)
            .trim(),
          tokenAtConsumer: css.getPropertyValue(spec.token).trim(),
          property: css.getPropertyValue(spec.property),
        };
      }, assessment));
    let expectedScreenshot;
    if (changes.length) {
      const restorers = [];
      try {
        for (const change of changes) {
          assert.ok(
            !change.region || change.region === change.target,
            "Allowed region must be the affected consumer",
          );
          assert.ok(
            ["color", "background-color"].includes(change.property),
            "Unsupported visual effect; use a scenario that can replay the declared effect",
          );
          const target = card.locator(scenario.targets[change.target].selector);
          const oldStyle = await target.evaluate(
            (node, [property, value]) => {
              const old = node.getAttribute("style");
              node.style.setProperty(property, value, "important");
              return old;
            },
            [change.property, selected(change.after, variant)],
          );
          restorers.push(async () =>
            target.evaluate((node, old) => {
              if (old === null) node.removeAttribute("style");
              else node.setAttribute("style", old);
            }, oldStyle),
          );
        }
        expectedScreenshot = await page.screenshot({
          path: filename.replace("before.png", "expected.png"),
          animations: "disabled",
          caret: "hide",
          fullPage: true,
        });
      } finally {
        for (const restore of restorers.reverse()) await restore();
      }
    }
    const tokens = await probe(card, bindings);
    // Keep visual evidence even if the interaction fails.
    let behavior;
    try {
      behavior = await scenario.behavior(page, state);
    } catch (error) {
      behavior = { error: error.message };
    }
    assert.deepEqual(errors, [], "Card errors");
    return {
      actual,
      geometry: previous,
      screenshot,
      expectedScreenshot,
      accessibility,
      tokens,
      behavior,
      mechanicalValue,
      consumerDOM,
      http: await received(),
    };
  } catch (error) {
    // A missing screen can still prove which bundle reached its browser.
    try {
      error.http = await received();
    } catch (provenanceError) {
      error.provenanceError = provenanceError.message;
    }
    throw error;
  } finally {
    await page.close();
  }
}

async function pixels(page, before, after, boxes) {
  return page.evaluate(
    async ({ before, after, boxes }) => {
      async function decode(data) {
        const image = new Image();
        image.src = "data:image/png;base64," + data;
        await image.decode();
        return image;
      }
      const [left, right] = await Promise.all([decode(before), decode(after)]);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(left.width, right.width);
      canvas.height = Math.max(left.height, right.height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const data = (image) => {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      };
      const a = data(left);
      const b = data(right);
      let total = 0;
      let outside = 0;
      const hidden = [0, 0, 0, 0];
      const insideColor = [0, 145, 255, 255];
      const outsideColor = [255, 0, 86, 255];
      for (let offset = 0; offset < a.data.length; offset += 4) {
        const pixel = offset / 4;
        const x = pixel % canvas.width;
        const y = Math.floor(pixel / canvas.width);
        const changed =
          a.data[offset] !== b.data[offset] ||
          a.data[offset + 1] !== b.data[offset + 1] ||
          a.data[offset + 2] !== b.data[offset + 2] ||
          a.data[offset + 3] !== b.data[offset + 3];
        const allowed =
          changed &&
          boxes.some(
            ([left, top, width, height]) =>
              x >= left && y >= top && x < left + width && y < top + height,
          );
        if (changed) {
          total++;
          if (!allowed) outside++;
        }
        b.data.set(changed ? (allowed ? insideColor : outsideColor) : hidden, offset);
      }
      ctx.putImageData(b, 0, 0);
      return { total, outside, png: canvas.toDataURL().split(",")[1] };
    },
    { before: before.toString("base64"), after: after.toString("base64"), boxes },
  );
}

function selected(value, variant) {
  return typeof value === "string" || Array.isArray(value)
    ? value
    : value[variant.dark ? "dark" : "light"];
}

let ha;
let fixtureInputs;
async function compare(context, pixelPage, urls, builds, name, variant) {
  const scenario = scenarios[name];
  const options = plan.scenarios?.[name] ?? {};
  const changes = options.changes ?? (options.change ? [options.change] : []);
  const assessment = options.mechanical && mechanical(base, head, options.mechanical, ha.registry);
  const nameParts = [
    name,
    variant.width,
    variant.language,
    variant.dark ? "dark" : "light",
    variant.size,
  ];
  const directory = path.join(output, nameParts.join("-"));
  fs.mkdirSync(directory);
  const screenshots = ["before.png", "after.png"];
  const results = [];
  for (const [index, url] of urls.entries()) {
    // Capture one foreground page at a time so Chromium schedules ResizeObserver and frames.
    try {
      const value = await capture(
        context,
        url,
        builds[index],
        scenario,
        variant,
        index ? (options.bindings ?? []) : [],
        path.join(directory, screenshots[index]),
        index ? [] : changes,
        assessment,
      );
      results.push({ status: "fulfilled", value });
    } catch (reason) {
      results.push({ status: "rejected", reason });
    }
  }
  const failures = [];
  const pair = { scenario: name, variant, directory: path.basename(directory), failures };
  report.pairs.push(pair);
  if (results.some((result) => result.status === "rejected")) {
    pair.http = results.map((result) =>
      result.status === "fulfilled"
        ? result.value.http
        : { received: result.reason.http, error: result.reason.provenanceError },
    );

    failures.push(
      ...results.flatMap((result, index) =>
        result.status === "rejected" ? [`${screenshots[index]}: ${result.reason.message}`] : [],
      ),
    );
    console.error(pair.directory, failures.join("; "));
    return;
  }
  report.actualPairs++;
  const [before, after] = results.map((result) => result.value);
  const geometry = structuredClone(before.geometry);
  for (const change of changes) {
    assert.ok(change.reason?.trim(), "Explain the allowed change");
    assert.ok(
      scenario.targets[change.target]?.properties.includes(change.property),
      "Measure the allowed style",
    );
    if (before.geometry[change.target].styles[change.property] !== selected(change.before, variant))
      failures.push("Base does not match the declared starting style");
    geometry[change.target].styles[change.property] = selected(change.after, variant);
  }
  // An exact counterfactual frame is narrower than a bounding box: even a
  // second change on the same element must match the declared paint effect.
  const boxes = changes.map(({ target }) => geometry[target].box.map((value) => value * dpr));
  const difference = await pixels(pixelPage, before.screenshot, after.screenshot, boxes);
  fs.writeFileSync(path.join(directory, "difference.png"), Buffer.from(difference.png, "base64"));
  function verify(actual, expected, label) {
    try {
      assert.deepEqual(actual, expected);
    } catch {
      failures.push(label);
    }
  }
  verify(difference.outside, 0, "Pixels changed outside the allowed region");
  let effect;
  if (before.expectedScreenshot) {
    const actualEffect = await pixels(pixelPage, before.expectedScreenshot, after.screenshot, []);
    effect = actualEffect.total;
    fs.writeFileSync(
      path.join(directory, "effect-difference.png"),
      Buffer.from(actualEffect.png, "base64"),
    );
    verify(effect, 0, "Pixels differ from the declared effect");
  }
  const levelA =
    assessment &&
    assessment.eligible &&
    isDeepStrictEqual(before.consumerDOM, after.consumerDOM) &&
    [before, after].every(({ mechanicalValue }) =>
      Object.values(mechanicalValue).every((value) => value === assessment.value),
    ) &&
    after.tokens.some(
      ({ token, selector, actual, expected }) =>
        token === assessment.token &&
        selector === assessment.selector &&
        isDeepStrictEqual(actual, expected),
    );
  if (options.requireA && !levelA) failures.push("Level A evidence is incomplete; evaluate as B/C");
  if (options.requireBindings && !(options.bindings?.length && after.tokens.length))
    failures.push("Required token binding is missing");

  if (changes.length && difference.total === 0)
    failures.push("Expected visual change did not occur");
  verify(after.geometry, geometry, "Geometry or computed styles differ");
  const overlap = {
    before: overlaps(before.geometry, scenario.peers ?? []),
    after: overlaps(after.geometry, scenario.peers ?? []),
  };
  if (overlap.after.some((pair) => !overlap.before.includes(pair))) {
    failures.push("Previously separate elements overlap");
  }
  verify(after.accessibility, before.accessibility, "Accessibility differs");
  if (before.behavior.error || after.behavior.error) failures.push("Behavior assertion failed");
  if (before.behavior.unexpectedWS || after.behavior.unexpectedWS)
    failures.push("Unexpected WS command trace");
  const focusTarget = (target) => {
    if (!target) return target;
    const { nodeId: _nodeId, ...semantic } = target;
    return semantic;
  };
  const phaseComparison = (behavior) =>
    (behavior.trace ?? []).map((item) => {
      if (typeof item === "string") return item;
      const { focusLost: _focusLost, target, ...phase } = item;
      return phase.phase ? phase : { ...phase, target: focusTarget(target) };
    });
  verify(
    phaseComparison(after.behavior),
    phaseComparison(before.behavior),
    "Keyboard or phase state differs",
  );
  verify(after.behavior.calls, before.behavior.calls, "WS command trace differs");
  const focusLimitations = [];
  for (const [index, original] of (before.behavior.trace ?? []).entries()) {
    if (!original.phase) continue;
    const candidate = after.behavior.trace?.[index];
    if (original.focusLost) {
      focusLimitations.push({
        phase: original.phase,
        baseLost: true,
        headLost: candidate?.focusLost,
      });
    } else {
      verify(
        focusTarget(candidate?.target),
        focusTarget(original.target),
        `Focus regressed in ${original.phase}`,
      );
    }
  }
  for (const token of after.tokens)
    verify(token.actual, token.expected, `Token probe failed: ${token.token}`);
  const summary = ({ screenshot: _screenshot, expectedScreenshot: _expectedScreenshot, ...rest }) =>
    rest;
  if (failures.length)
    console.error(
      pair.directory,
      failures.join("; "),
      before.behavior.error ?? after.behavior.error ?? "",
    );
  Object.assign(pair, {
    before: summary(before),
    after: summary(after),
    changes,
    assessment: assessment && {
      ...assessment,
      level: levelA ? "A" : "B",
      before: before.mechanicalValue,
      after: after.mechanicalValue,
    },
    effect,
    focusLimitations,
    overlap,
    pixels: { total: difference.total, outside: difference.outside },
  });
}

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "brew-visual-"));
  const servers = [];
  let browser;
  try {
    assert.equal(positionals.length, 2, "Supply the full base and head SHAs");
    for (const sha of positionals) {
      assert.match(sha, /^[0-9a-f]{40}$/);
      assert.equal(git("rev-parse", `${sha}^{commit}`).trim(), sha);
    }
    assert.ok(
      names.length &&
        new Set(names).size === names.length &&
        names.every((name) => Object.hasOwn(scenarios, name)),
      "Unknown or repeated scenario",
    );
    ha = haTokens(process.env.BREW_HA_FRONTEND);
    report.ha = { file: ha.file, sha256: ha.sha256 };
    const fixtureFiles = {
      "fixture.js": "../action-menus/fixture.js",
      "index.html": "../action-menus/index.html",
      "process.json": "../../../custom_components/brewery/data/process.json",
      "locales/ru.json": "../../../custom_components/brewery/data/locales/ru.json",
      "locales/en.json": "../../../custom_components/brewery/data/locales/en.json",
    };
    fixtureInputs = Object.fromEntries(
      Object.entries(fixtureFiles).map(([url, file]) => [
        url,
        fileDigest(path.resolve(__dirname, file)),
      ]),
    );
    report.fixture = {
      inputs: fixtureInputs,
      server: fileDigest(path.resolve(__dirname, "../action-menus/serve.py")),
      runner: git("rev-parse", "HEAD").trim(),
    };
    report.semantics = audit(base, head, plan.exceptions, ha.registry);
    if (
      report.semantics.some((declaration) => declaration.reasons.length && !declaration.exception)
    ) {
      report.failures.push("CSS declarations require review");
    }
    const left = build(base, work);
    const right = base === head ? left : build(head, work);
    const urls = [await serve(left, servers), await serve(right, servers)];
    const builds = [buildEvidence(base, left), buildEvidence(head, right)];
    report.builds = builds;
    comparison: for (const name of names) {
      for (const width of [320, 360, 760]) {
        // Release Chromium's renderers and decoded HA assets between widths.
        browser = await chromium.launch({
          executablePath: process.env.BREW_CHROMIUM,
          args: ["--disable-gpu", "--disable-lcd-text"],
        });
        report.versions = { chromium: browser.version(), haFrontend: "20261028.4" };
        const pixelPage = await browser.newPage();
        const contexts = {};
        for (const locale of ["ru", "en"]) {
          const context = await browser.newContext({
            deviceScaleFactor: dpr,
            locale,
            timezoneId: "Europe/Riga",
          });
          await context.clock.setFixedTime(new Date("2026-10-25T02:05:00Z"));
          contexts[locale] = context;
        }
        for (const variant of variants.filter((item) => item.width === width)) {
          let timer;
          let timedOut = false;
          try {
            await Promise.race([
              compare(contexts[variant.language], pixelPage, urls, builds, name, variant),
              new Promise((_, reject) => {
                timer = setTimeout(() => {
                  timedOut = true;
                  reject(Error("Comparison timed out"));
                }, 90000);
              }),
            ]);
          } catch (error) {
            report.failures.push(`${name} ${JSON.stringify(variant)}: ${error.message}`);
          } finally {
            clearTimeout(timer);
          }
          writeReport();
          if (
            timedOut ||
            (values["fail-fast"] &&
              (report.failures.length || report.pairs.at(-1)?.failures.length))
          ) {
            report.stoppedEarly = true;
            break comparison;
          }
        }
        await browser.close();
        browser = undefined;
      }
    }
  } catch (error) {
    report.failures.push(error.stack);
  } finally {
    if (report.actualPairs !== report.expectedPairs)
      report.failures.push("Missing screenshot pairs");
    if (report.pairs.some((pair) => pair.failures.length))
      report.failures.push("Pair comparisons failed");
    report.completed = true;
    writeReport();
    console.log(
      `${report.actualPairs}/${report.expectedPairs} pairs · ${report.failures.join("; ") || "passed"} · ${output}`,
    );
    if (report.failures.length) process.exitCode = 1;
    for (const server of servers) server.kill();
    await browser?.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

fs.mkdirSync(output, { recursive: true });
assert.equal(fs.readdirSync(output).length, 0, "Output directory must be empty");
writeReport();
main();
