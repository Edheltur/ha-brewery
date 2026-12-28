<script setup lang="ts">
import { onMounted, ref, useTemplateRef } from "vue";
import { validCalendar, type HopDate } from "./hop-passport";

const props = defineProps<{
  label: string;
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
const input = useTemplateRef<HTMLInputElement>("input");
const invalid = ref(false);
const original = props.value;
onMounted(() => {
  // A native month input owns its segmented draft, including a partial value
  // that Chromium exposes as an empty string with badInput set.
  if (input.value) input.value.value = original?.value.slice(0, 7) ?? "";
});

function setValidity(valid: boolean) {
  invalid.value = !valid;
  emit("validity", valid);
}

function change(event: Event) {
  const field = event.currentTarget as HTMLInputElement;
  const valid =
    field.validity.valid &&
    (!field.value || (field.value.length === 7 && validCalendar(field.value)));
  setValidity(valid);
  if (!valid || field.value === (props.value?.value.slice(0, 7) ?? "")) return;
  if (!field.value) emit("change", undefined);
  else if (field.value === original?.value.slice(0, 7)) emit("change", original);
  else emit("change", { precision: "month", value: field.value, source: "reported" });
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
    <label>
      <span>{{ label }} · {{ formatHint }}</span>
      <!-- ha-native-allow input[type=month] | Native month calendar preserves partial keyboard edits for harvest and storage dates -->
      <input
        ref="input"
        type="month"
        pattern="[0-9]{4}-[0-9]{2}"
        placeholder="YYYY-MM"
        :aria-invalid="invalid"
        :aria-label="label"
        :disabled="disabled"
        @input="change"
        @blur="change"
      />
    </label>
    <small v-if="hint">{{ hint }}</small>
    <ha-button
      v-if="value || invalid"
      type="button"
      appearance="plain"
      :aria-label="`${clearLabel} · ${label}`"
      :disabled.prop="disabled ?? false"
      @click="clear"
      >{{ clearLabel }}</ha-button
    >
  </div>
</template>

<style scoped>
.date-field,
label {
  display: grid;
  gap: var(--ha-space-1, 4px);
  min-inline-size: 0;
}
ha-button {
  justify-self: start;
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
