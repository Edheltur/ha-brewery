const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { git } = require("@ha-brewery/visual-tools");
const { audit } = require("./semantics.cjs");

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
    fs.writeFileSync(
      "frontend/aliases.css",
      ":root { --other-space: var(--ha-space-4); --stable: 1px; } div { gap: var(--stable); }",
    );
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
    fs.writeFileSync(
      "frontend/aliases.css",
      ":root { --stable: 1px; } div { gap: var(--stable); }",
    );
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
    const changed = audit(before, snapshot("after"), registry);
    assert.ok(!changed.some((entry) => entry.value.includes("--stable")));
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
    assert.ok(!changed.some((entry) => entry.value.includes("--stable")));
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
