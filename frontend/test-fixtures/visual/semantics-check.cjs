const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { audit, git, mechanical } = require("./semantics.cjs");
const {
  prepareMechanical,
  scenarioMechanical,
  finishMechanical,
} = require("./mechanical-plan.cjs");

test("audits nested references, real tokens, removed cross-file aliases and cascade order", () => {
  const parent = process.cwd();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "brew-semantic-"));
  const registry = { "--ha-space-4": { value: "16px" }, "--ha-border-radius-md": { value: "8px" } };
  try {
    process.chdir(scratch);
    git("init", "--quiet");
    git("config", "user.name", "CSS fixture");
    git("config", "user.email", "css@example.invalid");
    fs.mkdirSync("frontend");
    fs.writeFileSync("frontend/aliases.css", ":root { --other-space: var(--ha-space-4); }");
    fs.writeFileSync(
      "frontend/example.vue",
      `<template><p /></template>
<style>
p { padding: var(--other-space); }
a { padding: 1px; padding: 2px; }
</style>`,
    );
    function snapshot(message) {
      git("add", "frontend");
      git("commit", "--quiet", "-m", message);
      return git("rev-parse", "HEAD").trim();
    }
    const before = snapshot("before");
    fs.unlinkSync("frontend/aliases.css");
    fs.writeFileSync(
      "frontend/example.vue",
      `<template><p /></template>
<style>
p { padding: var(--other-space); }
a { padding: 2px; padding: 1px; }
b { --local: var(--ha-space-4); padding: calc(var(--local, var(--ha-space-4)) + 1px); }
i { padding: calc(var(--ha-space-4,var(--ha-space-unknown)) + 1px); }
u { outline-color: var(--ha-border-radius-md); }
</style>`,
    );
    const changed = audit(before, snapshot("after"), [], registry);
    assert.ok(
      changed.some(
        (entry) => entry.inheritedChange && entry.reasons.join().includes("--other-space"),
      ),
    );
    assert.equal(
      changed.filter((entry) => entry.reordered && entry.scope.includes('"a"')).length,
      2,
    );
    assert.ok(changed.some((entry) => entry.reasons.join().includes("--ha-space-unknown")));
    assert.ok(
      changed.some((entry) =>
        entry.reasons.join().includes("Unknown token role for outline-color"),
      ),
    );
    const nested = changed.find(
      (entry) => entry.scope.includes('"b"') && entry.property === "padding",
    );
    assert.ok(nested);
    // Order warnings are intentionally conservative when the same file also reorders declarations.
    assert.ok(nested.reasons.every((reason) => reason.startsWith("Declaration order")));
  } finally {
    process.chdir(parent);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("mechanical A accounts for every source delta and leaves duplicate literals in place", () => {
  const parent = process.cwd();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "brew-replacements-"));
  const file = "frontend/example.vue";
  const token = "--ha-space-3";
  const value = "12px";
  const registry = { [token]: { value } };
  const old = `<template><p /></template>
<style scoped>
.one { margin-bottom: 12px; }
.two { gap: 12px; }
.duplicate { margin-bottom: 12px; }
</style>
`;
  const replacement = `var(${token}, ${value})`;
  const updated = old
    .replace(".one { margin-bottom: 12px", `.one { margin-bottom: ${replacement}`)
    .replace("gap: 12px", `gap: ${replacement}`);
  const specs = [
    { file, block: 0, rule: ".one", selector: ".one", property: "margin-bottom", token, value },
    { file, block: 0, rule: ".two", selector: ".two", property: "gap", token, value },
  ];
  try {
    process.chdir(scratch);
    git("init", "--quiet");
    git("config", "user.name", "Mechanical fixture");
    git("config", "user.email", "fixture@example.invalid");
    fs.mkdirSync("frontend");
    function snapshot(source) {
      fs.writeFileSync(file, source);
      git("add", file);
      git("commit", "--quiet", "-m", "Mechanical fixture");
      return git("rev-parse", "HEAD").trim();
    }
    const base = snapshot(old);
    const head = snapshot(updated);
    const complete = mechanical(base, head, specs, registry);
    assert.ok(complete.eligible, JSON.stringify(complete.reasons));
    assert.deepEqual(complete.replacements[1].computed, ["row-gap", "column-gap"]);
    assert.ok(!mechanical(base, head, specs.slice(0, 1), registry).eligible);
    assert.ok(
      !mechanical(base, head, [...specs, { ...specs[0], rule: ".duplicate" }], registry).eligible,
    );
    const plan = {
      mechanical: specs.map((spec, index) => ({ ...spec, id: String(index) })),
      scenarios: { recipe: { mechanicalIds: ["0"] }, sparge: { mechanicalIds: ["1"] } },
    };
    const names = ["recipe", "sparge"];
    const pkg = prepareMechanical(plan, names, base, head, registry);
    assert.deepEqual(
      scenarioMechanical(pkg, "recipe").replacements.map(({ id }) => id),
      ["0"],
    );
    const variants = [{ width: 320 }, { width: 360 }];
    const pairs = names.flatMap((scenario, index) =>
      variants.map((variant) => ({
        scenario,
        variant,
        failures: [],
        assessment: { evidence: [{ spec: { id: String(index) }, passed: true }] },
      })),
    );
    assert.equal(finishMechanical(pkg, variants, pairs, []).level, "A");
    assert.equal(finishMechanical(pkg, variants, pairs.slice(0, -1), []).level, "B/C");
    for (const bad of [
      prepareMechanical(plan, ["recipe"], base, head, registry),
      prepareMechanical(
        { ...plan, scenarios: { ...plan.scenarios, sparge: { mechanicalIds: ["unknown"] } } },
        names,
        base,
        head,
        registry,
      ),
      prepareMechanical(
        {
          ...plan,
          scenarios: {
            ...plan.scenarios,
            sparge: { ...plan.scenarios.sparge, change: { property: "color" } },
          },
        },
        names,
        base,
        head,
        registry,
      ),
    ])
      assert.equal(finishMechanical(bad, variants, pairs, []).level, "B/C");
    const extra = snapshot(updated.replace(".duplicate {", ".another {"));
    assert.ok(!mechanical(base, extra, specs, registry).eligible);
    assert.equal(
      finishMechanical(prepareMechanical(plan, names, base, extra, registry), variants, pairs, [])
        .level,
      "B/C",
    );
    const changedDom = snapshot(updated.replace("<p />", "<div />"));
    assert.ok(!mechanical(base, changedDom, specs, registry).eligible);
  } finally {
    process.chdir(parent);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
