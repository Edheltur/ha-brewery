<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { GrainInput } from "../planning-draft";
import DecimalInput from "../forms/decimal-input.vue";
import { decimalFormatter, parseDecimal } from "../forms/form-values";
import { createQuantityFormatter } from "../quantity-format";
import { callBreweryWS, wsErrorCode } from "../websocket/home-assistant";
import type { Commands } from "../websocket/models.jsonschema";
import GrainConditioning from "./grain-conditioning.vue";
import GrainSummary from "./grain-summary.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

type Preview = Commands["brewery/batches/preview_grain"]["result"];
type Draft = Pick<
  Commands["brewery/batches/preview_grain"]["request"],
  "milling_indices" | "grain_conditioning"
>;
const props = defineProps<{
  recipeId: string;
  recipeRevision: number;
  scale: number | undefined;
  saved?: Draft;
  defaultConditioning?: number;
  initialDraft?: GrainInput;
  initialPreviewPaused?: boolean;
  requireReconfirmation?: boolean;
  restoreFocus?: boolean;
  editing?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{
  change: [draft: Draft, valid: boolean, defaults: number[], invalid?: boolean];
  reload: [];
  draftChange: [draft: GrainInput];
  previewPaused: [paused: boolean];
}>();
const { onlineContext, hass, i18n, formatting } = useRecipeScreenUi();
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
function publishDraft() {
  emit("draftChange", {
    selection: selection.value,
    conditioning: conditioning.value,
    recipeRevision: props.recipeRevision,
    needsConfirmation: needsConfirmation.value,
  });
}
watch([selection, conditioning, needsConfirmation], publishDraft, { flush: "sync" });

let initialPreviewPaused = props.initialPreviewPaused ?? false;
let unmounting = false;
onBeforeUnmount(() => {
  unmounting = true;
});
function pauseInitialPreview() {
  initialPreviewPaused = true;
  // Preserve the basis for selection confirmation when the parent replaces this editor.
  publishDraft();
  emit("previewPaused", true);
}
const conditioningText = computed(() => {
  if (conditioning.value !== undefined) return conditioning.value;
  const value = initialConditioning;
  return value === undefined
    ? ""
    : decimalFormatter(formatting.value.language, formatting.value.numberFormat)(value);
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
let previewKey: string | undefined;
const pending = ref(false);
const error = ref(false);
const retry = ref(0);
const stale = ref(false);
const invalidSavedSelection = ref(false);
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat),
);
const outdated = computed(() => Boolean(preview.value) && !ready.value);
const options = computed(() => preview.value?.options ?? []);
const checked = computed(() =>
  options.value
    .filter(({ index }) => selection.value === undefined || selection.value.includes(index))
    .map(({ index }) => index),
);

const conditioningWater = computed(() => {
  const grain = preview.value?.grain;
  if (!grain) return undefined;
  return (
    grain.conditioning?.water_mass ??
    (grain.milling_mass?.value === 0 ? { value: 0, unit: "g" } : undefined)
  );
});

function payload(): Draft {
  return {
    ...(selection.value !== undefined ? { milling_indices: selection.value } : {}),
    ...(selection.value?.length !== 0 && validPercentage.value && percentage.value !== undefined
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

const connectionReady = ref(false);
watch(
  [onlineContext, () => hass.value?.connection],
  ([available, connection], _, onCleanup) => {
    const ready = () => (connectionReady.value = true);
    const disconnected = () => (connectionReady.value = false);
    connection?.addEventListener("ready", ready);
    connection?.addEventListener("disconnected", disconnected);
    onCleanup(() => {
      disconnected();
      connection?.removeEventListener("ready", ready);
      connection?.removeEventListener("disconnected", disconnected);
    });
    connectionReady.value = available && (connection?.connected ?? true);
  },
  { immediate: true, flush: "sync" },
);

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
    connectionReady,
  ],
  async ([recipeId, revision, scale], previous, onCleanup) => {
    if (unmounting) return;
    const client = hass.value;
    ready.value = false;
    if (props.editing && !connectionReady.value && pending.value && !preview.value)
      pauseInitialPreview();
    pending.value = false;
    if (previous?.length && (recipeId !== previous[0] || revision !== previous[1])) {
      preview.value = undefined;
    }
    error.value = false;
    if (!props.editing) stale.value = false;
    const invalid = selection.value?.length !== 0 && !validPercentage.value;
    if (props.editing) {
      if (!invalid && !needsConfirmation.value) emit("change", payload(), false, []);
      else emit("change", payload(), false, [], true);
    }
    if (!connectionReady.value) previewKey = undefined;
    if (!client || !connectionReady.value || scale === undefined || invalid) return;
    // Reconnection alone does not retry an interrupted editor preview.
    if (props.editing && previous?.at(-1) === false) return;
    if (props.editing && (stale.value || initialPreviewPaused)) {
      const grainChanged =
        previous?.length &&
        (selection.value !== previous[3] ||
          conditioning.value !== previous[4] ||
          needsConfirmation.value !== previous[5]);
      if (!grainChanged) return;
      if (stale.value) {
        emit("reload");
        return;
      }
      initialPreviewPaused = false;
      emit("previewPaused", false);
    }
    const request = {
      type: "brewery/batches/preview_grain",
      recipe_id: recipeId,
      expected_recipe_revision: revision,
      recipe_scale: scale,
      ...payload(),
    } as const;
    const key = JSON.stringify(request);
    pending.value = true;
    let active = true;
    onCleanup(() => {
      active = false;
    });
    try {
      // A new water preview can confirm the same scale (for example after a reserve edit).
      if (!preview.value || previous?.[2] !== undefined || key !== previewKey) {
        const result = await callBreweryWS(client, request);
        if (!active) return;
        preview.value = result;
        previewKey = key;
      }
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
      error.value = !props.editing;
      stale.value = code === "planning_conflict";
      if (props.editing && !preview.value && !stale.value && code !== "milling_selection_outdated")
        pauseInitialPreview();
    } finally {
      if (active) pending.value = false;
    }
  },
  { immediate: true, flush: "sync" },
);
</script>

<template>
  <div v-if="preview?.grain.has_grain || editing || pending || error || invalidSavedSelection">
    <p v-if="invalidSavedSelection || needsConfirmation" role="alert">
      {{ i18n.t("batch.messages.milling_selection_outdated") }}
    </p>
    <GrainSummary
      :total="preview?.grain.total_mass"
      :milling="preview?.grain.milling_mass"
      :reserve-status="!editing"
      :outdated="outdated"
      :pending="!editing && pending"
    />
    <ul v-if="!editing && preview?.grain.requires_milling" class="grain-options">
      <li
        v-for="option in options.filter(({ index }) => checked.includes(index))"
        :key="option.index"
        class="grain-option"
      >
        <span>{{ option.name }}</span>
        <span>{{ formatter.quantity(option.mass, "source") }}</span>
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
    <GrainConditioning v-if="editing" compact :water="conditioningWater" :outdated="outdated">
      <DecimalInput
        class="conditioning"
        draft-focus-name="grain_conditioning"
        :restore-focus="restoreFocus"
        :value="conditioningText"
        :label="i18n.t('ui.planning.grain_moistening')"
        unit="%"
        :disabled="disabled || (preview && !checked.length && !needsConfirmation)"
        :error="
          validPercentage || selection?.length === 0 || (preview && !checked.length)
            ? undefined
            : i18n.t('ui.form.invalid')
        "
        @input="conditioning = $event"
      />
    </GrainConditioning>
    <GrainConditioning
      v-else-if="
        !editing &&
        preview?.grain.requires_milling &&
        (preview.grain.conditioning || saved?.grain_conditioning === 0)
      "
      :percentage="preview.grain.conditioning?.percentage ?? { value: 0, unit: '%' }"
      :water="preview.grain.conditioning?.water_mass"
      :outdated="outdated"
    />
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
.grain-options {
  list-style: none;
  margin: 0;
  padding: 0;
}
.grain-options .grain-option {
  min-height: 0;
  padding-block: 0.125em;
}
.grain-option > :last-child {
  text-align: end;
  font-variant-numeric: tabular-nums;
}
.native-grain-option,
.grain-option {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, max-content);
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
