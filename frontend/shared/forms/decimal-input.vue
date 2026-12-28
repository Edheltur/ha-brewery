<script setup lang="ts">
import {
  computed,
  nextTick,
  onScopeDispose,
  shallowRef,
  watch,
  watchPostEffect,
  useId,
  useTemplateRef,
} from "vue";

defineOptions({ inheritAttrs: false });

const props = defineProps<{
  fieldId?: string;
  focusTarget?: boolean;
  value: string;
  label?: string;
  accessibleLabel?: string;
  unit?: string;
  fitReading?: boolean;
  headingHeight?: number;
  stackLabel?: boolean;
  helper?: string;
  describedBy?: string;
  pairInvalid?: boolean;
  error?: string;
  deferredError?: string;
  required?: boolean;
  disabled?: boolean;
  signed?: boolean;
  restoreFocus?: boolean;
  draftFocusName?: string;
  upgradeHaInput?: boolean;
  appearance?: "outlined" | "material";
}>();
const emit = defineEmits<{
  input: [value: string];
  readingWidth: [width: number];
  labelHeight: [height: number];
}>();
const id = useId();
const blurred = shallowRef(false);
const error = computed(() => props.error ?? (blurred.value ? props.deferredError : undefined));
watch(
  () => props.deferredError,
  (message) => {
    if (!message) blurred.value = false;
  },
);
const hasHaInput = shallowRef(Boolean(customElements.get("ha-input")));
let alive = true;
onScopeDispose(() => {
  alive = false;
});
if (props.upgradeHaInput && !hasHaInput.value) {
  void customElements.whenDefined("ha-input").then(() => {
    if (alive) hasHaInput.value = true;
  });
}
const usingFocusedFallback = shallowRef(false);
const canDescribeAcrossRoots = "ariaDescribedByElements" in document.createElement("input");
const useNativeDescription = shallowRef(false);
const native = computed(
  () =>
    !hasHaInput.value ||
    usingFocusedFallback.value ||
    Boolean(props.describedBy && (!canDescribeAcrossRoots || useNativeDescription.value)),
);
const frame = useTemplateRef<HTMLElement>("frame");
const measure = useTemplateRef<HTMLElement>("measure");
const measureValue = useTemplateRef<HTMLElement>("measureValue");
const stackedLabel = useTemplateRef<HTMLElement>("stackedLabel");
const needsStack = shallowRef(false);
const stacked = computed(() => props.stackLabel || needsStack.value);
const readingWidth = shallowRef(0);
watchPostEffect((onCleanup) => {
  const box = frame.value;
  const content = measure.value;
  const reading = measureValue.value;
  if (!box || !content || !reading || typeof ResizeObserver === "undefined") return;
  // The clipped measurement is independent of the current layout and keeps
  // the same native input mounted when the value or available space changes.
  const label = props.stackLabel ? stackedLabel.value : null;
  const observer = new ResizeObserver(() => {
    if (!box.clientWidth) return;
    if (label) emit("labelHeight", label.offsetHeight);
    needsStack.value = Boolean(props.label || props.unit) && content.offsetWidth > box.clientWidth;
    const probe = getComputedStyle(content);
    const minWidth =
      reading.offsetWidth +
      content.offsetWidth -
      content.clientWidth +
      parseFloat(probe.paddingInlineStart) +
      parseFloat(probe.paddingInlineEnd);
    if (minWidth !== readingWidth.value) {
      readingWidth.value = minWidth;
      emit("readingWidth", minWidth);
    }
  });
  observer.observe(box);
  observer.observe(content);
  observer.observe(reading);
  if (label) {
    // Observe the text itself so a reserved heading height cannot prevent it shrinking.
    observer.observe(label);
  }
  onCleanup(() => observer.disconnect());
});
const control = useTemplateRef<HTMLElement & { updateComplete?: Promise<unknown> }>("control");
watch(
  [control, () => props.disabled],
  async ([element, disabled]) => {
    if (!props.restoreFocus || !element || disabled || restored) return;
    await element.updateComplete;
    if (!element.isConnected || props.disabled || !props.restoreFocus || restored) return;
    restored = true;
    if (props.deferredError) blurred.value = true;
    element.focus();
  },
  { flush: "post" },
);
// The focusable HA input lives inside two shadow roots. Element references
// can reach the shared method text in the enclosing form's root.
watchPostEffect(async (onCleanup) => {
  const host = control.value;
  const ids = props.describedBy;
  const visibleError = error.value;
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
  const validation = visibleError ? inner?.shadowRoot?.querySelector('[part="hint"]') : null;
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
  <div
    ref="frame"
    @focusout="blurred = Boolean(deferredError)"
    class="decimal"
    :class="{
      stacked,
      invalid: error || pairInvalid,
      disabled,
      material: appearance === 'material',
    }"
    :style="{
      '--decimal-reading-width': `${readingWidth}px`,
      flexBasis: fitReading ? `min(100%, max(16ch, ${readingWidth}px))` : undefined,
    }"
    v-bind="$attrs"
  >
    <div class="measurement" aria-hidden="true">
      <div ref="measure" class="measure">
        <span v-if="label">{{ label }}</span>
        <span ref="measureValue" class="measure-value">{{ value }}</span>
        <span v-if="unit">{{ unit }}</span>
      </div>
    </div>
    <div
      v-if="stacked"
      class="heading"
      :style="{ minBlockSize: headingHeight ? headingHeight + 'px' : undefined }"
      @click="control?.focus()"
    >
      <span ref="stackedLabel" aria-hidden="true">{{ label }}</span>
      <span v-if="unit" class="unit">{{ unit }}</span>
    </div>
    <template v-if="native">
      <div class="native">
        <label v-if="!stacked && label" :for="fieldId ?? id" aria-hidden="true">{{ label }}</label>
        <!-- ha-native-allow input[type=text] | Preserves decimal editing and accessible descriptions when HA input or cross-shadow ARIA support is unavailable -->
        <input
          ref="control"
          :id="fieldId ?? id"
          v-bind="{
            'data-draft-focus': draftFocusName,
            'data-error-control': focusTarget ? '' : undefined,
          }"
          type="text"
          :inputmode="signed ? undefined : 'decimal'"
          :value="value"
          :disabled="disabled"
          :required="required"
          :aria-label="accessibleLabel ?? label"
          :aria-invalid="Boolean(error || pairInvalid)"
          :aria-describedby="
            [describedBy, helper && id + '-help', error && id + '-error']
              .filter(Boolean)
              .join(' ') || undefined
          "
          @focus="usingFocusedFallback = true"
          @blur="usingFocusedFallback = false"
          @input="$emit('input', ($event.currentTarget as HTMLInputElement).value)"
        />
        <span v-if="!stacked && unit" class="unit">{{ unit }}</span>
      </div>
      <small v-if="helper" :id="id + '-help'" class="helper">{{ helper }}</small>
      <small v-if="error" :id="id + '-error'" role="alert">{{ error }}</small>
    </template>
    <ha-input
      v-else
      ref="control"
      v-bind="{
        'data-draft-focus': draftFocusName,
        'data-error-control': focusTarget ? '' : undefined,
        'accessible-label': accessibleLabel ?? label,
      }"
      type="text"
      :appearance="appearance ?? 'outlined'"
      :label.prop="appearance === 'material' && !stacked ? label : undefined"
      :inputmode="signed ? undefined : 'decimal'"
      :value.prop="value"
      :hint.prop="error ? undefined : helper"
      :invalid.prop="Boolean(error || pairInvalid)"
      :validationMessage.prop="error"
      :required.prop="required ?? false"
      :disabled.prop="disabled ?? false"
      @input="$emit('input', ($event.currentTarget as HTMLInputElement).value)"
    >
      <span
        v-if="!stacked && label && appearance !== 'material'"
        class="start"
        slot="start"
        aria-hidden="true"
        @click="control?.focus()"
        >{{ label }}</span
      >
      <span v-if="!stacked && unit" class="unit" slot="end">{{ unit }}</span>
    </ha-input>
    <small v-if="!native && error && helper" class="helper">{{ helper }}</small>
  </div>
