const assert = require("node:assert/strict");
const test = require("node:test");
const { lintWaitingText } = require("./waiting-text.cjs");

const lint = (template, path = "frontend/feature.vue") =>
  lintWaitingText(new Map([[path, `<template>${template}</template>`]]));

test("rejects visible waiting text and waiting text substituted for a value", () => {
  for (const template of [
    '<p role="status">Загрузка…</p>',
    "<div>Loading...</div>",
    '<dd>{{ pending ? t("ui.states.loading") : liters }}</dd>',
    "<span v-text=\"hass.localize('ui.common.loading')\" />",
    "<ha-input :value=\"pending ? 'Calculating…' : amount\" />",
  ])
    assert.equal(lint(template).length, 1, template);
});

test("accepts accessible names and scoped initial and screen reader messages", () => {
  assert.deepEqual(
    lint(`
      <span class="visually-hidden" role="status">{{ t("ui.states.loading") }}</span>
      <ha-button :aria-label="t('ui.states.loading')">Retry</ha-button>
      <BrewOperationRow :status="t('ui.states.loading')" />
      <dd>{{ pending ? "—" : liters }}</dd>
    `),
    [],
  );
  const path = "frontend/shared/components/recipe-screen.vue";
  const initial =
    '<div v-if="initial && showLoader" class="status loading">{{ hass.localize("ui.common.loading") }}</div>';
  assert.deepEqual(lint(initial, path), []);
  assert.equal(lint(initial).length, 1);
  assert.equal(lint(initial + '<p>{{ t("ui.states.loading") }}</p>', path).length, 1);
  assert.equal(lint('<span :class="maybeHidden">Saving…</span>').length, 1);
});
