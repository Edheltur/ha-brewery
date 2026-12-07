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
import { collectValues, hasBooleanDefaults, parseDecimal, visibleFields } from "./form-values";
import type { FormDefinition, FormField, FormValues } from "./models.jsonschema";

const props = defineProps<{
  definition: FormDefinition;
  hass: HomeAssistant;
  i18n: BreweryLocalization;
  pending?: boolean;
  compact?: boolean;
  showDatetimeTimeZone?: boolean;
  errors?: Readonly<Record<string, string>>;
}>();
const emit = defineEmits<{ confirm: [values: FormValues]; cancel: [] }>();
const t: BreweryLocalization["t"] = (key, values) => props.i18n.t(key, values);
const translateDynamic: BreweryLocalization["translateDynamic"] = (key, values) =>
  props.i18n.translateDynamic(key, values);
const id = useId();
const validDefinition = hasBooleanDefaults(props.definition);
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
const rows = computed(() =>
  fields.value.map((field) => {
    const selector = field.selector;
    const label = translateDynamic(field.label_key);
    const helper = field.helper_key ? translateDynamic(field.helper_key) : undefined;
    if ("number" in selector) {
      const unit = quantityUnitLabel(
        props.i18n,
        selector.number.unit_of_measurement,
        selector.number.unit_label_key,
      );
      const inputMode = (selector.number.min ?? -1) < 0 ? undefined : ("decimal" as const);
      return { field, label, helper, control: "number" as const, unit, inputMode };
    }
    if ("date" in selector || "datetime" in selector) {
      return {
        field,
        label,
        helper,
        control: "date" as const,
        type: "date" in selector ? "date" : "datetime-local",
      };
    }
    const config: HaSelectorConfig =
      "select" in selector
        ? {
            select: {
              ...selector.select,
              mode: !field.required && !selector.select.multiple ? "dropdown" : undefined,
              options: selector.select.options.map(({ value, label_key }) => ({
                value,
                label: translateDynamic(label_key) ?? "",
              })),
            },
          }
        : selector;
    return {
      field,
      label,
      helper,
      control: "selector" as const,
      config,
      group: selectorGroup(config),
    };
  }),
);
const { state: components, stateOf } = useHaComponents(
  () => {
    const groups = rows.value.flatMap((row) => (row.control === "selector" ? [row.group] : []));
    return validDefinition && groups.length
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
  if (props.pending) return;
  const next = { ...draft.value };
  if (value === undefined) delete next[name];
  else next[name] = value;
  draft.value = next;
}

function selectorChanged(field: FormField, value?: FormValues[string] | null) {
  change(
    field.name,
    value === "" && !("text" in field.selector) ? undefined : (value ?? undefined),
  );
}

function numberChanged(name: string, event: Event) {
  if (props.pending) return;
  const raw = (event.target as HTMLInputElement).value;
  numericInput.value = { ...numericInput.value, [name]: raw };
  change(name, parseDecimal(raw));
}

function dateChanged(name: string, event: Event) {
  change(name, (event.target as HTMLInputElement).value || undefined);
}

function errorMessage(name: string) {
  const code = attempted.value && result.value.errors[name];
  const key = props.errors?.[name];
  return key ? translateDynamic(key) : code ? t(`ui.form.${code}`) : undefined;
}

function confirm() {
  if (props.pending || !validDefinition || !ready.value) return;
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
        v-for="row in rows"
        :key="row.field.name"
        :inert="pending ?? false"
        class="field"
        :class="{ 'number-field': compact && row.control === 'number' }"
      >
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
              @input="numberChanged(row.field.name, $event)"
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
              @input="dateChanged(row.field.name, $event)"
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
          @value-changed="
            stateOf(row.group) === 'ready' && selectorChanged(row.field, $event.detail.value)
          "
        />
        <div :id="`${id}-${row.field.name}-help`" class="field-help">
          <small
            v-if="
              showDatetimeTimeZone &&
              row.control === 'date' &&
              row.type === 'datetime-local' &&
              hass.config?.time_zone
            "
          >
            {{ hass.config.time_zone }}
          </small>
          <small v-if="row.control !== 'selector' && row.helper">{{ row.helper }}</small>
          <div v-if="errorMessage(row.field.name)" class="error" role="alert">
            {{ errorMessage(row.field.name) }}
          </div>
        </div>
      </div>
      <p v-if="components === 'error'" role="alert">{{ t("ui.states.component_unavailable") }}</p>
      <p v-else-if="!ready" role="status">{{ t("ui.states.loading") }}</p>
    </template>
    <div class="actions">
      <button type="button" :disabled="validDefinition && pending" @click="emit('cancel')">
        {{ t("ui.actions.cancel") }}
      </button>
      <button v-if="validDefinition" type="submit" :disabled="!ready || pending">
        {{ t("ui.actions.confirm") }}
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
.compact {
  container-type: inline-size;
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
