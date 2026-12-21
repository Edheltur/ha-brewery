const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [kind, base, directory] = process.argv.slice(2);
assert.match(base, /^[0-9a-f]{40}$/);
const sparge = "frontend/screens/brew-controls.vue";
const recipeFile = "frontend/screens/recipe-screen.vue";
const heading = "ha-card.card > .heading";
const navigation = "ha-card.card > .navigation";
const spacing = { token: "--ha-space-3", initial: "12px", changed: "15px" };
const equivalent = {
  file: recipeFile,
  name: "recipe",
  seed: [
    {
      from: ["gap: 4px 8px;", "gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);"],
      to: "gap: 12px;",
    },
    {
      from: [
        ".status {\n  margin-block: 12px;",
        ".status {\n  margin-block: var(--ha-space-3, 12px);",
      ],
      to: ".status {\n  margin-bottom: 12px;",
    },
    {
      from: [
        ".heading {\n  margin-bottom: 12px;",
        ".heading {\n  margin-bottom: var(--ha-space-3, 12px);",
      ],
      to: ".heading {\n  margin-bottom: 12px;",
    },
  ],
  edits: [
    {
      from: ".heading {\n  margin-bottom: 12px;",
      to: ".heading {\n  margin-bottom: var(--ha-space-3, 12px);",
    },
    { from: "gap: 12px;", to: "gap: var(--ha-space-3, 12px);" },
  ],
  plan: {
    mechanical: [
      {
        id: "recipe-heading",
        file: recipeFile,
        block: 0,
        rule: ".heading",
        selector: heading,
        property: "margin-bottom",
        token: spacing.token,
        value: "12px",
      },
      {
        id: "recipe-navigation",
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
    scenarios: {
      recipe: {
        mechanicalIds: ["recipe-heading", "recipe-navigation"],
        requireBindings: true,
        bindings: [
          { selector: heading, roles: { "margin-bottom": spacing } },
          { selector: navigation, roles: { "row-gap": spacing, "column-gap": spacing } },
        ],
      },
    },
  },
};
const stageGap = { token: "--ha-space-2", initial: "8px", changed: "11px" };
const packageControl = {
  ...equivalent,
  names: ["recipe", "sparge"],
  seed: [
    ...equivalent.seed,
    {
      file: sparge,
      from: [
        "align-items: baseline;\n  gap: 8px;\n}\n.stage h3",
        "align-items: baseline;\n  gap: var(--ha-space-2, 8px);\n}\n.stage h3",
      ],
      to: "align-items: baseline;\n  gap: 8px;\n}\n.stage h3",
    },
  ],
  edits: [
    ...equivalent.edits,
    {
      file: sparge,
      from: "align-items: baseline;\n  gap: 8px;\n}\n.stage h3",
      to: "align-items: baseline;\n  gap: var(--ha-space-2, 8px);\n}\n.stage h3",
    },
  ],
  plan: {
    ...equivalent.plan,
    mechanical: [
      ...equivalent.plan.mechanical,
      {
        id: "sparge-stage",
        file: sparge,
        block: 0,
        rule: ".stage",
        selector: ".stage",
        property: "gap",
        token: stageGap.token,
        value: "8px",
      },
    ],
    scenarios: {
      ...equivalent.plan.scenarios,
      sparge: {
        mechanicalIds: ["sparge-stage"],
        bindings: [{ selector: ".stage", roles: { "row-gap": stageGap, "column-gap": stageGap } }],
      },
    },
  },
};
const controls = {
  equivalent: packageControl,
  "missing-assignment": {
    ...packageControl,
    plan: { ...packageControl.plan, scenarios: equivalent.plan.scenarios },
    expected: { unassigned: "sparge-stage" },
  },
  "wrong-binding": {
    ...equivalent,
    plan: {
      ...equivalent.plan,
      scenarios: {
        recipe: {
          ...equivalent.plan.scenarios.recipe,
          bindings: equivalent.plan.scenarios.recipe.bindings.slice(1),
        },
      },
    },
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
const {
  file,
  name,
  names = [name],
  from,
  to,
  seed,
  edits = [{ from, to }],
  scenario,
  plan = { scenarios: { [name]: scenario } },
  expected,
} = controls[kind];
const env = { ...process.env, GIT_INDEX_FILE: path.join(path.resolve(directory), "index") };
const git = (args, input) => execFileSync("git", args, { env, input, encoding: "utf8" }).trimEnd();

// The omitted-assignment control changes only the plan, so it reuses both commit identities.
const mutationKind = kind === "missing-assignment" ? "equivalent" : kind;
const date = git(["show", "-s", "--format=%cI", base]);
Object.assign(env, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });

function mutate(parent, mutations, label) {
  const sources = new Map();
  for (const { file: target = file, from, to } of mutations) {
    const source = sources.get(target) ?? git(["show", `${parent}:${target}`]);
    const matches = [from].flat().filter((literal) => source.includes(literal));
    assert.equal(matches.length, 1, "Control must select one source spelling");
    assert.equal(
      source.split(matches[0]).length,
      2,
      "Control must match exactly one declaration block",
    );
    sources.set(target, source.replace(matches[0], to));
  }
  git(["read-tree", parent]);
  for (const [target, source] of sources) {
    const blob = git(["hash-object", "-w", "--stdin"], source + "\n");
    git(["update-index", "--cacheinfo", `100644,${blob},${target}`]);
  }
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
    `Temporary control: ${mutationKind} ${label}`,
  ]);
}

const controlBase = seed ? mutate(base, seed, "base") : base;
const commit = mutate(controlBase, edits, "candidate");
fs.writeFileSync(path.join(directory, "plan.json"), JSON.stringify(plan));
fs.writeFileSync(
  path.join(directory, "control.json"),
  JSON.stringify(
    {
      kind,
      name,
      names,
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
