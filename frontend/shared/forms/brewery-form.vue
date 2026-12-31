<script setup lang="ts">
import SectionPending from "../components/section-pending.vue";
import { useDelayedPending } from "../components/use-delayed-pending";
import { vDescribe } from "../ha/ha-button-description";
import {
  computed,
  nextTick,
  onScopeDispose,
  shallowRef,
  shallowReactive,
  useId,
  useTemplateRef,
  watch,
} from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import {
  selectorGroup,
  useHaComponents,
  type HaComponentGroup,
  type HaSelectorConfig,
} from "../ha/ha-components";
import type { BreweryLocalization } from "../localization/localization";
import { quantityUnitLabel } from "../formatting/quantity-format";
import { fieldErrorMessage } from "./error-message";
import { formControl, vSelectorError } from "./field-control";
import DecimalInput from "./decimal-input.vue";
import {
  decimalFormatter,
  collectValues,
  validFormDefinition,
  parseDecimal,
  visibleFields,
  type FormDraft,
} from "./form-values";
import type { FormDefinition, FormField, FormValues } from "./models.jsonschema";

const props = defineProps<{
  definition: FormDefinition;
  hass: HomeAssistant;
  i18n: BreweryLocalization;
  pending?: boolean;
  confirmDisabled?: boolean;
  disableInvalid?: boolean;
  hideDateMarker?: boolean;
  sample?: boolean;
  acid?: boolean;
  confirmDescription?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  shortPair?: boolean;
  pairError?: string;
  inline?: boolean;
  hiddenFields?: readonly string[];
  stackedActions?: boolean;
  wrapActions?: boolean;
  visuallyHiddenDateLabel?: string;
  errors?: Readonly<Record<string, string>>;
  initialDraft?: FormDraft;
  restoreFocus?: string;
  formatNumber?: (value: number) => string;
}>();
const emit = defineEmits<{
  confirm: [values: FormValues];
  cancel: [];
  change: [name: string, values: FormValues];
  numberTextChange: [name: string, values: FormValues];
  draftChange: [draft: FormDraft];
  draftFocus: [name?: string];
}>();
const t: BreweryLocalization["t"] = (key, values) => props.i18n.t(key, values);
const translateDynamic: BreweryLocalization["translateDynamic"] = (key, values) =>
  props.i18n.translateDynamic(key, values);
const id = useId();
const validDefinition = computed(() => validFormDefinition(props.definition));
// Revisions invalidate events from controls replaced by a selection change or reset.
const revisions = shallowRef<Record<string, number>>({});
const revision = (name: string) =>
  Object.hasOwn(revisions.value, name) ? revisions.value[name] : 0;
const draft = shallowRef<FormValues>({ ...props.definition.data });
const edits = { ...props.initialDraft?.edits };
const numericInput = shallowRef<Record<string, string>>({ ...props.initialDraft?.numbers });
for (const { name } of props.definition.schema) {
  if (!Object.hasOwn(edits, name)) continue;
  const value = edits[name];
  if (value === null) delete draft.value[name];
  else draft.value[name] = value;
}
function draftChanged() {
  if (props.initialDraft) emit("draftChange", { edits: { ...edits }, numbers: numericInput.value });
}
const decimal = computed(() =>
  decimalFormatter(props.hass.language, props.hass.locale?.number_format),
);

function numberText(name: string) {
  if (Object.hasOwn(numericInput.value, name)) return numericInput.value[name];
  const value = draft.value[name];
  return typeof value === "number" ? (props.formatNumber ?? decimal.value)(value) : "";
}

