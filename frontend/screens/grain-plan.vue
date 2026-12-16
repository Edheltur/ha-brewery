<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { GrainInput } from "../planning-draft";
import DecimalInput from "../forms/decimal-input.vue";
import { decimalFormatter, parseDecimal } from "../forms/form-values";
import { createQuantityFormatter } from "../quantity-format";
import { callBreweryWS, wsErrorCode } from "../websocket/home-assistant";
import type { Commands } from "../websocket/models.jsonschema";
import { useRecipeScreenUi } from "./recipe-screen-ui";

type Preview = Commands["brewery/batches/preview_grain"]["result"];
type Draft = Pick<
  Commands["brewery/batches/preview_grain"]["request"],
  "milling_indices" | "grain_conditioning"
>;
const props = defineProps<{
  recipeId: string;
  recipeRevision: number;
  scale: number;
  saved?: Draft;
  defaultConditioning?: number;
  initialDraft?: GrainInput;
  requireReconfirmation?: boolean;
  restoreFocus?: boolean;
  editing?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{
  change: [draft: Draft, valid: boolean, defaults: number[], invalid?: boolean];
  reload: [];
  draftChange: [draft: GrainInput];
}>();
const { hass, i18n } = useRecipeScreenUi();
const nativeCheckbox = !customElements.get("ha-checkbox");
const initialSelection = props.initialDraft?.selection;
const selectionOutdated =
  props.initialDraft?.recipeRevision !== props.recipeRevision &&
  (initialSelection !== undefined ||
    (props.requireReconfirmation && props.initialDraft !== undefined));
const needsConfirmation = ref(selectionOutdated || props.initialDraft?.needsConfirmation === true);
const selection = shallowRef(
  selectionOutdated ? [] : (initialSelection ?? props.saved?.milling_indices),
);
const initialConditioning = props.saved
  ? props.saved.grain_conditioning
  : props.defaultConditioning;
const conditioning = ref(props.initialDraft?.conditioning);
watch(
  [selection, conditioning, needsConfirmation],
  ([selection, conditioning, needsConfirmation]) => {
    emit("draftChange", {
      selection,
      conditioning,
      recipeRevision: props.recipeRevision,
      needsConfirmation,
    });
  },
  { flush: "sync" },
);
const conditioningText = computed(() => {
  if (conditioning.value !== undefined) return conditioning.value;
  const value = initialConditioning;
  return value === undefined
    ? ""
    : decimalFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format)(value);
});
const percentage = computed(() =>
  conditioning.value === undefined ? initialConditioning : parseDecimal(conditioning.value),
);
const validPercentage = computed(() => {
  const value = percentage.value;
  return value === undefined ? !conditioning.value?.trim() : value >= 0 && value <= 100;
});
const preview = shallowRef<Preview>();
const ready = ref(false);
const error = ref(false);
const retry = ref(0);
const stale = ref(false);
const invalidSavedSelection = ref(false);
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, hass.value!.language, hass.value?.locale?.number_format),
);
const options = computed(() => preview.value?.options ?? []);
const checked = computed(() =>
  options.value
    .filter(({ index }) => selection.value === undefined || selection.value.includes(index))
    .map(({ index }) => index),
);

function payload(): Draft {
  return {
    ...(selection.value !== undefined ? { milling_indices: selection.value } : {}),
    ...(validPercentage.value && percentage.value !== undefined
      ? { grain_conditioning: percentage.value }
      : {}),
  };
}

function confirmSelection() {
  needsConfirmation.value = false;
}

function toggle(index: number, selected: boolean) {
  selection.value = selected
    ? [...checked.value, index].sort((a, b) => a - b)
    : checked.value.filter((value) => value !== index);
}

watch(
  [
    () => props.recipeId,
    () => props.recipeRevision,
    () => props.scale,
    // A direct shallowRef source would also trigger on same-availability HA updates.
    () => selection.value,
    conditioning,
    needsConfirmation,
    retry,
    () => Boolean(hass.value),
  ],
  async (_values, _previous, onCleanup) => {
    const client = hass.value;
    ready.value = false;
    error.value = false;
    stale.value = false;
    const invalid = selection.value?.length !== 0 && !validPercentage.value;
    if (props.editing) {
      if (!invalid && !needsConfirmation.value) emit("change", payload(), false, []);
      else emit("change", payload(), false, [], true);
    }
    if (!client) {
      preview.value = undefined;
      return;
    }
    if (invalid) return;
    let active = true;
    onCleanup(() => {
      active = false;
    });
    try {
      const result = await callBreweryWS(client, {
        type: "brewery/batches/preview_grain",
        recipe_id: props.recipeId,
        expected_recipe_revision: props.recipeRevision,
        recipe_scale: props.scale,
        ...payload(),
      });
      if (!active) return;
      preview.value = result;
      ready.value = true;
      if (props.editing) {
        const draft = payload();
        if (draft.milling_indices !== undefined) draft.milling_indices = checked.value;
        if (needsConfirmation.value) emit("change", draft, false, checked.value, true);
        else emit("change", draft, true, checked.value);
      }
    } catch (failure) {
      if (!active) return;
      const code = wsErrorCode(failure);
      if (code === "milling_selection_outdated" && selection.value?.length) {
        invalidSavedSelection.value = true;
        if (props.editing) selection.value = [];
        return;
      }
      error.value = true;
      stale.value = code === "planning_conflict";
    }
  },
  { immediate: true, flush: "sync" },
);
</script>

