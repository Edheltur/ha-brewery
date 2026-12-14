<script setup lang="ts">
import { computed, shallowRef } from "vue";
import { callBreweryWS, type HomeAssistant } from "../../websocket/home-assistant";
import { useI18n } from "../../localization";
import BreweryForm from "../brewery-form.vue";
import { gravitySample, preparation, waterVolumes } from "../examples";
import type { FormValues } from "../models.jsonschema";

import { planningTimestamp } from "../../screens/planning-date";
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

const previewRecipe = shallowRef("");
const previewStatus = shallowRef("");
let generation = 0;
const replies = shallowRef<Array<() => void>>([]);
const wallTime = shallowRef<string>();
const instant = computed(
  () => wallTime.value && planningTimestamp(wallTime.value, hass.value.config?.time_zone),
);

function change(name: string, values: FormValues) {
  if (name === "observed_at") {
    wallTime.value = typeof values.observed_at === "string" ? values.observed_at : undefined;
  }
  if (selected.value !== "Water volumes" || name !== "mash") return;
  const request = ++generation;
  const form = baseline.value;
  const recipe = previewRecipe.value;
  const volume = values.mash;
  const reserve = values.reserve;
  if (recipe && typeof volume === "number" && typeof reserve === "number") {
    const response = callBreweryWS(hass.value, {
      type: "brewery/batches/preview_scaling",
      recipe_id: recipe,
      enabled: true,
      anchor: "mash",
      volume,
      reserve,
    }).then(
      (result) => ({ sparge: result.volumes?.sparge ?? undefined }),
      () => undefined,
    );
    replies.value = [
      ...replies.value,
      async () => {
        const patch = await response;
        previewStatus.value = JSON.stringify({ request, patch, stale: request !== generation });
        if (
          patch &&
          request === generation &&
          form === baseline.value &&
          recipe === previewRecipe.value
        ) {
          form?.setNumbers(patch);
        }
      },
    ];
    return;
  }
  const simulatedReserve = replies.value.length === 0 ? 1.98765 : 2.12547;
  replies.value = [
    ...replies.value,
    () => {
      if (request === generation && form === baseline.value) {
        form?.setNumbers({ reserve: simulatedReserve });
      }
    },
  ];
}

function choose(name: keyof typeof examples) {
  selected.value = name;
  replies.value = [];
  generation += 1;
  wallTime.value = undefined;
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
    <div v-if="!experiment && selected === 'Water volumes'">
      <label>Recipe ID for live scaling <input v-model.trim="previewRecipe" /></label>
      <span class="preview-status">{{ previewStatus }}</span>
      <button v-for="(reply, index) in replies" :key="index" @click="reply">
        Deliver calculation {{ index + 1 }}
      </button>
    </div>
    <div v-if="!experiment && selected === 'Gravity sample'" class="time-result">
      {{ JSON.stringify({ wallTime, zone: hass.config?.time_zone, instant: instant ?? null }) }}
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
      show-datetime-time-zone
      @change="change"
      @confirm="confirm"
      @cancel="selected = undefined"
    />
    <output v-if="result">{{ JSON.stringify(result) }}</output>
  </div>
</template>
