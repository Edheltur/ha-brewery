<script setup lang="ts">
import { computed, shallowRef, useId } from "vue";
import type { HomeAssistant } from "../websocket/home-assistant";
import {
  selectorGroup,
  useHaComponents,
  type HaComponentGroup,
  type HaSelectorConfig,
} from "../ha-components";
import type { BreweryLocalization } from "../localization";
import { quantityUnitLabel } from "../quantity-format";
import { collectValues, validFormDefinition, parseDecimal, visibleFields } from "./form-values";
import type { FormDefinition, FormField, FormValues } from "./models.jsonschema";

const props = defineProps<{
  definition: FormDefinition;
  hass: HomeAssistant;
  i18n: BreweryLocalization;
  pending?: boolean;
  confirmDisabled?: boolean;
  confirmLabel?: string;
  compact?: boolean;
  showDatetimeTimeZone?: boolean | string;
  errors?: Readonly<Record<string, string>>;
}>();
const emit = defineEmits<{
  confirm: [values: FormValues];
  cancel: [];
  change: [name: string, values: FormValues];
}>();
const t: BreweryLocalization["t"] = (key, values) => props.i18n.t(key, values);
const translateDynamic: BreweryLocalization["translateDynamic"] = (key, values) =>
  props.i18n.translateDynamic(key, values);
const id = useId();
const datetimeTimeZone = computed(() =>
  typeof props.showDatetimeTimeZone === "string"
    ? props.showDatetimeTimeZone
    : props.showDatetimeTimeZone
      ? props.hass.config?.time_zone
      : undefined,
);
const validDefinition = computed(() => validFormDefinition(props.definition));
// Revisions invalidate events from controls replaced by a selection change or reset.
const revisions = shallowRef<Record<string, number>>({});
const revision = (name: string) =>
  Object.hasOwn(revisions.value, name) ? revisions.value[name] : 0;
const draft = shallowRef<FormValues>({ ...props.definition.data });
const numericInput = shallowRef(
  Object.fromEntries(
    Object.entries(draft.value)
      .filter(([, value]) => typeof value === "number")
      .map(([name, value]) => [name, String(value)]),
  ),
);
const attempted = shallowRef(false);
const fields = computed(() => visibleFields(props.definition.schema, draft.value));
type FormRow = {
  field: FormField;
  locale: BreweryLocalization;
  revision: number;
  label?: string;
  helper?: string;
} & (
  | { control: "number"; unit?: string; inputMode?: "decimal" }
  | { control: "date"; type: "date" | "datetime-local" }
  | { control: "selector"; config: HaSelectorConfig; group: HaComponentGroup }
);
const rows = computed<FormRow[]>((previous) =>
  fields.value.map((field) => {
    const locale = props.i18n;
    const fieldRevision = revision(field.name);
    const existing = previous?.find(
      (row) => row.field === field && row.locale === locale && row.revision === fieldRevision,
    );
    if (existing) return existing;
    const selector = field.selector;
    const label = translateDynamic(field.label_key);
    const helper = field.helper_key ? translateDynamic(field.helper_key) : undefined;
    const row = { field, locale, revision: fieldRevision, label, helper };
    if ("number" in selector) {
      const unit = quantityUnitLabel(
        locale,
        selector.number.unit_of_measurement,
        selector.number.unit_label_key,
      );
      const inputMode = (selector.number.min ?? -1) < 0 ? undefined : "decimal";
      return { ...row, control: "number", unit, inputMode };
    }
    if ("date" in selector || "datetime" in selector) {
      return {
        ...row,
        control: "date",
        type: "date" in selector ? "date" : "datetime-local",
      };
    }
    const config: HaSelectorConfig =
      "select" in selector
        ? {
            select: {
              ...selector.select,
              mode: !field.required && !selector.select.multiple ? "dropdown" : undefined,
              options: selector.select.options.map(({ value, label_key, label }) => ({
                value,
                label: label ?? translateDynamic(label_key) ?? "",
              })),
            },
          }
        : selector;
    return { ...row, control: "selector", config, group: selectorGroup(config) };
  }),
);
const layout = computed(() => {
  const groups = new Map<string, string>();
  for (const names of props.definition.rows ?? []) {
    for (const name of names) groups.set(name, names[0]);
  }
  const visibleGroups = new Map<string, { key: string; grouped: boolean; fields: FormRow[] }>();
  for (const row of rows.value) {
    const group = groups.get(row.field.name);
    const key = group ?? row.field.name;
    const existing = visibleGroups.get(key);
    if (existing) existing.fields.push(row);
    else visibleGroups.set(key, { key, grouped: group !== undefined, fields: [row] });
  }
  return [...visibleGroups.values()];
});
const { state: components, stateOf } = useHaComponents(
  () => {
    const groups = rows.value.flatMap((row) => (row.control === "selector" ? [row.group] : []));
    return validDefinition.value && groups.length
      ? [...new Set<HaComponentGroup>(["selector", ...groups])]
      : [];
  },
  () => props.hass,
);
const ready = computed(() => props.i18n.status === "ready" && components.value === "ready");
const result = computed(() =>
  collectValues(props.definition.schema, draft.value, numericInput.value),
);

