const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const states = require("./button-states.json");

const widths = [320, 360, 760];
const themes = ["light", "dark"];
const partNames = widths.flatMap((width) => themes.map((theme) => `button-part-${width}-${theme}`));
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function verifySet(actual, expected, label) {
  assert.deepEqual([...actual].sort(), [...expected].sort(), label);
}

function profileName({ width, lang, size, dark }) {
  assert.equal(typeof dark, "boolean");
  return `${width}-${lang}-${size}-${dark ? "dark" : "light"}`;
}

function verifyMatrix(root, base, head) {
  assert.match(base, /^[a-f0-9]{40}$/);
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.notEqual(base, head);
  assert.equal(states.length, 32);
  assert.equal(new Set(states).size, 32);
  verifySet(fs.readdirSync(root), partNames, "Missing, duplicate or unexpected button parts");

  const profiles = [];
  for (const artifact of partNames) {
    const [, , width, theme] = artifact.split("-");
    const names = ["ru", "en"].flatMap((lang) =>
      [14, 28].map((size) => `${width}-${lang}-${size}-${theme}`),
    );
    const part = path.join(root, artifact);
    const revisions = readJson(path.join(part, "button-revisions.json"));
    assert.deepEqual([revisions.base, revisions.head], [base, head], artifact);
    assert.equal(revisions.haFrontend, "20261028.4", artifact);
    assert.match(revisions.chromium, /^[\d.]+$/, artifact);
    const rows = fs
      .readFileSync(path.join(part, "button-styles.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    const comparisons = rows.filter((row) => Object.hasOwn(row, "images"));
    const completions = rows.filter((row) => Object.hasOwn(row, "states"));
    assert.equal(rows.length, 8, artifact);
    verifySet(comparisons.map(profileName), names, `${artifact} comparison rows`);
    verifySet(completions.map(profileName), names, `${artifact} completion rows`);
    const images = path.join(part, "button-states");
    verifySet(fs.readdirSync(images), names, `${artifact} profile directories`);

    for (const name of names) {
      const row = comparisons.find((entry) => profileName(entry) === name);
      const completion = completions.find((entry) => profileName(entry) === name);
      const growth = row.lang === "ru" && row.size === 28 && row.width < 760 ? 20 : 0;
      assert.equal(completion.growth, growth, name);
      assert.equal(completion.states, states.length, name);
      verifySet(
        row.images.map(({ state }) => state),
        states,
        `${name} state rows`,
      );
      const directory = path.join(images, name);
      verifySet(fs.readdirSync(directory), states, `${name} state directories`);
      const environment = {
        width: row.width,
        language: row.lang,
        dark: row.dark,
        zone: "Europe/Riga",
        size: row.size,
        dpr: 2,
      };
      for (const result of row.images) {
        const { state, changedPixels, unexpectedPixels } = result;
        const label = `${name}/${state}`;
        const changedImport = growth > 0 && state === "empty";
        assert.equal(unexpectedPixels, 0, label);
        assert.ok(
          Number.isInteger(changedPixels) &&
            (changedImport ? changedPixels > 0 : changedPixels === 0),
          label,
        );
        const stateDir = path.join(directory, state);
        const files = ["before.png", "after.png", "difference.png", "effect-difference.png"];
        if (changedImport) files.push("expected.png");
        verifySet(fs.readdirSync(stateDir), [...files, "measurements.json"], label);
        for (const file of files) {
          const image = fs.readFileSync(path.join(stateDir, file));
          assert.ok(
            image.length > 32 && image.subarray(0, 8).equals(pngSignature),
            `${label}/${file}`,
          );
        }
        const measurement = readJson(path.join(stateDir, "measurements.json"));
        assert.deepEqual(
          [measurement.state, measurement.changedPixels, measurement.unexpectedPixels],
          [state, changedPixels, unexpectedPixels],
          label,
        );
        assert.ok(measurement.before && measurement.after, label);
        assert.deepEqual(
          measurement.environments,
          { base: environment, head: environment },
          `${label} measured environment`,
        );
      }
      profiles.push({
        artifact,
        profile: name,
        chromium: revisions.chromium,
        growth,
        environments: { base: environment, head: environment },
        images: row.images,
      });
    }
  }
  assert.equal(profiles.length, 24);
  return {
    base,
    head,
    haFrontend: "20261028.4",
    profileCount: 24,
    stateCount: 32,
    pairs: 768,
    profiles,
  };
}

if (require.main === module) {
  const [, , root, base, head] = process.argv;
  console.log(JSON.stringify(verifyMatrix(root, base, head), null, 2));
}
module.exports = { verifyMatrix };
