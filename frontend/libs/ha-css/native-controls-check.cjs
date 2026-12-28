const assert = require("node:assert/strict");
const { test } = require("node:test");
const { lintNativeControls } = require("./native-controls.cjs");

function lint(template) {
  return lintNativeControls(new Map([["fixture.vue", `<template>\n${template}\n</template>`]]));
}
function allow(signature, reason) {
  return `<!-- ha-native-allow ${signature} | ${reason} -->`;
}

test("reports native controls even with valid styles, and points to their source", () => {
  for (const [markup, tag] of [
    ['<button style="color: var(--primary-text-color)" />', "button"],
    ['<input type="number" />', "input"],
    ['<input type="checkbox" />', "input"],
    ['<input :type="arbitraryType" />', "input"],
    ["<select />", "select"],
    ["<textarea />", "textarea"],
    ["<details />", "details"],
    ["<summary />", "summary"],
  ]) {
    const errors = lint(markup);
    assert.equal(errors.length, 1, markup);
    assert.match(errors[0], new RegExp(`^fixture\\.vue:2:1 ha-native-controls: <${tag}>.*use `));
  }
});

test("ignores HA controls, neutral markup, and tags in comments and strings", () => {
  assert.deepEqual(
    lint(`
      <!-- <button /> -->
      <div :title="'<select />'">
        <a href="#">Link</a><svg><path /></svg>
        <form><fieldset><label>Value</label><DecimalInput /><ha-input /></fieldset></form>
        <ha-button /><ha-select /><ha-textarea /><ha-expansion-panel />
        <ul><li>Item</li></ul><table><tbody><tr><td>Cell</td></tr></tbody></table>
        <component :is="section ? 'h3' : 'h2'" />
      </div>`),
    [],
  );
});

test("checks static is and literal result branches, including nested branches", () => {
  for (const markup of [
    '<component is="button" />',
    `<component :is="'button'" />`,
    `<component :is="ready ? 'ha-button' : 'button'" />`,
    `<component :is="ready ? 'ha-button' : fallback || (allowed && 'button')" />`,
    '<component :is="`button`" />',
  ]) {
    assert.equal(lint(markup).length, 1, markup);
    assert.match(lint(markup)[0], /<button>/);
  }
  assert.equal(lint(`<component :is="ready ? 'input' : 'select'" />`).length, 2);
});

test("accepts the two focus-preserving actions and the narrowed date row locally", () => {
  const expression = "nativeActions ? 'button' : 'ha-button'";
  const action = allow(`component[is=${expression}] -> button`, "Keep focus while HA loads");
  const calendar = allow("input[:type=row.type]", "Date row is date or datetime-local");
  const markup = `
    ${action}
    <component :is="${expression}" v-if="action === 'confirm'" :type="nativeActions ? 'submit' : 'button'" />
    ${action}
    <component :is="${expression}" v-else-if="action === 'cancel'" type="button" />
    <template v-if="row.control === 'date'">${calendar}<input :type="row.type" /></template>`;
  assert.deepEqual(lint(markup), []);
  assert.equal(lint(markup + '<input :type="row.type" />').length, 1);
  assert.equal(lint(markup.replace(action, "")).length, 1);
});

test("exceptions expire and do not cover another node or branch", () => {
  const file = allow("input[type=file][hidden]", "Hidden import picker");
  assert.deepEqual(lint(`${file}<input type="file" hidden />`), []);
  assert.equal(lint(`${file}<input type="file" />`).length, 2);
  assert.equal(lint(`${file}<ha-input />`).length, 1);
  assert.equal(lint(`${file}<label><input type="file" hidden /></label>`).length, 2);
  assert.equal(lint(`${allow("button", "")}<button />`).length, 2);
  assert.equal(lint(`${allow("button", "Fallback")}<button /><button />`).length, 1);

  const expression = "ready ? 'input' : 'button'";
  const markup = `${allow(`component[is=${expression}] -> button`, "Fallback")}
    <component :is="${expression}" />`;
  assert.equal(lint(markup).length, 1);
  assert.match(lint(markup)[0], /<input>/);
  const duplicate = "ready ? 'button' : 'button'";
  assert.equal(
    lint(
      `${allow(`component[is=${duplicate}] -> button`, "Fallback")}<component :is="${duplicate}" />`,
    ).length,
    3,
  );
});

test("checks transparent TypeScript wrappers in dynamic component selection", () => {
  function lintTs(expression) {
    const source = `<script setup lang="ts">
      const ready = true;
      const fallback: string | undefined = undefined;
    </script>
    <template><component :is="${expression}" /></template>`;
    return lintNativeControls(new Map([["fixture.vue", source]]));
  }

  for (const [expression, tag] of [
    ["'button' as const", "button"],
    ["ready ? 'ha-select' : (fallback || ('select'!))", "select"],
    ["ready ? (fallback ?? ('textarea' satisfies string)) : 'ha-textarea'", "textarea"],
  ]) {
    const errors = lintTs(expression);
    assert.equal(errors.length, 1, expression);
    assert.ok(errors[0].includes(`<${tag}>`), errors[0]);
  }
  assert.deepEqual(lintTs("ready ? ('ha-button' as const)! : ('ha-select' satisfies string)"), []);
});

test("hidden radio exceptions require a static visually-hidden class token", () => {
  const comment = allow("input[type=radio][class~=visually-hidden]", "Hidden water profile radio");
  const radio = `<input type="radio" :class="{ selected }" class="tile visually-hidden" />`;
  assert.deepEqual(lint(`${comment}${radio}`), []);
  for (const markup of [
    radio.replace(' class="tile visually-hidden"', ""),
    `<input type="radio" :class="show ? ' visually-hidden ' : ''" />`,
  ]) {
    const errors = lint(`${comment}${markup}`);
    assert.equal(errors.length, 2, markup);
    assert.match(errors[0], /invalid or unused exception/);
    assert.match(errors[1], /<input> \(input\[type=radio\]\);/);
  }
});
