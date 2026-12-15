<script setup lang="ts">
import { useId } from "vue";

defineProps<{
  fieldId?: string;
  value: string;
  label?: string;
  unit?: string;
  helper?: string;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  signed?: boolean;
}>();
defineEmits<{ input: [value: string] }>();
const id = useId();
const native = !customElements.get("ha-input");
</script>

<template>
  <div v-if="native" class="native">
    <label :for="fieldId ?? id">{{ label }}</label>
    <div class="input">
      <input
        :id="fieldId ?? id"
        type="text"
        :inputmode="signed ? undefined : 'decimal'"
        :value="value"
        :disabled="disabled"
        :aria-required="required"
        :aria-invalid="Boolean(error)"
        :aria-describedby="helper || error ? id + '-help' : undefined"
        @input="$emit('input', ($event.currentTarget as HTMLInputElement).value)"
      />
      <span v-if="unit">{{ unit }}</span>
    </div>
    <small v-if="helper || error" :id="id + '-help'" :role="error ? 'alert' : undefined">{{
      error || helper
    }}</small>
  </div>
  <ha-input
    v-else
    type="text"
    appearance="outlined"
    :inputmode="signed ? undefined : 'decimal'"
    :label.prop="label"
    :value.prop="value"
    :hint.prop="helper"
    :invalid.prop="Boolean(error)"
    :validationMessage.prop="error"
    :required.prop="required ?? false"
    :disabled.prop="disabled ?? false"
    @input="$emit('input', ($event.currentTarget as HTMLInputElement).value)"
  >
    <span v-if="unit" slot="end">{{ unit }}</span>
  </ha-input>
</template>

<style scoped>
ha-input {
  display: block;
  width: 100%;
  min-width: 0;
  max-width: 100%;
}
.native label {
  display: block;
  margin-bottom: 4px;
}
.input {
  display: flex;
  align-items: center;
  gap: 8px;
}
input {
  flex: 1;
  box-sizing: border-box;
  min-width: 0;
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  font: inherit;
  color: var(--primary-text-color);
  background: var(--secondary-background-color);
  border: 1px solid var(--divider-color);
  border-radius: 8px;
}
</style>
