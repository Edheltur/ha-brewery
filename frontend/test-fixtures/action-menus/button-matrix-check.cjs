const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const states = require("./button-states.json");
const { verifyMatrix } = require("./button-matrix.cjs");

const base = "a".repeat(40);
const head = "b".repeat(40);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCH8AAAAASUVORK5CYII=",
  "base64",
);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "button-matrix-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const width of [320, 360, 760]) {
    for (const dark of [false, true]) {
      const theme = dark ? "dark" : "light";
      const part = path.join(root, `button-part-${width}-${theme}`);
      const rows = [];
      for (const lang of ["ru", "en"]) {
        for (const size of [14, 28]) {
          const growth = width < 760 && lang === "ru" && size === 28 ? 20 : 0;
          const environment = { width, language: lang, dark, zone: "Europe/Riga", size, dpr: 2 };
          const images = states.map((state) => {
            const changedPixels = growth > 0 && state === "empty" ? 1 : 0;
            const result = { state, changedPixels, unexpectedPixels: 0 };
            const dir = path.join(
              part,
              "button-states",
              `${width}-${lang}-${size}-${theme}`,
              state,
            );
            fs.mkdirSync(dir, { recursive: true });
            for (const file of ["before", "after", "difference", "effect-difference"]) {
              fs.writeFileSync(path.join(dir, `${file}.png`), png);
            }
            if (changedPixels) fs.writeFileSync(path.join(dir, "expected.png"), png);
            fs.writeFileSync(
              path.join(dir, "measurements.json"),
              JSON.stringify({
                ...result,
                before: {},
                after: {},
                environments: { base: environment, head: environment },
              }),
            );
            return result;
          });
          rows.push(
            { width, dark, lang, size, images },
            { width, dark, lang, size, growth, states: images.length },
          );
        }
      }
      fs.writeFileSync(
        path.join(part, "button-revisions.json"),
        JSON.stringify({ base, head, haFrontend: "20261028.4", chromium: "1.2.3.4" }),
      );
      fs.writeFileSync(
        path.join(part, "button-styles.jsonl"),
        rows.map((row) => JSON.stringify(row)).join("\n"),
      );
    }
  }
  return root;
}

test("indexes all 768 pairs from the same revisions", (t) => {
  const report = verifyMatrix(fixture(t), base, head);
  assert.equal(report.pairs, 768);
  assert.equal(report.profiles.flatMap(({ images }) => images).length, 768);
});

test("rejects absent part, mixed revisions, duplicate profile and lost evidence", (t) => {
  const root = fixture(t);
  const part = path.join(root, "button-part-320-light");
  const prefix = path.join(path.dirname(root), path.basename(root) + "-moved");
  fs.renameSync(part, prefix);
  try {
    assert.throws(() => verifyMatrix(root, base, head), /button parts/);
  } finally {
    fs.renameSync(prefix, part);
  }

  const metadata = path.join(part, "button-revisions.json");
  const original = fs.readFileSync(metadata, "utf8");
  fs.writeFileSync(metadata, original.replace(head, base));
  assert.throws(() => verifyMatrix(root, base, head), /button-part-320-light/);
  fs.writeFileSync(metadata, original);

  const log = path.join(part, "button-styles.jsonl");
  const originalLog = fs.readFileSync(log, "utf8");
  const rows = originalLog.split("\n");
  rows[2] = rows[0];
  fs.writeFileSync(log, rows.join("\n"));
  assert.throws(() => verifyMatrix(root, base, head), /comparison rows/);
  fs.writeFileSync(log, originalLog);

  const measurement = path.join(
    part,
    "button-states",
    "320-ru-28-light",
    "empty",
    "measurements.json",
  );
  const originalMeasurement = fs.readFileSync(measurement, "utf8");
  const mismatched = JSON.parse(originalMeasurement);
  mismatched.environments.head.width = 296;
  fs.writeFileSync(measurement, JSON.stringify(mismatched));
  assert.throws(() => verifyMatrix(root, base, head), /empty measured environment/);
  fs.writeFileSync(measurement, originalMeasurement);

  fs.unlinkSync(
    path.join(part, "button-states", "320-ru-28-light", "empty", "effect-difference.png"),
  );
  assert.throws(() => verifyMatrix(root, base, head), /320-ru-28-light\/empty/);
});
