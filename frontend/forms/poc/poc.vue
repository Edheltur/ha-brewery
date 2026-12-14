<script setup lang="ts">
import { computed, shallowRef } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { useI18n } from "../../localization";
import BreweryForm from "../brewery-form.vue";
import { gravitySample, preparation, waterVolumes } from "../examples";
import type { FormValues } from "../models.jsonschema";

import NativeInputs from "./native-inputs.vue";

const experiment = shallowRef(true);
const baseline = shallowRef<InstanceType<typeof BreweryForm>>();
const props = defineProps<{ hass: HomeAssistant }>();
const examples = {
  "Water volumes": waterVolumes,
  Preparation: preparation,
  "Gravity sample": gravitySample,
};
const selected = shallowRef<keyof typeof examples>();
const language = shallowRef<string>();
const hass = computed(() => ({ ...props.hass, language: language.value ?? props.hass.language }));
const i18n = useI18n(() => hass.value.language);
const result = shallowRef<FormValues>();
const errors = shallowRef<Record<string, string>>();
const rejectNext = shallowRef(false);
const pending = shallowRef(false);

function choose(name: keyof typeof examples) {
  selected.value = name;
  result.value = undefined;
  errors.value = undefined;
}

function confirm(values: FormValues) {
  if (rejectNext.value) {
    rejectNext.value = false;
    pending.value = true;
    return;
  }
  errors.value = undefined;
  result.value = values;
}
function rejectSubmission() {
  pending.value = false;
  errors.value = { base: "ui.form.invalid" };
}
</script>

<template>
  <div style="padding: 16px">
    <div style="display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px">
      <button
        v-for="(_, name) in examples"
        :key="name"
        :disabled="pending"
        @click="
          experiment = false;
          choose(name);
        "
      >
        {{ name }}
      </button>
      <button @click="experiment = !experiment">Candidate controls / existing form</button>
      <button @click="language = hass.language === 'ru' ? 'en' : 'ru'">EN / RU</button>
      <label><input v-model="rejectNext" type="checkbox" />Reject next submission</label>
      <button
        v-if="!experiment && selected === 'Water volumes'"
        :disabled="pending"
        @click="baseline?.setNumbers({ reserve: 2.12547 })"
      >
        Update reserve via setNumbers
      </button>
      <button v-if="pending" @click="rejectSubmission">Return server error</button>
    </div>
    <NativeInputs v-if="experiment" :hass="hass" />
    <BreweryForm
      v-else-if="selected"
      ref="baseline"
      :key="selected"
      :definition="examples[selected]"
      :hass="hass"
      :i18n="i18n"
      :errors="errors"
      :pending="pending"
      @confirm="confirm"
      @cancel="selected = undefined"
    />
    <output v-if="result">{{ JSON.stringify(result) }}</output>
  </div>
</template>
