const assert = require("node:assert/strict");
const test = require("node:test");
const { lintWaitingText } = require("./waiting-text.cjs");

const lint = (template, path = "frontend/feature.vue") =>
  lintWaitingText(new Map([[path, `<template>${template}</template>`]]));

test("rejects visible waiting text and waiting text substituted for a value", () => {
  for (const template of [
    '<p role="status">Загрузка…</p>',
    "<div>Loading...</div>",
    '<p role="status">Adding items…</p>',
    '<p role="status">Добавление покупок…</p>',
    '<ha-button label="Adding preparation tasks…" />',
    "<span>{{ 'Добавляем задачи подготовки…' }}</span>",
    '<dd>{{ pending ? t("ui.states.loading") : liters }}</dd>',
    "<span v-text=\"hass.localize('ui.common.loading')\" />",
    '<ha-input value="Loading…" />',
    '<ha-button label="Расчёт диапазона сценариев…" />',
    "<small>Calculating scenario range…</small>",
    '<div class="visually-hidden"><small>{{ t("hop_plan.searching") }}</small></div>',
    "<ha-input :value=\"pending ? 'Calculating…' : amount\" />",
  ])
    assert.equal(lint(template).length, 1, template);
});

test("rejects every removed waiting key and its exact RU and EN wording", () => {
  const keys = [
    "ui.states.loading",
    "ui.planning.grain_preview_pending",
    "hop_plan.searching",
    "hop_plan.range_pending",
    "hop_plan.preview_initial",
    "hop_plan.preview_updating",
    "hop_passport.observation_refreshing",
    "water.messages.profile_checking",
    "brew.hop_refinement.calculate",
    "brew.hop_refinement.save",
    "brew.fermentation.checking",
    "brew.fermentation.working",
    "brew.report.hops.pending",
    "brew.report.hops.checking",
  ];
  for (const key of keys) {
    assert.equal(lint(`<small>{{ t("${key}") }}</small>`).length, 1, key);
    assert.equal(lint(`<small v-text="pending ? t('${key}') : result" />`).length, 1, key);
    for (const language of ["en", "ru"]) {
      const locale = require(`../../../custom_components/brewery/data/locales/${language}.json`);
      const message = key.split(".").reduce((entry, name) => entry[name], locale);
      for (const template of [
        `<small>${message}</small>`,
        `<ha-input value="${message}" />`,
        `<ha-button label="${message}" />`,
      ])
        assert.equal(lint(template).length, 1, template);
    }
  }
});

test("accepts accessible names and scoped initial and screen reader messages", () => {
  assert.deepEqual(
    lint(`
      <ha-button :aria-label="t('ui.states.loading')">Retry</ha-button>
      <dd>{{ pending ? "—" : liters }}</dd>
    `),
    [],
  );
  const status = `<BrewOperationRow :status="i18n.t('ui.states.loading')" />`;
  assert.deepEqual(lint(status, "frontend/features/brew/brew-addition-row.vue"), []);
  assert.equal(lint(status).length, 1);
  const path = "frontend/shared/components/recipe-screen.vue";
  const initial =
    '<div v-if="initial && showLoader" class="status loading">{{ hass.localize("ui.common.loading") }}</div>';
  assert.deepEqual(lint(initial, path), []);
  assert.equal(lint(initial).length, 1);
  assert.equal(lint(initial + '<p>{{ t("ui.states.loading") }}</p>', path).length, 1);
  assert.equal(lint('<span :class="maybeHidden">Saving…</span>').length, 1);
});
