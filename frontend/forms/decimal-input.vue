<script setup lang="ts">
import { computed, nextTick, shallowRef, watch, watchPostEffect, useId, useTemplateRef } from "vue";

defineOptions({ inheritAttrs: false });

const props = defineProps<{
  fieldId?: string;
  value: string;
  label?: string;
  accessibleLabel?: string;
  unit?: string;
  helper?: string;
  describedBy?: string;
  compact?: boolean;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  signed?: boolean;
  restoreFocus?: boolean;
  draftFocusName?: string;
}>();
defineEmits<{ input: [value: string] }>();
const id = useId();
const hasHaInput = Boolean(customElements.get("ha-input"));
const canDescribeAcrossRoots = "ariaDescribedByElements" in document.createElement("input");
const useNativeDescription = shallowRef(false);
const native = computed(
  () =>
    !hasHaInput ||
    Boolean(props.describedBy && (!canDescribeAcrossRoots || useNativeDescription.value)),
);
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
// The focusable HA input lives inside two shadow roots. Element references
// can reach the shared method text in the enclosing form's root.
watchPostEffect(async (onCleanup) => {
  const host = control.value;
  const ids = props.describedBy;
  const error = props.error;
  if (native.value || !host || !ids) return;
  let current = true;
  onCleanup(() => {
    current = false;
  });
  await host.updateComplete;
  const inner = host.shadowRoot?.querySelector<
    HTMLElement & {
      updateComplete?: Promise<unknown>;
    }
  >("wa-input");
  await inner?.updateComplete;
  if (!current || !host.isConnected) return;
  const input = inner?.shadowRoot?.querySelector("input");
  if (!input || !("ariaDescribedByElements" in input)) {
    const focused = host.matches(":focus-within");
    useNativeDescription.value = true;
    if (focused) {
      await nextTick();
      if (control.value instanceof HTMLInputElement && !props.disabled)
        control.value.focus({ preventScroll: true });
    }
    return;
  }
  const root = host.getRootNode() as Document | ShadowRoot;
  const method = ids.split(" ").map((id) => root.getElementById(id));
  const validation = error ? inner?.shadowRoot?.querySelector('[part="hint"]') : null;
  const ownDescription = input.getAttribute("aria-describedby");
  input.ariaDescribedByElements = [validation, ...method].filter((element): element is Element =>
    Boolean(element),
  );
  onCleanup(() => {
    input.ariaDescribedByElements = null;
    if (ownDescription !== null) input.setAttribute("aria-describedby", ownDescription);
  });
});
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
          [describedBy, helper && id + '-help', error && id + '-error'].filter(Boolean).join(' ') ||
          undefined
        "
        @input="$emit('input', ($event.currentTarget as HTMLInputElement).value)"
      />
      <span v-if="unit">{{ unit }}</span>
    </div>
    <small v-if="helper" :id="id + '-help'" class="helper">{{ helper }}</small>
    <small v-if="error" :id="id + '-error'" role="alert">{{ error }}</small>
  </div>
  <label v-if="!native && compact && label" class="compact-label" @click="control?.focus()">
    {{ label }}<span v-if="required" aria-hidden="true">*</span>
  </label>
  <ha-input
    v-if="!native"
    ref="control"
    v-bind="{
      ...$attrs,
      'data-draft-focus': draftFocusName,
      'accessible-label': accessibleLabel ?? (compact ? label : undefined),
    }"
    type="text"
    appearance="outlined"
    :inputmode="signed ? undefined : 'decimal'"
    :class="{ compact }"
    :label.prop="compact ? undefined : label"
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
ha-input.compact::part(wa-base) {
  min-height: 44px;
}
.compact-label,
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
