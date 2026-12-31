const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { lint, registry } = require("@ha-brewery/ha-css");

const css = (value) => "a {" + value + "}";
const vue = (body) => "<template><p " + body + " /></template>";
const disable =
  "/* ha-lint-disable-next-line ha-spacing -- Keep the last digit visible at 320px. */\n";
const local = "local-custom-properties";
const cases = [
  ["text-decoration:underline red", "colors"],
  ["text-decoration:overline wavy var(--ha-space-2)", "token-role"],
  ["text-decoration:underline dotted 2px var(--secondary-text-color)"],
  ["text-decoration:line-through from-font"],

  ["--ha-space-2:5px", "token-role"],
  ["--ha-spinner-size:var(--primary-color)", "token-role"],
  ["color:var(--success-color,var(--error-color))", "token-fallback"],
  ["gap:var(--ha-space-2,var(--ha-space-1))", "token-fallback"],
  ["margin:var(--ha-space-2,8px) -1rem", "spacing"],
  ["margin-top:5px", "spacing"],
  ["margin-top:8px", "spacing"],
  ["margin-top:var(--ha-border-radius-md,8px)", "token-role"],
  ["margin-top:var(--ha-space-2,5px)", "token-fallback"],
  ["margin-top:var(--ha-space-999,8px)", "token-exists"],
  ["padding:var(--ha-space-2) 5px", "spacing"],
  ["gap:calc(var(--ha-space-2) + 5px)", "spacing"],
  ["gap:var(--ha-space-2,var(--ha-border-radius-md))", "token-role"],
  ["--my-gap:5px;gap:var(--my-gap)", "spacing"],
  ["--fixture-radius:var(--ha-space-2,0.25rem);border-radius:var(--fixture-radius)", "token-role"],
  ["--x:var(--ha-space-2);gap:var(--x);--x:5px", "spacing"],
  ["--x:var(--y);--y:var(--x);gap:var(--x)", "token-role"],
  ["width:var(--missing,1em)", "token-exists"],
  ["gap:clamp(0px,min(var(--ha-space-1),-1em),1rem)", "spacing"],
  ["padding:max(0px,var(--ha-space-2,var(--ha-space-999)))", "token-exists"],
  ["padding:auto", "spacing"],
  ["border-start-end-radius:8px", "radius"],
  ["font:italic 600 14px/1.2 sans-serif", "typography"],
  ["border-inline:1px solid red", "colors"],
  ["background:rgb(0 0 0)", "colors"],
  ["color:var(--success-color,#fff)", "token-fallback"],
  ["color:var(--card-background-color)", "token-role"],
  ["outline-color:var(--ha-border-radius-md)", "token-role"],
  ["--ha-checkbox-checked-background-color:#fff", "colors"],
  [disable + "gap:0", "directive"],
  [disable.replace("ha-spacing", "ha-missing") + "gap:5px", "directive"],
  ["/* ha-lint-disable-next-line ha-spacing */\ngap:5px", "directive"],
  ["/* ha-lint-disable */\ngap:5px", "directive"],
  [disable + "gap:5px var(--ha-border-radius-md)", "token-role"],
  [disable + "gap:5px;gap:6px", "spacing"],
  ["margin-top:var(--ha-space-2,8px);padding:0 var(--ha-space-1);margin-inline:auto"],
  ["border:1px solid var(--divider-color);min-height:44px;border-radius:50%"],
  ["font:normal var(--ha-font-size-m)/20px sans-serif"],
  ["--my-gap:var(--ha-space-2);gap:calc(var(--my-gap) / 2)"],
  ["--ha-button-height:44px;min-height:var(--ha-button-height)"],
  [disable + "padding-inline:3px"],
];
for (const [value, rule] of cases) test(value, () => check([["a.css", css(value)]], rule));
function check(files, rule) {
  const errors = lint(new Map(files));
  if (rule)
    assert.ok(
      errors.some((e) => e.includes(" " + (rule === "parse" ? rule : "ha-" + rule) + " ")),
      JSON.stringify(errors),
    );
  else assert.deepEqual(errors, []);
}
test("source boundaries", () => {
  for (const [text, rule] of [
    [vue('style="margin:3px"'), "spacing"],
    [vue(":style=\"{ paddingInline: '8px' }\""), "spacing"],
    [vue(':style="{ gap: amount }"'), "spacing"],
    [vue(':style="{ [name]: amount }"'), local],
    [vue(":style=\"{ '--reading': width }\"") + "<style scoped>p{width:var(--reading)}</style>"],
    ["<script setup>el.style.setProperty('--x'+n,'0')</script>", local],
    ["<script setup>el.style.setProperty('--x',width)</script><style>p{width:var(--x)}</style>"],
    [
      vue("") +
        "<style>a{gap:0}</style>\n<style scoped>@media screen{@container (width>0px){a{& b{gap:1px}}}}</style>",
      "spacing",
    ],
    [vue("") + "<style>" + disable + "a{</style>", "parse"],
  ])
    check([["a.vue", text]], rule);
  for (const host of ["ha-button::part(button)", ".x::part(label)", "ha-checkbox::part(wa-input)"])
    check([["a.css", host + "{}"]], "component-parts");
  check([["a.css", "ha-button::part(base), ha-button::part(label) {}"]]);
  check([["a.css", "ha-input{--ha-button-height:44px}"]], "token-role");
  check([["a.ts", "el.style.cssText='padding: 3px'"]], "spacing");
  check([["a.vue", vue("v-bind=\"{ style: { color: 'red' } }\"")]], "colors");
  const owner = ["a.css", css("--other:var(--ha-space-2)")];
  for (const value of [
    "gap:var(--other,var(--ha-space-2))",
    "width:var(--other)",
    "font:var(--ha-font-size-s)/var(--other) sans-serif",
    "--other:0",
    "--other:var(--ha-space-2)",
    disable.replace("ha-spacing", "ha-" + local) + "width:var(--other)",
    "font:var(--ha-font-size-s)/var(--other) sans-serif",
  ])
    check([owner, ["b.css", css(value)]], local);
  check([owner, ["b.ts", "el.style.setProperty('--other', width)"]], local);
  check([owner, ["b.ts", "el.style.getPropertyValue('--other')"]], local);
});
const bound = (expr) => vue(`v-bind="${expr}"`);
for (const [expr, rule] of [
  ["ready ? { style: { gap: '5px' } } : {}", "spacing"],
  ["{ ...{ style: { gap: '5px' } } }", "spacing"],
  ["ready ? {} : { style: { width: 'var(--foreign)' } }", local],
  ["{ ...(ready ? {style: {'--foreign':'0'}} : {}) }", local],
  ["{style: { ...{ width: 'var(--foreign)' } } }", local],
  ["{ ...{style: compute()} }", local],
  ["merge({style:{gap:'5px'}})", local],
  ["{...{style:{...{gap:'var(--ha-space-2)'}}}}"],
  ["{ ...attrs, title, 'data-x': ready ? a : b }"],
  ["ready ? { style: { gap: 'var(--ha-space-2)' } } : { id }"],
  ["$attrs"],
])
  test("v-bind " + expr, () =>
    check(
      [
        ["a.css", css("--foreign:1px")],
        ["b.vue", bound(expr)],
      ],
      rule,
    ),
  );

