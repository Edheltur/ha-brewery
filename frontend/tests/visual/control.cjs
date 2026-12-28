const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [base, directory] = process.argv.slice(2);
fs.mkdirSync(directory, { recursive: true });
assert.match(base, /^[0-9a-f]{40}$/);
const index = path.join(directory, "index.html");
fs.writeFileSync(
  index,
  '<!doctype html><meta charset="utf-8"><title>Controls</title><h1>Chromium controls</h1>',
);
const sparge = "frontend/features/brew/brew-controls.vue";
const recipeFile = "frontend/shared/components/recipe-screen.vue";
const env = { ...process.env, GIT_INDEX_FILE: path.join(path.resolve(directory), "index") };
const git = (args, input) => execFileSync("git", args, { env, input, encoding: "utf8" }).trimEnd();

const date = git(["show", "-s", "--format=%cI", base]);
Object.assign(env, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });

function mutate(parent, mutations, label) {
  const sources = new Map();
  for (const { file: target, from, to } of mutations) {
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
    `Temporary control: ${label}`,
  ]);
}

function run(script, args, negative) {
  const start = performance.now();
  const result = spawnSync(process.execPath, [path.join(__dirname, script + ".cjs"), ...args], {
    encoding: "utf8",
  });
  const log = result.stdout + result.stderr;
  console.log(script, args.join(" "), result.status, Math.round(performance.now() - start), "ms");
  for (const hit of log.match(/^Reuse verified card [a-f0-9]{40}$/gm) ?? []) console.log(hit);
  if (result.status !== (negative ? 1 : 0)) throw Error(log);
  if (negative) assert.match(log, negative);
  return result.stdout;
}
function compare(label, left, right, selection, negative, script = "compare") {
  const output = path.join(directory, label);
  fs.appendFileSync(
    index,
    `<p><a href="${label}/index.html">${label}</a> · ${negative ? "expected failure" : "expected success"}</p>`,
  );
  run(script, [left, right, ...selection, "--output", output], negative);
  const report = JSON.parse(fs.readFileSync(path.join(output, "report.json")));
  assert.ok(report.completed);
  if (!negative) {
    assert.equal(report.actualPairs, report.expectedPairs);
    assert.deepEqual(report.failures, []);
  }
  assert.ok(fs.existsSync(path.join(output, "index.html")));
  for (const pair of report.pairs) {
    if (pair.status === "incomplete") {
      if (label === "missing") assert.equal(pair.head.file, null);
      for (const frame of label === "missing" ? [pair.base] : [pair.base, pair.head]) {
        const bytes = fs.readFileSync(path.join(output, frame.file));
        assert.equal(frame.width, bytes.readUInt32BE(16));
        assert.equal(frame.height, bytes.readUInt32BE(20));
        assert.match(frame.rgba256, /^[a-f0-9]{64}$/);
      }
    }
    assert.equal(pair.base.sha, left);
    assert.equal(pair.head.sha, right);
    if (pair.status === "equal") {
      assert.equal(pair.base.file, pair.head.file);
      assert.match(pair.base.rgba256, /^[a-f0-9]{64}$/);
      assert.equal(pair.base.rgba256, pair.head.rgba256);
    }
    for (const file of [pair.base.file, pair.head.file, pair.diff].filter(Boolean))
      assert.ok(fs.existsSync(path.join(output, file)));
  }
  return report.pairs;
}
execFileSync(
  process.execPath,
  ["--test", path.join(__dirname, "../../libs/visual-tools/pixels-check.cjs")],
  { stdio: "inherit" },
);
run("behavior", [base, "recipe", "recipe"], /Duplicate check: recipe/);
const edit = (from, to, file = sparge) => ({ file, from, to });
compare(
  "duplicate",
  base,
  base,
  ["--strict", "recipe/wide", "--report", "recipe/wide"],
  /Duplicate: recipe/,
);
const literal = mutate(
  base,
  [
    edit("margin-bottom: var(--ha-space-3, 12px);", "margin-bottom: 12px;", recipeFile),
    edit(
      "align-items: baseline;\n  gap: var(--ha-space-2, 8px);",
      "align-items: baseline;\n  gap: 8px;",
    ),
  ],
  "literal",
);
const broad = [
  "recipe/wide",
  "sparge/mobile",
  "empty/stress",
  "spacing-author-preview/compact",
  "spacing-profile-invalid/mobile",
  "water-editor/light",
  "spacing-batch-overview/large",
];
const pairs = compare("equivalent", literal, base, [
  "--behavior",
  ...broad.flatMap((key) => ["--strict", key]),
]);
assert.equal(pairs.length, broad.length);
assert.equal(
  fs.readdirSync(path.join(directory, "equivalent")).filter((f) => f.endsWith(".png")).length,
  broad.length,
);
assert.equal(new Set(pairs.map((pair) => pair.key.split("/")[1])).size, 6);
const color = mutate(
  base,
  [edit(".sparge-total strong {", ".sparge-total strong {\n  color: var(--primary-text-color);")],
  "color",
);
const mixed = compare("color", base, color, [
  "--report",
  "sparge/mobile",
  "--report",
  "sparge/compact",
  "--strict",
  "recipe/wide",
]);
assert.equal(mixed.length, 3);
for (const pair of mixed.filter((item) => item.mode === "report")) {
  assert.ok(pair.reviewRequired && pair.changedPixels > 0);
  assert.equal(
    pair.head.geometry.readout.styles.color,
    pair.head.actual.dark ? "rgb(238, 238, 238)" : "rgb(34, 34, 34)",
  );
}
for (const [label, selector, target] of [
  ["shift", ".sparge-track", "track"],
  ["neighbor", ".sparge-secondary", "neighbor"],
]) {
  const shifted = mutate(
    base,
    [edit(selector + " {", selector + " {\n  transform: translateX(1px);")],
    label,
  );
  const [pair] = compare(label, base, shifted, ["--strict", "sparge/mobile"], /Strict difference/);
  assert.ok(pair.changedPixels > 0);
  assert.equal(pair.head.geometry[target].box[0] - pair.base.geometry[target].box[0], 1);
}
const subpixel = mutate(
  base,
  [edit(".sparge-secondary {", ".sparge-secondary {\n  position: relative;\n  top: 0.015625px;")],
  "geometry",
);
const [geometry] = compare(
  "geometry",
  base,
  subpixel,
  ["--strict", "sparge/mobile"],
  /Strict difference/,
);
assert.equal(geometry.changedPixels, 0);
assert.ok(geometry.geometryChanged && geometry.diff);
const missing = mutate(base, [edit('v-if="spargeFill"', 'v-if="false && spargeFill"')], "missing");
compare(
  "missing",
  base,
  missing,
  ["--report", "sparge/mobile"],
  /Missing \.sparge-track[\s\S]*Missing screenshot pairs/,
);
const unnamed = mutate(
  base,
  [edit(`:aria-label="i18n.t('brew.fields.sparge_water_added')"`, "")],
  "name",
);
run("behavior", [unnamed, "sparge"], /Missing progress name/);
const enabledWhilePending = mutate(
  base,
  [
    edit(
      ':disabled="disabled"',
      ':disabled="disabled && !pending"',
      "frontend/features/brew/brew-action-row.vue",
    ),
  ],
  "pending",
);
run(
  "behavior",
  [enabledWhilePending, "sparge"],
  /Wrong sparge command name or availability: pending/,
);
const extra = mutate(
  base,
  [
    edit(
      "? client.callWS(message)",
      `? (message.type === "brewery/brews/execute"
          ? (void client.callWS({ type: "brewery/brews/get", batch_id: "batch-1" }), client.callWS(message))
          : client.callWS(message))`,
      "frontend/brewery-card.ts",
    ),
  ],
  "ws",
);
run("behavior", [extra, "sparge"], /Unexpected WS command trace/);
// Reproduce the old viewport error in a disposable copy of the real entry point.
const probe = "viewport-" + process.pid;
const filename = path.join(__dirname, probe + ".cjs");
const source = fs.readFileSync(path.join(__dirname, "compare.cjs"), "utf8");
const broken = source.replace("width: width + 24", "width");
assert.notEqual(broken, source);
fs.writeFileSync(filename, broken, { flag: "wx" });
try {
  const [pair] = compare(
    "width",
    base,
    base,
    ["--report", "recipe/compact"],
    /environment mismatch/,
    probe,
  );
  assert.deepEqual([pair.base.actual.width, pair.head.actual.width], [296, 296]);
  console.log("Rejected 320 -> 296 on BASE and HEAD");
} finally {
  fs.unlinkSync(filename);
}
