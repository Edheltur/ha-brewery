<script setup lang="ts" generic="Value extends string">
import { computed, shallowRef } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { useHaComponents } from "../../shared/ha/ha-components";

const props = defineProps<{
  hass: HomeAssistant;
  label: string;
  value: Value;
  options: { value: Value; label: string }[];
  disabled?: boolean;
}>();
const emit = defineEmits<{ change: [value: Value] }>();
const native = shallowRef(false);
const { state } = useHaComponents(
  () => ["selector"],
  () => props.hass,
);

// HA uses an empty value to mean no selection and does not render its label.
const unspecified = "__brewery_unspecified__";
const optional = computed(() => props.options.some(({ value }) => value === ""));
const displayOptions = computed(() =>
  props.options.map((option) => (option.value === "" ? { ...option, value: unspecified } : option)),
);
const displayValue = computed(() =>
  props.value === "" && optional.value ? unspecified : props.value,
);

function change(value: unknown) {
  const domainValue = value === unspecified || value === undefined ? "" : value;
  const option = props.options.find((item) => item.value === domainValue);
  if (option) emit("change", option.value);
}
</script>

<template>
  <label>
    <span v-if="state !== 'ready' || native">{{ label }}</span>
    <ha-selector
      v-if="state === 'ready' && !native"
      :hass.prop="hass"
      :selector.prop="{ select: { options: displayOptions, mode: 'dropdown' } }"
      :value.prop="displayValue"
      :disabled.prop="disabled ?? false"
      :label.prop="label"
      :name.prop="label"
      :required.prop="!optional"
      @value-changed="change($event.detail?.value)"
    />
    <!-- ha-native-allow select | Keeps the passport picker usable before HA registration and mounted until blur -->
    <select
      v-else
      :value="displayValue"
      :disabled="disabled"
      @focus="native = true"
      @blur="native = false"
      @change="change(($event.currentTarget as HTMLSelectElement).value)"
    >
      <option v-for="option in displayOptions" :key="option.value" :value="option.value">
        {{ option.label }}
      </option>
    </select>
  </label>
</template>

<style scoped>
label {
  display: grid;
  min-inline-size: 0;
  gap: var(--ha-space-1, 4px);
}
label:has(select) {
  padding-inline: var(--ha-space-2, 8px);
  background: var(--secondary-background-color);
  border-block-end: 1px solid var(--divider-color);
  border-start-start-radius: var(--ha-border-radius-sm, 4px);
  border-start-end-radius: var(--ha-border-radius-sm, 4px);
}
label:has(select):focus-within {
  border-block-end-color: var(--primary-color);
}
label > span {
  padding-block-start: var(--ha-space-1, 4px);
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
select {
  inline-size: 100%;
  min-block-size: 32px;
  border: 0;
  font: inherit;
  color: var(--primary-text-color);
  background: transparent;
}
ha-selector {
  min-inline-size: 0;
}
</style>
