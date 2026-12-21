const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [kind, base, directory] = process.argv.slice(2);
assert.match(base, /^[0-9a-f]{40}$/);
const controls = {
  equivalent: {
    file: "frontend/screens/recipe-screen.vue",
    name: "recipe",
    from: ".card {\n  padding: 16px;",
    to: ".card {\n  --fixture-space: var(--ha-space-4, 16px);\n  padding: var(--fixture-space);",
    scenario: {
      bindings: [
        {
          selector: "ha-card.card:has(> .screen-content)",
          roles: {
            padding: { token: "--ha-space-4", initial: "16px", changed: "11px" },
          },
        },
      ],
    },
  },
  allowed: {
    file: "frontend/screens/brew-controls.vue",
    name: "sparge",
    from: ".sparge-total strong {\n  font-size: 1.35em;",
    to: ".sparge-total strong {\n  font-size: 1.35em;\n  color: var(--primary-text-color);",
    scenario: {
      change: {
        target: "readout",
        region: "block",
        property: "color",
        before: "rgb(0, 0, 0)",
        after: { light: "rgb(34, 34, 34)", dark: "rgb(238, 238, 238)" },
        reason: "Set the primary sparge readout to the HA text color.",
      },
    },
  },
};
assert.ok(Object.hasOwn(controls, kind), "Choose equivalent or allowed");
const { file, name, from, to, scenario } = controls[kind];
const env = { ...process.env, GIT_INDEX_FILE: path.join(path.resolve(directory), "index") };
const git = (args, input) => execFileSync("git", args, { env, input, encoding: "utf8" }).trimEnd();
const source = git(["show", `${base}:${file}`]);
assert.equal(
  source.split(from).length,
  2,
  "Positive control must match exactly one declaration block",
);
const blob = git(["hash-object", "-w", "--stdin"], source.replace(from, to) + "\n");
git(["read-tree", base]);
git(["update-index", "--cacheinfo", `100644,${blob},${file}`]);
const tree = git(["write-tree"]);
const commit = git([
  "-c",
  "user.name=Chromium fixture",
  "-c",
  "user.email=fixture@example.invalid",
  "commit-tree",
  tree,
  "-p",
  base,
  "-m",
  `Temporary positive control: ${kind}`,
]);
fs.writeFileSync(
  path.join(directory, "plan.json"),
  JSON.stringify({ scenarios: { [name]: scenario } }),
);
process.stdout.write(commit + "\n");
