<script setup lang="ts">
import { computed } from "vue";
import DecimalInput from "../forms/decimal-input.vue";
import { parseDecimal } from "../forms/form-values";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import { saltForms, type MineralizationDraft } from "./mineralization-draft";

const props = defineProps<{ hasTargets: boolean; disabled: boolean }>();
const draft = defineModel<MineralizationDraft>({ required: true });
const { i18n } = useRecipeScreenUi();
const mode = computed(() => (props.hasTargets ? draft.value.mode : "direct"));
const nativeCheckbox = !customElements.get("ha-checkbox");
const modes = ["inverse", "direct"] as const;

function selectForm(name: string, selected: boolean) {
  const forms = draft.value.forms;
  draft.value = {
    ...draft.value,
    forms: selected ? [...forms, name] : forms.filter((form) => form !== name),
  };
}

function preferredAlternative(name: string, base: string) {
  const first = draft.value.forms.find((form) =>
    saltForms.some((salt) => salt.name === form && salt.base_salt_name === base),
  );
  return first !== name && draft.value.forms.includes(name) ? first : undefined;
}

function prefer(name: string, base: string) {
  const before = preferredAlternative(name, base);
  if (!before) return;
  const forms = draft.value.forms.filter((form) => form !== name);
  forms.splice(forms.indexOf(before), 0, name);
  draft.value = { ...draft.value, forms };
}

function doseError(name: string) {
  const raw = draft.value.doses[name]?.trim();
  if (!raw) return;
  const value = parseDecimal(raw);
  if (value === undefined || value < 0) return i18n.value.t("ui.planning.invalid_dose");
}
</script>

<template>
  <div
    v-if="hasTargets"
    class="modes"
    role="group"
    :aria-label="i18n.t('ui.planning.mineralization')"
  >
    <ha-button
      v-for="option in modes"
      :key="option"
      type="button"
      :appearance="mode === option ? 'filled' : 'outlined'"
      :aria-pressed="mode === option"
      :disabled.prop="disabled"
      @click="mode !== option && (draft = { ...draft, mode: option })"
    >
      {{ i18n.t(option === "inverse" ? "ui.planning.by_profile" : "ui.planning.by_doses") }}
    </ha-button>
  </div>
  <ha-expansion-panel
    v-if="mode === 'inverse'"
    :header="i18n.t('ui.planning.available_salts_count', { count: draft.forms.length })"
  >
    <ul class="forms">
      <li v-for="{ name, base_salt_name } in saltForms" :key="name">
        <label v-if="nativeCheckbox">
          <input
            type="checkbox"
            :value="name"
            :checked="draft.forms.includes(name)"
            :disabled="disabled"
            @change="selectForm(name, ($event.target as HTMLInputElement).checked)"
          />
          {{ i18n.translateDynamic(`salts.${name}.title`) ?? name }}
        </label>
        <ha-checkbox
          v-else
          :disabled.prop="disabled"
          :checked.prop="draft.forms.includes(name)"
          @change="selectForm(name, ($event.currentTarget as HTMLInputElement).checked)"
        >
          {{ i18n.translateDynamic(`salts.${name}.title`) ?? name }}
        </ha-checkbox>
        <ha-button
          v-if="preferredAlternative(name, base_salt_name)"
          type="button"
          appearance="plain"
          :disabled.prop="disabled"
          :aria-label="
            i18n.t('ui.planning.prefer_salt', {
              salt: i18n.translateDynamic(`salts.${name}.title`) ?? name,
            })
          "
          @click="prefer(name, base_salt_name)"
        >
          {{ i18n.t("ui.planning.prefer_form") }}
        </ha-button>
      </li>
    </ul>
  </ha-expansion-panel>
  <div v-else class="doses">
    <DecimalInput
      v-for="{ name } in saltForms"
      :key="name"
      :field-id="`dose-${name}`"
      :value="draft.doses[name] ?? ''"
      :label="i18n.translateDynamic(`salts.${name}.title`)"
      :unit="i18n.t('ui.planning.dose_unit')"
      :error="doseError(name)"
      :disabled="disabled"
      @input="draft = { ...draft, doses: { ...draft.doses, [name]: $event } }"
    />
  </div>
</template>

<style scoped>
.modes,
.doses {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 8em), 1fr));
  gap: 8px;
  margin-block: 8px;
}
ha-button::part(base) {
  height: auto;
  min-height: 44px;
}
ha-button::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
}
.forms {
  padding: 0;
  list-style: none;
}
.forms ha-checkbox {
  display: block;
}
.forms ha-checkbox::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
}
.forms label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
}
</style>