const showSaving = useDelayedPending(() => props.pending === true);
const attempted = shallowRef(false);
const acidGrams = computed(() => props.acid && draft.value.ingredient === "citric_acid");
const fields = computed(() => visibleFields(props.definition.schema, draft.value));
type FormRow = {
  field: FormField;
  locale: BreweryLocalization;
  revision: number;
  label?: string;
  helper?: string;
} & (
  | { control: "number"; unit?: string; inputMode?: "decimal"; accessibleLabel?: string }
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
      const { unit_of_measurement: unitId, min } = selector.number;
      // Journal corrections carry the temperature unit in a separate selector.
      const unitField = props.definition.schema.find(({ name }) => name === field.name + "_unit");
      const unitSelector = unitField && "selector" in unitField ? unitField.selector : undefined;
      const temperature =
        unitId === "C" ||
        unitId === "F" ||
        (unitSelector &&
          "select" in unitSelector &&
          unitSelector.select.options.some(({ label_key }) =>
            label_key.startsWith("units.temperature."),
          ));
      const inputMode = temperature || (min ?? -1) >= 0 ? "decimal" : undefined;
      const hydrometerTemperature = field.label_key === "brew.sample.hydrometer_temperature";
      return {
        ...row,
        control: "number",
        unit: acidGrams.value && field.name === "amount" ? t("units.mass.g") : unit,
        inputMode,
        label: hydrometerTemperature ? t("brew.journal.fields.temperature") : label,
        accessibleLabel: hydrometerTemperature ? label : undefined,
      };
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
function rowStyle(fields: FormRow[], compact: boolean) {
  const columnGap = "var(--ha-space-3, 12px)";
  const width = Math.max(...fields.map(({ field }) => readingWidths[field.name] ?? 0));
  const minimum = props.shortPair ? "8em" : `max(8em, ${width}px)`;
  // Non-compact groups switch every field to a full line together.
  const row = `${fields.length} * 13rem + ${fields.length - 1} * ${columnGap}`;
  return {
    flexBasis: compact ? `min(100%, ${minimum})` : `clamp(0px, (${row} - 100%) * 1000, 100%)`,
  };
}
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
  return [...visibleGroups.values()].flatMap((group) => {
    // Older density forms include a temperature for optics as well.
    if (
      group.fields.some(({ field }) => field.label_key === "brew.sample.refractometer_temperature")
    ) {
      return group.fields.map((row) => ({
        key: row.field.name,
        grouped: false,
        compact: false,
        sizing: undefined,
        fields: [row],
      }));
    }
    const compact =
      group.grouped &&
      group.fields.length === 2 &&
      group.fields.some(({ control }) => control === "number") &&
      group.fields.every((row) => row.control === "number" || row.field.name.endsWith("_unit"));
    return [
      { ...group, compact, sizing: group.grouped ? rowStyle(group.fields, compact) : undefined },
    ];
  });
});
const readingWidths = shallowReactive<Record<string, number>>({});
const helperId = (row: FormRow) => `${id}-${row.field.name}-method`;
const hasSharedHelper = (row: FormRow) => row.control !== "selector" && Boolean(row.helper);
function describedBy(row: FormRow, group: FormRow[]) {
  if (row.field.label_key === "brew.sample.hydrometer_temperature")
    return group.filter(hasSharedHelper).map(helperId).join(" ") || undefined;
  return row.helper ? helperId(row) : undefined;
}
const { state: components, stateOf } = useHaComponents(
  () => {
    const groups = rows.value.flatMap((row) => (row.control === "selector" ? [row.group] : []));
    return validDefinition.value && groups.length
      ? [...new Set<HaComponentGroup>(["selector", ...groups])]
      : [];
  },
  () => props.hass,
);
const { state: actionComponents } = useHaComponents(
  () => ["buttons"],
  () => props.hass,
);
// Keep the fallback buttons mounted until focus leaves their group.
const fallbackFocused = shallowRef(false);
const nativeActions = computed(() => fallbackFocused.value || actionComponents.value !== "ready");

function leaveActions(event: FocusEvent) {
  const actions = event.currentTarget as HTMLElement;
  if (!actions.contains(event.relatedTarget as Node | null)) fallbackFocused.value = false;
}
const ready = computed(() => props.i18n.status === "ready" && components.value === "ready");
const result = computed(() => {
  const collected = collectValues(props.definition.schema, draft.value, numericInput.value);
  const amount = collected.values.amount;
  if (props.acid && typeof amount === "number") {
    // The journal contract for citric acid is mg. Shift the decimal only at submission.
    const dose = acidGrams.value
      ? Number(numericInput.value.amount?.trim().replace(",", ".") + "e3")
      : amount;
    if (dose <= 0 || !Number.isFinite(dose)) collected.errors.amount = "range";
    else collected.values.amount = dose;
  }
  return collected;
});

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
    if (props.acid) attempted.value = false;
    const updated = { ...revisions.value };
    for (const target of replaced) updated[target] = revision(target) + 1;
    revisions.value = updated;
  }
  if (targets.length) {
    const raw = { ...numericInput.value };
    for (const target of targets) {
      delete next[target];
      edits[target] = null;
      delete raw[target];
    }
    numericInput.value = raw;
  }

  draft.value = next;
  edits[name] = value ?? null;
  draftChanged();
  emit("change", name, result.value.values);
}