function change(name: string, value: FormValues[string] | undefined) {
  const previous = Object.hasOwn(draft.value, name) ? draft.value[name] : undefined;
  if (previous === value) return;
  const next = { ...draft.value };
  if (value === undefined) delete next[name];
  else next[name] = value;

  const targets = props.definition.resets?.find((reset) => reset.field === name)?.targets ?? [];
  const replaced = new Set(targets);
  for (const field of props.definition.schema) {
    if ("depends_on" in field && field.depends_on === name) replaced.add(field.name);
  }
  if (replaced.size) {
    const updated = { ...revisions.value };
    for (const target of replaced) updated[target] = revision(target) + 1;
    revisions.value = updated;
  }
  if (targets.length) {
    const raw = { ...numericInput.value };
    for (const target of targets) {
      delete next[target];
      delete raw[target];
    }
    numericInput.value = raw;
  }

  draft.value = next;
  emit("change", name, result.value.values);
}

const decimal = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumSignificantDigits: 17,
});

function setNumbers(values: Readonly<Record<string, number | undefined>>) {
  const next = { ...draft.value };
  const raw = { ...numericInput.value };
  for (const field of fields.value) {
    if (!("number" in field.selector) || !Object.hasOwn(values, field.name)) continue;
    const value = values[field.name];
    if (value === undefined) {
      delete next[field.name];
      delete raw[field.name];
    } else {
      next[field.name] = value;
      raw[field.name] = decimal.format(value);
    }
  }
  draft.value = next;
  numericInput.value = raw;
}

defineExpose({ setNumbers });

function acceptsInput(row: FormRow, event: Event) {
  const control = event.currentTarget as HTMLElement;
  return (
    !props.pending &&
    control.isConnected &&
    row.revision === revision(row.field.name) &&
    fields.value.includes(row.field)
  );
}

function selectorChanged(row: FormRow, event: CustomEvent<{ value?: FormValues[string] | null }>) {
  if (!acceptsInput(row, event)) return;
  const { field } = row;
  const value = event.detail.value;
  change(
    field.name,
    value === "" && !("text" in field.selector) ? undefined : (value ?? undefined),
  );
}

function numberChanged(row: FormRow, event: Event) {
  if (!acceptsInput(row, event)) return;
  const { field } = row;
  const raw = (event.target as HTMLInputElement).value;
  numericInput.value = { ...numericInput.value, [field.name]: raw };
  change(field.name, parseDecimal(raw));
}

function dateChanged(row: FormRow, event: Event) {
  if (acceptsInput(row, event)) {
    change(row.field.name, (event.target as HTMLInputElement).value || undefined);
  }
}

function errorMessage(name: string) {
  const code = attempted.value && result.value.errors[name];
  const key = props.errors?.[name];
  return key ? translateDynamic(key) : code ? t(`ui.form.${code}`) : undefined;
}

function confirm() {
  if (props.pending || props.confirmDisabled || !validDefinition.value || !ready.value) return;
  attempted.value = true;
  if (!Object.keys(result.value.errors).length) emit("confirm", result.value.values);
}
</script>

