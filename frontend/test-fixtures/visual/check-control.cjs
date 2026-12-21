const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const [output, status, target] = process.argv.slice(2);
const read = (file) => JSON.parse(fs.readFileSync(path.join(output, file), "utf8"));
const control = read("control.json");
const report = read("report.json");
const pair = report.pairs[0];
const expected = control.expected;
const verdict = { target, exitStatus: Number(status), expected, passed: false };
try {
  assert.equal(report.base, control.base);
  assert.equal(report.head, control.head);
  assert.ok(report.completed);
  assert.equal(control.target, target);
  assert.equal(report.fixture.runner, target);
  assert.equal(report.builds.length, 2);
  assert.equal(verdict.exitStatus, 1);
  if (expected.unassigned) {
    assert.equal(report.mechanical.reconstruction.eligible, true);
    assert.equal(report.mechanical.level, "B/C");
    assert.ok(
      report.mechanical.reasons.includes(
        `Unassigned mechanical replacement: ${expected.unassigned}`,
      ),
    );
    assert.deepEqual(report.failures, ["Level A package evidence is incomplete; evaluate as B/C"]);
    assert.equal(report.actualPairs, 48);
    assert.equal(report.expectedPairs, 48);
    assert.ok(report.pairs.every(({ failures, pixels }) => !failures.length && pixels.total === 0));
    assert.ok(report.mechanical.coverage.every(({ passed }) => passed === 24));
  } else {
    assert.ok(report.stoppedEarly && pair);
    assert.ok(fs.existsSync(path.join(output, pair.directory, "before.png")));
    if (expected.missing) {
      assert.equal(report.actualPairs, 0);
      assert.equal(pair.http[0].sha, control.base);
      assert.equal(pair.http[1].received.sha, control.head);
      assert.ok(
        pair.failures.some(
          (reason) =>
            reason.startsWith("after.png: locator.waitFor: Timeout") &&
            reason.includes(expected.missing),
        ),
      );
    } else {
      assert.equal(report.actualPairs, 1);
      assert.equal(pair.before.http.sha, control.base);
      assert.equal(pair.after.http.sha, control.head);
      assert.ok(!pair.before.behavior.error && !pair.after.behavior.error);
      for (const file of ["after.png", "difference.png"])
        assert.ok(fs.existsSync(path.join(output, pair.directory, file)));
      if (expected.pair)
        assert.ok(pair.failures.includes(expected.pair), JSON.stringify(pair.failures));
      if (expected.tokens) {
        for (const token of expected.tokens) {
          assert.ok(pair.failures.includes(`Token probe failed: ${token}`));
          assert.ok(pair.after.tokens.some((result) => result.token === token));
        }
        for (const property of expected.semantic)
          assert.ok(
            report.semantics.some(
              (result) => result.property === property && result.reasons.length,
            ),
          );
      }
      if (["aliases", "name", "ws"].includes(control.kind)) assert.equal(pair.pixels.total, 0);
      if (control.kind === "shift")
        assert.equal(pair.after.geometry.track.box[0] - pair.before.geometry.track.box[0], 1);
      if (expected.command)
        assert.ok(pair.after.behavior.calls.some(({ type }) => type === expected.command));
      if (expected.wrongBinding) {
        assert.equal(pair.assessment.eligible, true);
        assert.equal(pair.assessment.level, "B");
        assert.deepEqual(
          pair.assessment.evidence.map(({ passed }) => passed),
          [false, true],
        );
        assert.equal(pair.after.tokens.length, 1);
        assert.ok(pair.after.tokens[0].passed);
        assert.equal(pair.pixels.total, 0);
      }
      if (control.kind === "neighbor") {
        assert.ok(pair.effect > 0 && pair.pixels.outside > 0);
        assert.ok(fs.existsSync(path.join(output, pair.directory, "effect-difference.png")));
      }
    }
  }
  verdict.passed = true;
} finally {
  fs.writeFileSync(path.join(output, "control-result.json"), JSON.stringify(verdict, null, 2));
}