function setNumbers(values: Readonly<Record<string, number | undefined>>) {
  const next = { ...draft.value };
  const raw = { ...numericInput.value };
  for (const field of fields.value) {
    if (!("number" in field.selector) || !Object.hasOwn(values, field.name)) continue;
    const value = values[field.name];
    if (value === undefined) delete next[field.name];
    else next[field.name] = value;
    if (!props.initialDraft || value === undefined || parseDecimal(raw[field.name] ?? "") !== value)
      delete raw[field.name];
    edits[field.name] = value ?? null;
  }
  draft.value = next;
  numericInput.value = raw;
  draftChanged();
}

defineExpose({
  setNumbers,
  setBoolean: (name: string, value: boolean) => {
    draft.value = { ...draft.value, [name]: value };
  },
  values: () => result.value.values,
  hasNumberText: (name: string) => Boolean(numericInput.value[name]?.trim()),
});

function focusChanged(event: FocusEvent) {
  if (!props.initialDraft) return;
  const control = event
    .composedPath()
    .find(
      (part): part is HTMLElement =>
        part instanceof HTMLElement && part.hasAttribute("data-draft-focus"),
    );
  emit("draftFocus", control?.dataset.draftFocus);
}

function acceptsInput(row: FormRow, event: Event) {
  const control = event.currentTarget as HTMLElement;
  return (
    !props.pending &&
    !props.hiddenFields?.includes(row.field.name) &&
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

function numberChanged(row: FormRow, raw: string) {
  const { field } = row;
  if (props.pending || row.revision !== revision(field.name) || !fields.value.includes(field))
    return;
  const previous = numberText(field.name);
  const number = parseDecimal(raw);
  numericInput.value = { ...numericInput.value, [field.name]: raw };
  if (number === draft.value[field.name]) {
    if (raw !== previous) {
      edits[field.name] = number ?? null;
      draftChanged();
      emit("numberTextChange", field.name, result.value.values);
    }
  } else change(field.name, number);
}

function dateChanged(row: FormRow, event: Event) {
  if (acceptsInput(row, event)) {
    change(row.field.name, (event.target as HTMLInputElement).value || undefined);
  }
}

const form = useTemplateRef<HTMLFormElement>("form");
const fieldErrors = computed(() => {
  const messages = new Map<string, string>();
  for (const row of rows.value) {
    const { name, selector } = row.field;
    const key = props.errors?.[name];
    const code =
      (attempted.value ||
        row.control === "number" ||
        (props.disableInvalid &&
          (Object.hasOwn(edits, name) || Boolean(numericInput.value[name])))) &&
      result.value.errors[name];
    const message = key
      ? translateDynamic(key)
      : code
        ? props.acid && name === "amount" && code === "range"
          ? t("ui.form.number_gt", { min: "0" })
          : fieldErrorMessage(
              t,
              decimal.value,
              selector,
              code,
              row.control === "number" ? row.unit : undefined,
            )
        : undefined;
    if (message) messages.set(name, message);
  }
  return messages;
});

function errorMessage(name: string) {
  return fieldErrors.value.get(name);
}

function dateDescription(row: FormRow, grouped: boolean) {
  const local = (!grouped && row.helper) || errorMessage(row.field.name);
  return (
    [grouped && row.helper && helperId(row), local && `${id}-${row.field.name}-help`]
      .filter(Boolean)
      .join(" ") || undefined
  );
}

const invalid = computed(() => {
  if (!props.disableInvalid) return false;
  const { values, errors } = result.value;
  if (Object.keys(errors).length) return true;
  if (props.sample) {
    const { hydrometer, hydrometer_temperature, refractometer, ph } = values;
    return (
      (hydrometer === undefined) !== (hydrometer_temperature === undefined) ||
      (hydrometer === undefined && refractometer === undefined && ph === undefined)
    );
  }
  return false;
});
const canConfirm = computed(
  () =>
    !props.pending &&
    !props.confirmDisabled &&
    !invalid.value &&
    validDefinition.value &&
    ready.value,
);
let focusRequest: AbortController | undefined;

function cancelErrorFocus() {
  focusRequest?.abort();
  focusRequest = undefined;
}

watch(
  [
    form,
    canConfirm,
    () => props.definition,
    () => props.i18n,
    decimal,
    () => props.errors,
    draft,
    numericInput,
  ],
  cancelErrorFocus,
  { flush: "sync" },
);
onScopeDispose(cancelErrorFocus);

async function focusFirstError(element: HTMLFormElement, names: ReadonlySet<string>) {
  const request = new AbortController();
  focusRequest = request;
  const { signal } = request;
  const stop = () => request.abort();
  const roots = new Set<EventTarget>([element.getRootNode(), element.ownerDocument]);
  // Events within one shadow host may be retargeted out of the document's event path.
  for (
    let root = element.ownerDocument.activeElement?.shadowRoot;
    root;
    root = root.activeElement?.shadowRoot
  )
    roots.add(root);
  for (const root of roots) {
    for (const event of ["focusin", "focusout", "input"])
      root.addEventListener(event, stop, { capture: true, signal });
  }

  try {
    await nextTick();
    for (const field of element.querySelectorAll<HTMLElement>("[data-form-field]")) {
      if (signal.aborted) return;
      const name = field.dataset.formField!;
      if (!names.has(name)) continue;
      const host = field.querySelector<HTMLElement>("[data-error-control]");
      const control = host && (await formControl(host));
      if (signal.aborted || !canConfirm.value || form.value !== element) return;
      if (!control?.isConnected || !Object.hasOwn(result.value.errors, name)) continue;
      stop();
      control.focus({ preventScroll: true });
      const scroll = { block: "nearest", inline: "nearest" } as const;
      if (control.matches('[role="radio"]')) {
        // A radio list can be taller than the viewport. Keep the error by its first choice.
        field.querySelector(".selector-field .field-help")?.scrollIntoView?.(scroll);
        control.scrollIntoView?.(scroll);
      } else {
        field.scrollIntoView?.(scroll);
      }
      return;
    }
  } finally {
    stop();
    if (focusRequest === request) focusRequest = undefined;
  }
}

function confirm() {
  if (!canConfirm.value) return;
  cancelErrorFocus();
  const errors = Object.keys(result.value.errors);
  attempted.value = errors.length > 0;
  if (!errors.length) emit("confirm", result.value.values);
  else if (form.value) void focusFirstError(form.value, new Set(errors));
}
</script>

<template>
  <form
    ref="form"
    novalidate
    v-if="i18n.status !== 'initial'"
    :aria-busy="
      validDefinition &&
      (components === 'loading' || i18n.status === 'switching' || pending === true)
    "
    @submit.prevent="confirm"
    @focusin="focusChanged"
    @focusout="
      (event) => {
        if (
          initialDraft &&
          event.relatedTarget &&
          !(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node)
        )
          emit('draftFocus');
      }
    "
  >
    <p v-if="!validDefinition" role="alert">{{ t("ui.form.invalid_definition") }}</p>
    <template v-else>
      <p v-if="errors?.base" role="alert">{{ translateDynamic(errors.base) }}</p>
      <slot name="before-fields" />
      <div
        v-for="group in layout"
        :key="group.key"
        :class="[
          group.grouped ? 'field-row' : 'ungrouped',
          { 'compact-row': group.compact, 'short-pair': group.compact && shortPair },
        ]"
        v-bind="{ 'data-form-row': group.grouped ? group.key : undefined }"
      >
        <div v-if="group.grouped && $slots['before-field']" class="row-intro">
          <slot name="before-field" :field-name="group.fields[0].field.name" />
        </div>
        <div
          v-for="row in group.fields"
          :key="`${row.field.name}:${row.revision}`"
          v-show="!hiddenFields?.includes(row.field.name)"
          v-bind="{ 'data-form-field': row.field.name }"
          :inert="pending ?? false"
          :style="{ flexBasis: group.sizing?.flexBasis }"
          :class="['field', { 'number-field': row.control === 'number' }]"
        >
          <slot
            v-if="!group.grouped || row !== group.fields[0]"
            name="before-field"
            :field-name="row.field.name"
          />
          <DecimalInput
            v-if="row.control === 'number'"
            focus-target
            :field-id="`${id}-${row.field.name}`"
            :draft-focus-name="initialDraft ? row.field.name : undefined"
            :restore-focus="restoreFocus === row.field.name"
            :value="numberText(row.field.name)"
            :label="row.label"
            :accessible-label="row.accessibleLabel"
            :unit="row.unit"
            :helper="group.grouped || sample ? undefined : row.helper"
            :pair-invalid="!!pairError"
            :described-by="
              pairError
                ? id + '-pair-error'
                : group.grouped || sample
                  ? describedBy(row, group.fields)
                  : undefined
            "
            :error="
              attempted || errors?.[row.field.name] ? errorMessage(row.field.name) : undefined
            "
            :deferred-error="errorMessage(row.field.name)"
            :disabled="pending"
            :required="row.field.required"
            :signed="row.inputMode !== 'decimal'"
            @input="numberChanged(row, $event)"
            @reading-width="group.compact && (readingWidths[row.field.name] = $event)"
          />
          <template v-else-if="row.control === 'date'">
            <label
              :class="{ 'visually-hidden': row.field.name === visuallyHiddenDateLabel }"
              :for="`${id}-${row.field.name}`"
              >{{ row.label
              }}<span v-if="row.field.required && !hideDateMarker" aria-hidden="true"
                >*</span
              ></label
            >
            <div class="input">
              <!-- ha-native-allow input[:type=row.type] | T15 calendar row narrowed by row.control to date or datetime-local -->
              <input
                :id="`${id}-${row.field.name}`"
                :value="draft[row.field.name] ?? ''"
                v-bind="{ 'data-error-control': '' }"
                :type="row.type"
                :step="row.type === 'datetime-local' ? 1 : undefined"
                :disabled="pending"
                :aria-required="row.field.required"
                :aria-invalid="Boolean(errorMessage(row.field.name))"
                :aria-describedby="dateDescription(row, group.grouped)"
                @input="dateChanged(row, $event)"
              />
            </div>
          </template>
          <div
            v-else
            class="selector-field"
            :role="acid && row.field.name === 'ingredient' ? 'group' : undefined"
            :aria-label="acid && row.field.name === 'ingredient' ? row.label : undefined"
          >
            <ha-selector
              v-if="stateOf('selector') === 'ready'"
              v-selector-error="errorMessage(row.field.name)"
              v-bind="{ 'data-error-control': '', 'data-error': errorMessage(row.field.name) }"
              :hass.prop="hass"
              :name.prop="row.field.name"
              :selector.prop="row.config"
              :value.prop="draft[row.field.name]"
              :label.prop="acid && row.field.name === 'ingredient' ? undefined : row.label"
              :helper.prop="row.helper"
              :disabled.prop="pending === true || stateOf(row.group) !== 'ready'"
              :required.prop="row.field.required ?? false"
              @value-changed="stateOf(row.group) === 'ready' && selectorChanged(row, $event)"
            />
            <div v-if="errorMessage(row.field.name)" class="field-help">
              <div class="error" role="alert">{{ errorMessage(row.field.name) }}</div>
            </div>
          </div>
          <div
            v-if="
              row.control === 'date' &&
              ((row.helper && !group.grouped) || errorMessage(row.field.name))
            "
            :id="`${id}-${row.field.name}-help`"
            class="field-help"
          >
            <small v-if="row.control === 'date' && row.helper && !group.grouped">{{
              row.helper
            }}</small>
            <div v-if="errorMessage(row.field.name)" class="error" role="alert">
              {{ errorMessage(row.field.name) }}
            </div>
          </div>
          <small
            v-if="sample && !group.grouped && row.control === 'number' && row.helper"
            :id="helperId(row)"
            class="row-help"
            >{{ row.helper }}</small
          >
          <slot name="after-field" :field-name="row.field.name" />
        </div>
        <template v-if="group.grouped">
          <small
            v-for="row in group.fields.filter(hasSharedHelper)"
            :id="helperId(row)"
            :key="helperId(row)"
            class="row-help"
            >{{ row.helper }}</small
          >
        </template>
        <slot name="after-group" :field-name="group.key" />
      </div>
      <small v-if="pairError" class="error" :id="id + '-pair-error'" role="alert">{{
        pairError
      }}</small>
      <div v-if="acid && !draft.ingredient" class="ungrouped">
        <div class="field number-field" v-bind="{ 'data-form-field': 'amount' }">
          <DecimalInput disabled value="" :label="t('brew.journal.fields.amount')" />
        </div>
      </div>
      <p v-if="components === 'error'" role="alert">{{ t("ui.states.component_unavailable") }}</p>
      <SectionPending v-else-if="!ready" />
      <slot name="before-actions" />
    </template>
    <div
      v-if="!inline"
      class="actions"
      :class="{ 'stacked-actions': stackedActions }"
      @focusin="fallbackFocused = nativeActions"
      @focusout="leaveActions"
    >
      <slot name="action-note" />
      <template
        v-for="action in stackedActions ? ['confirm', 'cancel'] : ['cancel', 'confirm']"
        :key="action"
      >
        <!-- ha-native-allow component[is=nativeActions ? 'button' : 'ha-button'] -> button | Native submit and cancel remain available before HA registration and while the action group holds focus -->
        <component
          :is="nativeActions ? 'button' : 'ha-button'"
          :class="{
            'brewery-button-wrap brewery-button-wrap-roomy':
              (stackedActions || wrapActions) && !nativeActions,
          }"
          v-if="action === 'confirm' && validDefinition"
          :type="nativeActions ? 'submit' : 'button'"
          class="confirm"
          :loading.prop="!nativeActions && showSaving"
          v-describe="confirmDescription ?? ''"
          :disabled.prop="!ready || pending || confirmDisabled || invalid"
          @click="!nativeActions && confirm()"
        >
          {{ confirmLabel ?? t("ui.actions.confirm") }}
        </component>
        <!-- ha-native-allow component[is=nativeActions ? 'button' : 'ha-button'] -> button | Native submit and cancel remain available before HA registration and while the action group holds focus -->
        <component
          :is="nativeActions ? 'button' : 'ha-button'"
          :class="{
            'brewery-button-wrap brewery-button-wrap-roomy':
              (stackedActions || wrapActions) && !nativeActions,
          }"
          v-else-if="action === 'cancel'"
          type="button"
          appearance="plain"
          :disabled.prop="validDefinition && pending"
          @click="emit('cancel')"
        >
          {{ cancelLabel ?? t("ui.actions.cancel") }}
        </component>
      </template>
    </div>
  </form>