<template>
  <form
    v-if="i18n.status !== 'initial'"
    :class="{ compact }"
    :aria-busy="
      validDefinition &&
      (components === 'loading' || i18n.status === 'switching' || pending === true)
    "
    @submit.prevent="confirm"
  >
    <p v-if="!validDefinition" role="alert">{{ t("ui.form.invalid_definition") }}</p>
    <template v-else>
      <p v-if="errorMessage('base')" role="alert">{{ errorMessage("base") }}</p>
      <div
        v-for="group in layout"
        :key="group.key"
        :class="group.grouped ? 'field-row' : 'ungrouped'"
        :style="group.grouped ? { '--field-count': group.fields.length } : undefined"
      >
        <div
          v-for="row in group.fields"
          :key="`${row.field.name}:${row.revision}`"
          :inert="pending ?? false"
          class="field"
          :class="{ 'number-field': compact && !group.grouped && row.control === 'number' }"
        >
          <slot name="before-field" :field-name="row.field.name" />
          <template v-if="row.control !== 'selector'">
            <label :for="`${id}-${row.field.name}`"
              >{{ row.label }}<span v-if="row.field.required" aria-hidden="true">*</span></label
            >
            <div class="input">
              <input
                v-if="row.control === 'number'"
                :id="`${id}-${row.field.name}`"
                :value="numericInput[row.field.name] ?? ''"
                type="text"
                :inputmode="row.inputMode"
                :disabled="pending"
                :aria-required="row.field.required"
                :aria-invalid="Boolean(errorMessage(row.field.name))"
                :aria-describedby="`${id}-${row.field.name}-help`"
                @input="numberChanged(row, $event)"
              />
              <input
                v-else
                :id="`${id}-${row.field.name}`"
                :value="draft[row.field.name] ?? ''"
                :type="row.type"
                :step="row.type === 'datetime-local' ? 1 : undefined"
                :disabled="pending"
                :aria-required="row.field.required"
                :aria-invalid="Boolean(errorMessage(row.field.name))"
                :aria-describedby="`${id}-${row.field.name}-help`"
                @input="dateChanged(row, $event)"
              />
              <span v-if="row.control === 'number' && row.unit">{{ row.unit }}</span>
            </div>
          </template>
          <ha-selector
            v-else-if="stateOf('selector') === 'ready'"
            :hass.prop="hass"
            :name.prop="row.field.name"
            :selector.prop="row.config"
            :value.prop="draft[row.field.name]"
            :label.prop="row.label"
            :helper.prop="row.helper"
            :disabled.prop="pending === true || stateOf(row.group) !== 'ready'"
            :required.prop="row.field.required ?? false"
            @value-changed="stateOf(row.group) === 'ready' && selectorChanged(row, $event)"
          />
          <div :id="`${id}-${row.field.name}-help`" class="field-help">
            <small
              v-if="datetimeTimeZone && row.control === 'date' && row.type === 'datetime-local'"
            >
              {{ datetimeTimeZone }}
            </small>
            <small v-if="row.control !== 'selector' && row.helper">{{ row.helper }}</small>
            <div v-if="errorMessage(row.field.name)" class="error" role="alert">
              {{ errorMessage(row.field.name) }}
            </div>
          </div>
          <slot name="after-field" :name="row.field.name" />
        </div>
      </div>
      <p v-if="components === 'error'" role="alert">{{ t("ui.states.component_unavailable") }}</p>
      <p v-else-if="!ready" role="status">{{ t("ui.states.loading") }}</p>
      <slot name="before-actions" />
    </template>
    <div class="actions">
      <button type="button" :disabled="validDefinition && pending" @click="emit('cancel')">
        {{ t("ui.actions.cancel") }}
      </button>
      <button v-if="validDefinition" type="submit" :disabled="!ready || pending || confirmDisabled">
        {{ confirmLabel ?? t("ui.actions.confirm") }}
      </button>
    </div>
  </form>
</template>

<style scoped>
.field {
  margin-bottom: 16px;
}
label {
  display: block;
  margin-bottom: 4px;
}
.input,
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.actions {
  justify-content: flex-end;
}
input,
button {
  background: var(--secondary-background-color);
  color: var(--primary-text-color);
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  min-height: 44px;
  padding: 0 12px;
  font: inherit;
}
input {
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
}
input,
.error {
  width: 100%;
}
.input input {
  flex: 1;
}
.error,
input[aria-invalid="true"] {
  color: var(--error-color);
}
button:disabled {
  color: var(--disabled-text-color);
}
form {
  container-type: inline-size;
}
.ungrouped {
  display: contents;
}
.field-row {
  display: flex;
  flex-wrap: wrap;
  --field-gap: 0.75rem;
  --field-min-width: 13rem;
  column-gap: var(--field-gap);
}
.field-row .field {
  /* Switch every field to a full line when the whole row cannot fit. */
  --row-min-width: calc(
    var(--field-count) * (var(--field-min-width) + var(--field-gap)) - var(--field-gap)
  );
  flex: 1 1 clamp(0px, (var(--row-min-width) - 100%) * 1000, 100%);
  min-width: 0;
  overflow-wrap: anywhere;
}
.number-field {
  display: grid;
  grid-template-columns: minmax(0, 1fr) min(var(--brewery-compact-number-width, 8.5rem), 100%);
  align-items: center;
  column-gap: 8px;
  margin-bottom: 4px;
}
.number-field label {
  margin-bottom: 0;
  overflow-wrap: anywhere;
}
.number-field .input {
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--brewery-compact-unit-width, 2.5rem);
}
.number-field .field-help {
  grid-column: 1 / -1;
}
@container (width < 15rem) {
  .number-field {
    grid-template-columns: minmax(0, 1fr);
    row-gap: 4px;
  }
  .number-field .input {
    grid-template-columns:
      minmax(0, var(--brewery-compact-number-width, 5.5rem))
      minmax(0, var(--brewery-compact-unit-width, max-content));
  }
  .number-field .input span {
    overflow-wrap: anywhere;
  }
}
</style>