test("component API uses the explicit host, never its ancestors", () => {
  for (const tag of ["ha-input", "ha-button", "div"]) {
    const rule = tag === "ha-input" ? "token-role" : undefined;
    for (const attr of [
      'style="--ha-button-height:44px"',
      ":style=\"{ '--ha-button-height': '44px' }\"",
      "v-bind=\"{...{style:{'--ha-button-height':'44px'}}}\"",
    ]) {
      check([["a.vue", `<template><${tag} ${attr}/></template>`]], rule);
    }
    check([["a.css", `:where(${tag}).x{--ha-button-height:44px}`]], rule);
  }
  check([["a.css", "div>:where(ha-input){--ha-button-height:44px}"]], "token-role");
  check([["a.css", ":where(ha-input) .child {--ha-button-height:44px}"]]);
});
test("registry matches pinned frontend", () => {
  const pin = fs.readFileSync("frontend/tests/fixtures/action-menus/ha-frontend.txt", "utf8");
  assert.equal(registry.version, pin.trim().replace(/^home-assistant-frontend==/, ""));
  for (const [name, [role, value]] of Object.entries(registry.tokens)) {
    assert.match(name, /^--[\w-]+$/);
    assert.match(
      role,
      /^(spacing|radius|typography|text|surface|divider|border|status|accent|size)$/,
    );
    if (/^--ha-(space-|border-radius-|font-size-)/.test(name)) assert.match(value, /^\d+px$/);
  }
  for (const [token, list] of Object.entries(registry.reserves))
    assert.ok(registry.tokens[token] && list.every((name) => registry.tokens[name]));
  for (const [token, host] of Object.entries(registry.hosts))
    assert.ok(registry.tokens[token] && host.startsWith("ha-"));
  for (const [name, parts] of Object.entries(registry.parts)) {
    assert.match(name, /^ha-/);
    assert.ok(parts.length && new Set(parts).size === parts.length);
  }
});
test("CLI rejects multiple unimported files without Git", (t) => {
  const cwd = fs.mkdtempSync(join(tmpdir(), "ha-css-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(join(cwd, "frontend"));
  fs.writeFileSync(join(cwd, "frontend/new.css"), "a { gap:5px }");
  fs.writeFileSync(join(cwd, "frontend/new.vue"), vue('style="color:red"'));
  const result = spawnSync(process.execPath, [join(__dirname, "cli.cjs")], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /new.css:1:5 ha-spacing/);
  assert.match(result.stderr, /new.vue:1:21 ha-colors/);
});