</template>

<style scoped>
.field {
  margin-bottom: var(--ha-space-4, 16px);
  min-width: 0;
  overflow-wrap: anywhere;
}
.selector-field {
  display: flex;
  flex-direction: column;
}
.selector-field > ha-selector[data-radio-error] + .field-help {
  order: -1;
}
.number-field {
  margin-bottom: calc(var(--ha-space-5, 20px) / 2);
}
label {
  display: block;
  margin-bottom: var(--ha-space-1, 4px);
}
.visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  margin: 0;
  overflow: hidden;
  clip-path: inset(50%);
}
.input,
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px);
}
.actions {
  justify-content: flex-end;
}
.stacked-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  margin-block-start: var(--ha-space-4, 16px);
  padding-block-start: var(--ha-space-3, 12px);
  border-block-start: 1px solid var(--divider-color);
  overflow-wrap: anywhere;
}
input,
button {
  background: var(--secondary-background-color);
  color: var(--primary-text-color);
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-border-radius-md, 8px);
  min-height: 44px;
  padding: 0 var(--ha-space-3, 12px);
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
/* Keep the native date and time segments visible when the text grows. */
input[type="datetime-local"]::-webkit-datetime-edit,
input[type="datetime-local"]::-webkit-datetime-edit-fields-wrapper {
  white-space: normal;
}
input[type="datetime-local"]::-webkit-datetime-edit-fields-wrapper {
  display: inline-flex;
  flex-wrap: wrap;
}
input[type="datetime-local"]::-webkit-datetime-edit-text {
  white-space: pre;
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
.short-pair.field-row {
  column-gap: var(--ha-space-2, 8px);
}
.field-row {
  column-gap: var(--ha-space-3, 12px);
  display: flex;
  flex-wrap: wrap;
}
.short-pair:has(+ .error) > .field {
  margin-bottom: var(--ha-space-1, 4px);
}
.short-pair + .error {
  display: block;
}
.short-pair > .field {
  margin-bottom: var(--ha-space-2, 8px);
}
.field-row .field {
  flex-grow: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.row-help {
  display: block;
  color: var(--secondary-text-color);
  margin-block-end: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
.row-intro,
.row-help {
  flex: 0 0 100%;
  min-width: 0;
}
</style>