<template>
  <div v-if="preview?.grain.has_grain || editing || error || invalidSavedSelection">
    <p v-if="invalidSavedSelection || needsConfirmation" role="alert">
      {{ i18n.t("batch.messages.milling_selection_outdated") }}
    </p>
    <dl v-if="ready && preview" class="grain-summary">
      <dt>{{ i18n.t("ui.planning.grain_total_mass") }}</dt>
      <dd>{{ formatter.quantity(preview.grain.total_mass, "source") }}</dd>
      <dt>{{ i18n.t("batch.fields.milling_indices") }}</dt>
      <dd>{{ formatter.quantity(preview.grain.milling_mass, "source") }}</dd>
    </dl>
    <ul v-if="!editing && ready && preview?.grain.requires_milling">
      <li
        v-for="option in options.filter(({ index }) => checked.includes(index))"
        :key="option.index"
      >
        {{ option.name }} · {{ formatter.quantity(option.mass, "source") }}
      </li>
    </ul>
    <fieldset v-if="editing && options.length" :disabled="disabled">
      <legend class="visually-hidden">{{ i18n.t("batch.fields.milling_indices") }}</legend>
      <template v-for="option in options" :key="option.index">
        <label v-if="nativeCheckbox" class="native-grain-option">
          <input
            type="checkbox"
            :checked="checked.includes(option.index)"
            @change="toggle(option.index, ($event.currentTarget as HTMLInputElement).checked)"
          />
          <span class="grain-option">
            <span>{{ option.name }}</span>
            <span>{{ formatter.quantity(option.mass, "source") }}</span>
          </span>
        </label>
        <ha-checkbox
          v-else
          :disabled.prop="disabled ?? false"
          :checked.prop="checked.includes(option.index)"
          @change="toggle(option.index, ($event.currentTarget as HTMLInputElement).checked)"
        >
          <span class="grain-option">
            <span>{{ option.name }}</span>
            <span>{{ formatter.quantity(option.mass, "source") }}</span>
          </span>
        </ha-checkbox>
      </template>
    </fieldset>
    <ha-button
      v-if="needsConfirmation && ready"
      type="button"
      appearance="plain"
      :disabled.prop="disabled"
      @click="confirmSelection"
    >
      {{ i18n.t("batch.actions.confirm_milling_selection") }}
    </ha-button>
    <DecimalInput
      v-if="editing && (checked.length || needsConfirmation)"
      class="conditioning"
      draft-focus-name="grain_conditioning"
      :restore-focus="restoreFocus"
      :value="conditioningText"
      :label="i18n.t('batch.fields.grain_conditioning')"
      unit="%"
      :disabled="disabled"
      :error="validPercentage ? undefined : i18n.t('ui.form.invalid')"
      @input="conditioning = $event"
    />

    <p v-if="ready && preview?.grain.conditioning">
      {{
        i18n.translateDynamic("process.hints.conditioning_instruction", {
          grain: formatter.quantity(preview.grain.milling_mass, "source") ?? "",
          percentage: formatter.quantity(preview.grain.conditioning.percentage, "source") ?? "",
          water: formatter.quantity(preview.grain.conditioning.water_mass, "source") ?? "",
        })
      }}
    </p>
    <p
      v-else-if="
        ready && !editing && preview?.grain.requires_milling && saved?.grain_conditioning === 0
      "
    >
      {{ i18n.t("batch.fields.grain_conditioning") }} · 0 %
    </p>
    <p v-if="error" role="alert">
      {{ i18n.t("ui.planning.grain_preview_error") }}
      <ha-button
        type="button"
        appearance="plain"
        :disabled.prop="disabled"
        @click="stale ? emit('reload') : retry++"
      >
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
    </p>
  </div>
</template>

<style scoped>
fieldset {
  min-inline-size: 0;
  margin: 0 0 0.75em;
  padding: 0;
  border: 0;
}
.visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.grain-summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 0.25em 0.5em;
}
.grain-summary dd {
  margin: 0;
  text-align: end;
}
.native-grain-option,
.grain-option {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.5em;
  min-height: 44px;
  overflow-wrap: anywhere;
}
.native-grain-option {
  grid-template-columns: auto minmax(0, 1fr);
}
.native-grain-option input {
  accent-color: var(--primary-color);
  inline-size: 1em;
  block-size: 1em;
}
ha-checkbox {
  display: block;
  width: 100%;
}
ha-checkbox::part(label) {
  flex: 1;
  min-width: 0;
}
</style>
