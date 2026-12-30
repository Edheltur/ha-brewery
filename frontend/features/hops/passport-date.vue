<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from "vue";
import { validCalendar, type HopDate } from "./hop-passport";

const props = defineProps<{
  label: string;
  precision: HopDate["precision"];
  clearLabel: string;
  formatHint: string;
  hint?: string;
  value?: HopDate;
  disabled?: boolean;
}>();
const emit = defineEmits<{
  change: [value: HopDate | undefined];
  validity: [valid: boolean];
}>();
const clearIcon =
  "M18 7.41 16.59 6 12 10.59 7.41 6 6 7.41 10.59 12 6 16.59 7.41 18 12 13.41 16.59 18 18 16.59 13.41 12z";
const input = useTemplateRef<HTMLInputElement>("input");
const invalid = ref(false);
const inputType = computed(() => (props.precision === "day" ? "date" : "month"));
onMounted(() => {
  // A native month input owns its segmented draft, including a partial value
  // that Chromium exposes as an empty string with badInput set.
  if (input.value) input.value.value = props.value?.value ?? "";
});

function setValidity(valid: boolean) {
  invalid.value = !valid;
  emit("validity", valid);
}

function change(event: Event) {
  const field = event.currentTarget as HTMLInputElement;
  const valid =
    field.validity.valid &&
    (!field.value ||
      (field.value.length === (props.precision === "day" ? 10 : 7) && validCalendar(field.value)));
  setValidity(valid);
  if (!valid || field.value === (props.value?.value ?? "")) return;
  if (!field.value) emit("change", undefined);
  else emit("change", { precision: props.precision, value: field.value, source: "reported" });
}

function clear() {
  if (input.value) input.value.value = "";
  setValidity(true);
  emit("change", undefined);
  input.value?.focus();
}
</script>

<template>
  <div class="date-field">
    <div class="date-row">
      <label>
        <span>{{ label }} · {{ formatHint }}</span>
        <!-- ha-native-allow input[:type=inputType] | Native segmented calendar preserves partial keyboard edits for harvest and storage dates -->
        <input
          ref="input"
          :type="inputType"
          :aria-invalid="invalid"
          :aria-label="label"
          :disabled="disabled"
          @input="change"
          @blur="change"
        />
      </label>
      <ha-icon-button
        :path="clearIcon"
        :label="`${clearLabel} · ${label}`"
        :title="clearLabel"
        :disabled.prop="Boolean(disabled || (!value && !invalid))"
        @click="clear"
      />
    </div>
    <small v-if="hint">{{ hint }}</small>
  </div>
</template>

<style scoped>
.date-field,
label {
  display: grid;
  gap: var(--ha-space-1, 4px);
  min-inline-size: 0;
}
.date-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  --ha-icon-button-size: 44px;
}
label {
  background: var(--secondary-background-color);
  border-block-end: 1px solid var(--divider-color);
  border-start-start-radius: var(--ha-border-radius-sm, 4px);
  border-start-end-radius: var(--ha-border-radius-sm, 4px);
  padding-inline: var(--ha-space-2, 8px);
}
label:focus-within {
  border-block-end-color: var(--primary-color);
}
label:has([aria-invalid="true"]) {
  border-block-end-color: var(--error-color);
}
label span {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
  padding-block-start: var(--ha-space-1, 4px);
}
input {
  box-sizing: border-box;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 32px;
  font: inherit;
  color: var(--primary-text-color);
  background: transparent;
  border: 0;
}
</style>
