<script setup lang="ts">
import { watch, useId, useTemplateRef } from "vue";

defineOptions({ inheritAttrs: false });

const props = defineProps<{
  fieldId?: string;
  value: string;
  label?: string;
  accessibleLabel?: string;
  unit?: string;
  helper?: string;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  signed?: boolean;
  restoreFocus?: boolean;
  draftFocusName?: string;
}>();
defineEmits<{ input: [value: string] }>();
const id = useId();
const native = !customElements.get("ha-input");
const control = useTemplateRef<HTMLElement & { updateComplete?: Promise<unknown> }>("control");
watch(
  [control, () => props.disabled],
  async ([element, disabled]) => {
    if (!props.restoreFocus || !element || disabled || restored) return;
    await element.updateComplete;
    if (!element.isConnected || props.disabled || !props.restoreFocus || restored) return;
    restored = true;
    element.focus();
  },
  { flush: "post" },
);
let restored = false;
</script>

<template>
  <div v-if="native" class="native" v-bind="{ ...$attrs, 'data-draft-focus': draftFocusName }">
    <label v-if="label" :for="fieldId ?? id">{{ label }}</label>
    <div class="input">
      <input
        ref="control"
        :id="fieldId ?? id"
        type="text"
        :inputmode="signed ? undefined : 'decimal'"
        :value="value"
        :disabled="disabled"
        :aria-label="accessibleLabel"
        :aria-required="required"
        :aria-invalid="Boolean(error)"
        :aria-describedby="
          [helper && id + '-help', error && id + '-error'].filter(Boolean).join(' ') || undefined
        "
        @input="$emit('input', ($event.currentTarget as HTMLInputElement).value)"
      />
      <span v-if="unit">{{ unit }}</span>
    </div>
    <small v-if="helper" :id="id + '-help'" class="helper">{{ helper }}</small>
    <small v-if="error" :id="id + '-error'" role="alert">{{ error }}</small>
  </div>
  <ha-input
    v-else
    ref="control"
    v-bind="{
      ...$attrs,
      'data-draft-focus': draftFocusName,
      'accessible-label': accessibleLabel,
    }"
    type="text"
    appearance="outlined"
    :inputmode="signed ? undefined : 'decimal'"
    :label.prop="label"
    :value.prop="value"
    :hint.prop="error ? undefined : helper"
    :invalid.prop="Boolean(error)"
    :validationMessage.prop="error"
    :required.prop="required ?? false"
    :disabled.prop="disabled ?? false"
    @input="$emit('input', ($event.currentTarget as HTMLInputElement).value)"
  >
    <span v-if="unit" slot="end">{{ unit }}</span>
  </ha-input>
  <small v-if="!native && error && helper" class="helper">{{ helper }}</small>
</template>

<style scoped>
.helper {
  display: block;
  color: var(--secondary-text-color);
  margin-block-start: 4px;
}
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
