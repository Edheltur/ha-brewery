const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("postcss");

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fileDigest = (file) => digest(fs.readFileSync(file));

function buildEvidence(sha, directory) {
  const files = Object.fromEntries(
    fs
      .readdirSync(directory, { recursive: true })
      .filter((name) => fs.statSync(path.join(directory, name)).isFile())
      .sort()
      .map((name) => [name, fileDigest(path.join(directory, name))]),
  );
  assert.ok(files["brewery-card.js"], "Missing built entry point");
  return { sha, directory, files };
}

function observeResponses(page, url, build, common, locale) {
  const requests = [];
  const cardRoot = new URL("card/", url).href;
  page.on("response", (response) => {
    const address = new URL(response.url());
    if (address.origin !== new URL(url).origin) return;
    const source = decodeURIComponent(address.pathname.slice(1)) || "index.html";
    const cardAsset = response.url().startsWith(cardRoot);
    if (!cardAsset && !Object.hasOwn(common, source)) return;
    requests.push(
      (async () => {
        const file = cardAsset ? source.slice("card/".length) : source;
        assert.ok(
          response.ok() && !response.fromServiceWorker(),
          `Invalid card HTTP response: ${file}`,
        );
        const sha256 = digest(await response.body());
        assert.equal(
          sha256,
          cardAsset ? build.files[file] : common[file],
          `Card HTTP bytes differ from ${build.sha}: ${file}`,
        );
        return {
          file,
          url: response.url(),
          status: response.status(),
          sha256,
          source: cardAsset ? "build" : "fixture",
        };
      })().then(
        (value) => ({ value }),
        (error) => ({ error: error.message }),
      ),
    );
  });
  return async () => {
    const responses = await Promise.all(requests);
    assert.deepEqual(
      responses.flatMap((result) => (result.error ? [result.error] : [])),
      [],
    );
    const assets = responses.map(({ value }) => value);
    assert.ok(
      assets.some(({ file }) => file === "brewery-card.js"),
      "Browser received no card entry point",
    );
    for (const file of [
      "index.html",
      "fixture.js",
      "connection.js",
      ...Object.keys(common).filter((file) => file.startsWith("data/")),
      "process.json",
      `locales/${locale}.json`,
    ])
      assert.ok(
        assets.some((asset) => asset.file === file && asset.source === "fixture"),
        `Browser received no shared fixture input: ${file}`,
      );
    // All generated JS/CSS resources actually used by this page must have a checked response.
    const used = await page.evaluate(
      (root) =>
        performance
          .getEntriesByType("resource")
          .map(({ name }) => name)
          .filter((name) => name.startsWith(root)),
      cardRoot,
    );
    for (const resource of used)
      assert.ok(
        assets.some(({ url }) => url === resource),
        `Missing HTTP evidence: ${resource}`,
      );
    return { sha: build.sha, assets };
  };
}

function haTokens(frontend) {
  const directory = path.join(frontend, "frontend_latest");
  const file = "app.b5128a74bf2d8376.js";
  const source = fs.readFileSync(path.join(directory, file), "utf8");
  const registry = {};
  const rules = [];
  // Read only literal global HTML rules shipped in the pinned app bundle.
  for (const match of source.matchAll(/\x60(html\{[^{}`]+\})[^\x60]*\x60/g)) {
    const css = match[1];
    if (css.includes("${")) continue;
    const root = parse(css);
    root.walkDecls(/^--/, ({ prop, value }) => {
      const definition = { file, offset: match.index + 1, selector: "html", value };
      if (registry[prop] && registry[prop].value !== value) registry[prop] = { ambiguous: true };
      else registry[prop] ??= definition;
      if (/^--ha-(?:space|border-radius)-/.test(prop) && /^\d+(?:\.\d+)?px$|^0$/.test(value))
        rules.push([prop, value]);
    });
  }
  const css = `html{${rules
    .filter(([token]) => !registry[token].ambiguous)
    .map(([token, value]) => `${token}:${value}`)
    .join(";")}}`;
  return { file, sha256: digest(source), registry, css };
}

module.exports = { buildEvidence, observeResponses, fileDigest, haTokens };