</template>

<style scoped>
.decimal {
  position: relative;
  min-inline-size: 0;
  --field-padding: var(--ha-space-2, 8px);
  --field-border: var(--ha-color-border-neutral-quiet, var(--divider-color));
  --field-background: var(--card-background-color);
  --field-value-color: var(--primary-text-color);
  --field-label-color: var(--secondary-text-color);
}
.decimal:not(.disabled):hover {
  --field-border: var(--ha-color-border-neutral-normal, var(--divider-color));
}
.decimal:not(.invalid):focus-within {
  --field-border: var(--primary-color);
}
.decimal.disabled {
  --field-background: var(--ha-color-form-background-disabled, var(--secondary-background-color));
  --field-value-color: var(--disabled-text-color);
  --field-label-color: var(--disabled-text-color);
}
.decimal.invalid {
  --field-border: var(--error-color);
}
.measurement {
  position: absolute;
  inset: 0;
  overflow: clip;
  visibility: hidden;
  pointer-events: none;
}
.measure {
  display: flex;
  gap: var(--ha-space-2, 8px);
  width: max-content;
  padding-inline: var(--field-padding);
  border-inline: 1px solid transparent;
  white-space: pre;
}
.measure-value {
  min-inline-size: 3ch;
  padding-inline-end: calc(var(--ha-space-1, 4px) / 2);
}
.heading,
.native {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ha-space-2, 8px);
  padding-inline: var(--field-padding);
  border: 1px solid var(--field-border);
  border-radius: var(--ha-border-radius-md, 8px);
  background: var(--field-background);
}
.heading,
.native label,
.start,
.unit {
  color: var(--field-label-color);
}
.heading {
  box-sizing: content-box;
  align-items: start;
  border-bottom: 0;
  border-end-start-radius: 0;
  border-end-end-radius: 0;
  padding-block-start: var(--ha-space-1, 4px);
  overflow-wrap: anywhere;
}
.heading span:first-child {
  min-inline-size: 0;
}
.heading span:nth-child(2) {
  white-space: nowrap;
}
.helper {
  display: block;
  color: var(--secondary-text-color);
  margin-block-start: var(--ha-space-1, 4px);
}
ha-input {
  display: block;
  inline-size: 100%;
  min-inline-size: 0;
}
ha-input::part(wa-base),
.native {
  min-height: 44px;
  border-color: var(--field-border);
}
ha-input::part(wa-base) {
  padding-inline: var(--field-padding);
  gap: var(--ha-space-2, 8px);
}
ha-input::part(wa-input) {
  color: var(--field-value-color);
  font: inherit;
  text-align: end;
  min-inline-size: 0;
  padding-inline: 0;
}
.measure-value,
.decimal input,
ha-input::part(wa-input) {
  font-size: var(--ha-font-size-m, 14px);
}
ha-input::part(wa-hint) {
  overflow-wrap: anywhere;
}
.start {
  white-space: nowrap;
}
input {
  flex: 1;
  box-sizing: border-box;
  min-inline-size: 0;
  inline-size: 100%;
  min-height: 42px;
  padding: 0;
  font: inherit;
  text-align: end;
  color: var(--field-value-color);
  background: transparent;
  border: 0;
  outline: 0;
}
.stacked ha-input::part(wa-base),
.stacked .native {
  gap: 0;
  /* Give the reading its measured width in a tighter, nested editor. */
  /* ha-lint-disable-next-line ha-spacing -- Measured digits need a 3px minimum in nested editors at 320px. */
  padding-inline: clamp(
    3px,
    calc((100% - var(--decimal-reading-width) + 2 * var(--field-padding)) / 2),
    var(--field-padding)
  );
  border-top: 0;
  border-start-start-radius: 0;
  border-start-end-radius: 0;
}
.native:focus-within,
.decimal:focus-within .heading,
ha-input:focus-within::part(wa-base) {
  box-shadow:
    inset 1px 0 var(--field-border),
    inset -1px 0 var(--field-border);
}
.material .native,
.material .heading {
  background: var(--secondary-background-color);
  border-inline: 0;
  border-block-start: 0;
  border-end-start-radius: 0;
  border-end-end-radius: 0;
  box-shadow: none;
}
.material:not(.stacked) .native {
  min-block-size: 56px;
}
.material ha-input::part(wa-base),
.material ha-input:focus-within::part(wa-base) {
  box-shadow: none;
}
</style>
