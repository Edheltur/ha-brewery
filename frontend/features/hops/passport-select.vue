<script setup lang="ts" generic="Value extends string">
import { shallowRef } from "vue";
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

function change(value: unknown) {
  const option = props.options.find((item) => item.value === value);
  if (option) emit("change", option.value);
}
</script>

<template>
  <label>
    <span v-if="state !== 'ready' || native">{{ label }}</span>
    <ha-selector
      v-if="state === 'ready' && !native"
      :hass.prop="hass"
      :selector.prop="{ select: { options, mode: 'dropdown' } }"
      :value.prop="value"
      :disabled.prop="disabled ?? false"
      :label.prop="label"
      :name.prop="label"
      :required.prop="false"
      @value-changed="change($event.detail?.value)"
    />
    <select
      v-else
      :value="value"
      :disabled="disabled"
      @focus="native = true"
      @blur="native = false"
      @change="change(($event.currentTarget as HTMLSelectElement).value)"
    >
      <option v-for="option in options" :key="option.value" :value="option.value">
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
select {
  inline-size: 100%;
  min-block-size: 44px;
  font: inherit;
  color: var(--primary-text-color);
  background: var(--card-background-color);
}
ha-selector {
  min-inline-size: 0;
}
</style>
