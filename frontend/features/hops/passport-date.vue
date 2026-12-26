<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { BreweryLocalization } from "../../shared/localization/localization";
import PassportSelect from "./passport-select.vue";
import type { HopDate } from "./hop-passport";

const props = defineProps<{
  hass: HomeAssistant;
  i18n: BreweryLocalization;
  label: string;
  value?: HopDate;
  retail?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ change: [value: HopDate | undefined] }>();
const precision = ref<HopDate["precision"]>(props.value?.precision ?? "day");
const source = ref<HopDate["source"]>(props.value?.source ?? "reported");
const translate = (key: "day" | "month" | HopDate["source"]) =>
  props.i18n.t(`hop_passport.${key}`) ?? key;
const sources = computed(() => {
  const values: HopDate["source"][] = ["label", "reported"];
  if (props.retail) values.push("retail_manufacture_assumption");
  return values.map((value) => ({ value, label: translate(value) }));
});
watch(
  () => props.value,
  (value) => {
    if (!value) return;
    precision.value = value.precision;
    source.value = value.source;
  },
);
function changeDate(value: string) {
  emit("change", value ? { precision: precision.value, value, source: source.value } : undefined);
}
function changePrecision(value: HopDate["precision"]) {
  if (precision.value === value) return;
  precision.value = value;
  changeDate(value === "month" ? (props.value?.value.slice(0, 7) ?? "") : "");
}
</script>

<template>
  <fieldset>
    <legend>{{ label }}</legend>
    <PassportSelect
      :hass="hass"
      :label="i18n.t('hop_passport.precision') ?? 'Date precision'"
      :value="precision"
      :options="[
        { value: 'day', label: translate('day') },
        { value: 'month', label: translate('month') },
      ]"
      :disabled="disabled"
      @change="changePrecision"
    />
    <input
      :aria-label="label"
      :type="precision === 'month' ? 'month' : 'date'"
      :value="value?.value ?? ''"
      :disabled="disabled"
      @input="changeDate(($event.currentTarget as HTMLInputElement).value)"
    />
    <PassportSelect
      v-if="value"
      :hass="hass"
      :label="i18n.t('hop_passport.source') ?? 'Source'"
      :value="source"
      :options="sources"
      :disabled="disabled"
      @change="
        source = $event;
        changeDate(value.value);
      "
    />
  </fieldset>
</template>

<style scoped>
fieldset {
  display: grid;
  gap: var(--ha-space-2, 8px);
  min-inline-size: 0;
  border: 1px solid var(--divider-color);
  padding: var(--ha-space-2, 8px);
  margin: 0;
}
input {
  box-sizing: border-box;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 44px;
  font: inherit;
  color: var(--primary-text-color);
  background: var(--card-background-color);
}
</style>
