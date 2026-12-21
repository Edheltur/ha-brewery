const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const a = require("./a.json");
const b = require("./b.json");

const matrix = Object.entries({ a, b }).flatMap(([plan, specification]) => {
  const names = Object.keys(specification.scenarios);
  const parts = [];
  for (let offset = 0; offset < names.length; offset += 3) {
    parts.push({
      plan,
      name: `${plan}-${parts.length + 1}`,
      scenarios: names.slice(offset, offset + 3).join(","),
    });
  }
  return parts;
});
if (process.argv[2] === "matrix") {
  process.stdout.write(JSON.stringify({ include: matrix }));
  return;
}

const { prepareMechanical, finishMechanical } = require("../mechanical-plan.cjs");
const [directory, runner, aBase, aHead, bBase] = process.argv.slice(2);
const variants = [320, 360, 760].flatMap((width) =>
  ["ru", "en"].flatMap((language) =>
    [false, true].flatMap((dark) => [14, 28].map((size) => ({ width, language, dark, size }))),
  ),
);
const aPairs = [];
const counts = { a: 0, b: 0 };
let common;
let reconstruction;
const builds = {};
let containerWitness = false;
const names = matrix.map(({ name }) => "brew-0201-" + name);
assert.deepEqual(
  fs.readdirSync(directory).sort(),
  names.sort(),
  "Missing or unexpected report part",
);
for (const part of matrix) {
  const folder = path.join(directory, "brew-0201-" + part.name);
  const report = JSON.parse(fs.readFileSync(path.join(folder, "report.json")));
  const base = part.plan === "a" ? aBase : bBase;
  const head = part.plan === "a" ? aHead : runner;
  assert.equal(report.base, base);
  assert.equal(report.head, head);
  assert.equal(report.fixture.runner, runner);
  const environment = { fixture: report.fixture, ha: report.ha, versions: report.versions };
  common ??= environment;
  assert.deepEqual(environment, common);
  assert.deepEqual(
    report.builds.map(({ sha }) => sha),
    [base, head],
  );
  for (const { sha, files } of report.builds) {
    builds[sha] ??= files;
    assert.deepEqual(builds[sha], files, "Built assets differ between parts");
  }
  assert.equal(report.completed, true);
  assert.deepEqual(report.failures, []);
  const expected = new Set(
    part.scenarios
      .split(",")
      .flatMap((name) => variants.map((variant) => JSON.stringify([name, variant]))),
  );
  assert.equal(report.expectedPairs, expected.size);
  assert.equal(report.actualPairs, expected.size);
  for (const pair of report.pairs) {
    assert.ok(
      expected.delete(JSON.stringify([pair.scenario, pair.variant])),
      "Duplicate or unexpected pair",
    );
    assert.deepEqual(pair.failures, []);
    assert.equal(pair.pixels?.total, 0);
    for (const file of ["before.png", "after.png", "difference.png"]) {
      assert.ok(fs.statSync(path.join(folder, pair.directory, file)).size > 0);
    }
    if (part.plan === "a")
      aPairs.push({
        scenario: pair.scenario,
        variant: pair.variant,
        failures: pair.failures,
        assessment: pair.assessment,
      });
    if (part.plan === "b" && pair.scenario === "spacing-current-measurements") {
      const before = pair.before.behavior.geometryChecks;
      const after = pair.after.behavior.geometryChecks;
      assert.equal(after.applicable, before.applicable);
      if (after.applicable) {
        assert.equal(before.tokenized, false);
        assert.equal(after.tokenized, true);
        assert.equal(before.after.gap, "12px");
        assert.equal(after.after.gap, "15px");
        containerWitness = true;
      }
    }
    counts[part.plan]++;
  }
  assert.equal(expected.size, 0, "Missing pair");
  if (part.plan === "a") {
    const current = report.mechanical.reconstruction;
    assert.equal(current.eligible, true, JSON.stringify(current.reasons));
    reconstruction ??= current;
    assert.deepEqual(current, reconstruction);
  }
}

assert.ok(containerWitness, "Missing a B pair with the container rule active");
const registry = Object.fromEntries(
  reconstruction.replacements.map(({ token, definition }) => [token, definition]),
);
const canonical = prepareMechanical(a, Object.keys(a.scenarios), aBase, aHead, registry);
assert.deepEqual(canonical.reconstruction, reconstruction);
const proof = finishMechanical(canonical, variants, aPairs, []);
assert.equal(
  proof.level,
  "A",
  JSON.stringify({
    reasons: proof.reasons,
    incomplete: proof.coverage.filter(({ expected, passed }) => expected !== passed),
  }),
);
console.log(JSON.stringify({ runner, aBase, aHead, bBase, ...counts, proof }, null, 2));
