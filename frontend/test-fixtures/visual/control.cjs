const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [kind, base, directory] = process.argv.slice(2);
assert.match(base, /^[0-9a-f]{40}$/);
const recipeFile = "frontend/screens/recipe-screen.vue";
const heading = "ha-card.card > .heading";
const navigation = "ha-card.card > .navigation";
const spacing = { token: "--ha-space-3", initial: "12px", changed: "15px" };
const equivalent = {
  file: recipeFile,
  name: "recipe",
  seed: [
    { from: "gap: 4px 8px;", to: "gap: 12px;" },
    { from: ".status {\n  margin-block: 12px;", to: ".status {\n  margin-bottom: 12px;" },
  ],
  edits: [
    {
      from: ".heading {\n  margin-bottom: 12px;",
      to: ".heading {\n  margin-bottom: var(--ha-space-3, 12px);",
    },
    { from: "gap: 12px;", to: "gap: var(--ha-space-3, 12px);" },
  ],
  scenario: {
    mechanical: [
      {
        file: recipeFile,
        block: 0,
        rule: ".heading",
        selector: heading,
        property: "margin-bottom",
        token: spacing.token,
        value: "12px",
      },
      {
        file: recipeFile,
        block: 0,
        rule: ".navigation",
        selector: navigation,
        property: "gap",
        token: spacing.token,
        value: "12px",
      },
    ],
    requireA: true,
    requireBindings: true,
    bindings: [
      { selector: heading, roles: { "margin-bottom": spacing } },
      { selector: navigation, roles: { "row-gap": spacing, "column-gap": spacing } },
    ],
  },
};
const controls = {
  equivalent,
  "wrong-binding": {
    ...equivalent,
    scenario: { ...equivalent.scenario, bindings: equivalent.scenario.bindings.slice(1) },
    expected: { pair: "Level A evidence is incomplete; evaluate as B/C", wrongBinding: true },
  },
  allowed: {
    file: "frontend/screens/brew-controls.vue",
    name: "sparge",
    from: ".sparge-total strong {\n  font-size: 1.35em;",
    to: ".sparge-total strong {\n  font-size: 1.35em;\n  color: var(--primary-text-color);",
    scenario: {
      change: {
        target: "readout",
        property: "color",
        before: "rgb(0, 0, 0)",
        after: { light: "rgb(34, 34, 34)", dark: "rgb(238, 238, 238)" },
        reason: "Set the primary sparge readout to the HA text color.",
      },
    },
  },
};
const sparge = "frontend/screens/brew-controls.vue";
const track = ".sparge-track {";
const radius = "border-radius: 0.25rem;";
const readout = controls.allowed.to;
Object.assign(controls, {
  shift: {
    file: sparge,
    name: "sparge",
    from: track,
    to: track + "\n  transform: translateX(1px);",
    expected: { pair: "Pixels changed outside the allowed region" },
  },
  missing: {
    file: sparge,
    name: "sparge",
    from: 'v-if="spargeFill"',
    to: 'v-if="false && spargeFill"',
    expected: { missing: ".sparge-track" },
  },
  aliases: {
    file: sparge,
    name: "sparge",
    from: radius,
    to: `--fixture-radius: var(--ha-space-2, 0.25rem);
  --fixture-space: var(--ha-border-radius-md, 0px);
  border-radius: var(--fixture-radius);
  padding-inline-start: var(--fixture-space);`,
    scenario: {
      requireBindings: true,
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
    expected: {
      tokens: ["--ha-border-radius-md", "--ha-space-2"],
      semantic: ["border-radius", "padding-inline-start"],
    },
  },
  name: {
    file: sparge,
    name: "sparge",
    from: `:aria-label="i18n.t('brew.fields.sparge_water_added')"`,
    to: "",
    expected: { pair: "Accessibility differs" },
  },
  ws: {
    file: "frontend/brewery-card.ts",
    name: "sparge",
    from: "? client.callWS(message)",
    to: `? (message.type === "brewery/brews/execute"
          ? (void client.callWS({ type: "brewery/brews/get", batch_id: "batch-1" }), client.callWS(message))
          : client.callWS(message))`,
    expected: { pair: "Unexpected WS command trace", command: "brewery/brews/get" },
  },
  neighbor: {
    ...controls.allowed,
    to: `.sparge-line > span.sparge-secondary { opacity: 0.6; }\n${readout}`,
    expected: { pair: "Pixels differ from the declared effect" },
  },
});
assert.ok(Object.hasOwn(controls, kind), "Unknown comparison control");
const { file, name, from, to, seed, edits = [{ from, to }], scenario, expected } = controls[kind];
const env = { ...process.env, GIT_INDEX_FILE: path.join(path.resolve(directory), "index") };
const git = (args, input) => execFileSync("git", args, { env, input, encoding: "utf8" }).trimEnd();

function mutate(parent, mutations, label) {
  let source = git(["show", `${parent}:${file}`]);
  for (const { from, to } of mutations) {
    assert.equal(source.split(from).length, 2, "Control must match exactly one declaration block");
    source = source.replace(from, to);
  }
  const blob = git(["hash-object", "-w", "--stdin"], source + "\n");
  git(["read-tree", parent]);
  git(["update-index", "--cacheinfo", `100644,${blob},${file}`]);
  const tree = git(["write-tree"]);
  return git([
    "-c",
    "user.name=Chromium fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    `Temporary control: ${kind} ${label}`,
  ]);
}

const controlBase = seed ? mutate(base, seed, "base") : base;
const commit = mutate(controlBase, edits, "candidate");
fs.writeFileSync(
  path.join(directory, "plan.json"),
  JSON.stringify({ scenarios: { [name]: scenario } }),
);
fs.writeFileSync(
  path.join(directory, "control.json"),
  JSON.stringify(
    {
      kind,
      name,
      target: base,
      base: controlBase,
      head: commit,
      expected,
      mutation: { file, seed, edits },
    },
    null,
    2,
  ),
);
process.stdout.write(commit + "\n");
