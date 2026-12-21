const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [kind, base, directory] = process.argv.slice(2);
assert.match(base, /^[0-9a-f]{40}$/);
const file = "frontend/screens/brew-controls.vue";
const controls = {
  equivalent: {
    from: "  border-radius: 0.25rem;\n  background: var(--divider-color);",
    to: [
      "  --fixture-radius: var(--ha-border-radius-md, 0.25rem);",
      "  --fixture-space: var(--ha-space-2, 0px);",
      "  border-radius: var(--fixture-radius);",
      "  padding-inline-start: var(--fixture-space);",
      "  background: var(--divider-color);",
    ].join("\n"),
    scenario: {
      bindings: [
        {
          selector: ".sparge-track",
          roles: {
            "border-radius": { token: "--ha-border-radius-md", initial: "8px", changed: "7px" },
            "padding-inline-start": { token: "--ha-space-2", initial: "8px", changed: "11px" },
          },
        },
      ],
    },
  },
  allowed: {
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
const { from, to, scenario } = controls[kind];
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
  JSON.stringify({ scenarios: { sparge: scenario } }),
);
process.stdout.write(commit + "\n");
