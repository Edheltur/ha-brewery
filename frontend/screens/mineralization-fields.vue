<script setup lang="ts">
import { computed, useId } from "vue";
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

const id = useId();
const haTabs = customElements.get("ha-tab-group") && customElements.get("ha-tab-group-tab");
const groups = [...Map.groupBy(saltForms, (salt) => salt.base_salt_name)];
const titles = computed(() =>
  Object.fromEntries(
    saltForms.map(({ name }) => [name, i18n.value.translateDynamic(`salts.${name}.title`) ?? name]),
  ),
);
const preferred = computed(() =>
  Object.fromEntries(
    groups.flatMap(([base, group]) => {
      const selected = draft.value.forms.filter((name) => group.some((salt) => salt.name === name));
      return selected.length > 1 ? [[base, selected[0]]] : [];
    }),
  ),
);

function selectMode(option: string) {
  if (!props.disabled && (option === "inverse" || option === "direct") && mode.value !== option)
    draft.value = { ...draft.value, mode: option };
}

function moveTab(event: KeyboardEvent, option: MineralizationDraft["mode"]) {
  const opposite = option === "inverse" ? "direct" : "inverse";
  const next = { ArrowLeft: opposite, ArrowRight: opposite, Home: "inverse", End: "direct" }[
    event.key
  ];
  if (!next || props.disabled || event.altKey || event.metaKey) return;
  event.preventDefault();
  selectMode(next);
  (event.currentTarget as HTMLElement).parentElement
    ?.querySelector<HTMLElement>(`[id="${id}-${next}"]`)
    ?.focus();
}

function selectForm(name: string, selected: boolean) {
  const forms = draft.value.forms;
  draft.value = {
    ...draft.value,
    forms: selected ? [...forms, name] : forms.filter((form) => form !== name),
  };
}

function prefer(name: string, base: string, event: MouseEvent) {
  const before = preferred.value[base];
  if (!before || before === name) return;
  const action = event.currentTarget as HTMLElement;
  const root = action.getRootNode() as Document | ShadowRoot;
  if (root.activeElement === action) {
    action.closest("li")?.querySelector<HTMLElement>("ha-checkbox, input")?.focus();
  }
  const forms = draft.value.forms.filter((form) => form !== name);
  forms.splice(forms.indexOf(before), 0, name);
  draft.value = { ...draft.value, forms };
}

function focusDose(event: MouseEvent) {
  const label = event.currentTarget as HTMLLabelElement;
  // The native label handles its own control. HA delegates host focus to the inner input.
  if (props.disabled || label.control) return;
  label.nextElementSibling?.querySelector<HTMLElement>("ha-input")?.focus();
}

function doseError(name: string) {
  const raw = draft.value.doses[name]?.trim();
  if (!raw) return;
  const value = parseDecimal(raw);
  if (value === undefined || value < 0) return i18n.value.t("ui.planning.invalid_dose");
}
</script>

<template>
  <ha-tab-group
    v-if="hasTargets && haTabs"
    class="modes"
    :active="mode"
    :aria-label="i18n.t('ui.planning.mineralization')"
    @wa-tab-show="selectMode($event.detail.name)"
  >
    <ha-tab-group-tab
      v-for="option in modes"
      :id="`${id}-${option}`"
      :key="option"
      slot="nav"
      :panel="option"
      :aria-controls="`${id}-panel-${option}`"
      :disabled.prop="disabled"
    >
      {{ i18n.t(option === "inverse" ? "ui.planning.by_profile" : "ui.planning.by_doses") }}
    </ha-tab-group-tab>
  </ha-tab-group>
  <div
    v-else-if="hasTargets"
    class="modes fallback-tabs"
    role="tablist"
    :aria-label="i18n.t('ui.planning.mineralization')"
  >
    <button
      v-for="option in modes"
      :id="`${id}-${option}`"
      :key="option"
      type="button"
      role="tab"
      :aria-selected="mode === option"
      :aria-controls="`${id}-panel-${option}`"
      :tabindex="mode === option ? 0 : -1"
      :disabled="disabled"
      @click="selectMode(option)"
      @keydown="moveTab($event, option)"
    >
      {{ i18n.t(option === "inverse" ? "ui.planning.by_profile" : "ui.planning.by_doses") }}
    </button>
  </div>
  <div
    v-if="hasTargets"
    v-show="mode === 'inverse'"
    :id="`${id}-panel-inverse`"
    role="tabpanel"
    :aria-labelledby="`${id}-inverse`"
  >
    <ha-expansion-panel
      :header="i18n.t('ui.planning.available_salts_count', { count: draft.forms.length })"
    >
      <ul v-for="[base, group] in groups" :key="base" class="forms">
        <li v-for="{ name } in group" :key="name">
          <label v-if="nativeCheckbox">
            <input
              type="checkbox"
              :value="name"
              :checked="draft.forms.includes(name)"
              :disabled="disabled"
              @change="selectForm(name, ($event.target as HTMLInputElement).checked)"
            />
            {{ titles[name] }}
          </label>
          <ha-checkbox
            v-else
            :disabled.prop="disabled"
            :checked.prop="draft.forms.includes(name)"
            @change="selectForm(name, ($event.currentTarget as HTMLInputElement).checked)"
          >
            {{ titles[name] }}
          </ha-checkbox>
          <template v-if="preferred[base] && draft.forms.includes(name)">
            <span v-if="preferred[base] === name" class="preference">
              {{ i18n.t("ui.planning.preferred_form") }}
            </span>
            <ha-button
              v-else
              class="preference"
              type="button"
              appearance="plain"
              :disabled.prop="disabled"
              :aria-label="i18n.t('ui.planning.prefer_salt', { salt: titles[name] ?? name })"
              @click="prefer(name, base, $event)"
            >
              {{ i18n.t("ui.planning.prefer_form") }}
            </ha-button>
          </template>
        </li>
      </ul>
    </ha-expansion-panel>
  </div>
  <div
    v-show="mode === 'direct'"
    :id="`${id}-panel-direct`"
    :role="hasTargets ? 'tabpanel' : undefined"
    :aria-labelledby="hasTargets ? `${id}-direct` : undefined"
    class="doses"
  >
    <div v-for="{ name } in saltForms" :key="name" class="dose">
      <label :for="`${id}-dose-${name}`" @click="focusDose">{{ titles[name] }}</label>
      <div class="dose-input">
        <DecimalInput
          :field-id="`${id}-dose-${name}`"
          :value="draft.doses[name] ?? ''"
          :accessible-label="titles[name]"
          :unit="i18n.t('ui.planning.dose_unit')"
          :error="doseError(name)"
          :disabled="disabled"
          @input="draft = { ...draft, doses: { ...draft.doses, [name]: $event } }"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.modes {
  display: block;
  margin-block: 8px;
  min-width: 0;
}
ha-tab-group-tab {
  flex: 1 1 0;
  min-width: 0;
  --wa-space-l: 8px;
}
ha-tab-group-tab::part(base) {
  display: flex;
  justify-content: center;
  padding-inline: 4px;
}
ha-tab-group-tab::part(base),
.fallback-tabs button {
  min-height: 44px;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: center;
}
.fallback-tabs {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  border-bottom: 2px solid var(--divider-color);
}
.fallback-tabs button {
  background: none;
  border: 0;
  border-bottom: 2px solid transparent;
  color: inherit;
  font: inherit;
}
.fallback-tabs button[aria-selected="true"] {
  border-bottom-color: var(--primary-color);
}
.forms {
  margin: 0;
  padding: 0;
  list-style: none;
}
.forms + .forms {
  border-block-start: 1px solid var(--divider-color);
}
.forms ha-checkbox {
  display: block;
}
.forms ha-checkbox::part(base),
.forms label {
  min-height: 44px;
  align-items: center;
}
.forms ha-checkbox::part(label),
.forms label,
.dose label {
  white-space: normal;
  overflow-wrap: anywhere;
}
.forms label {
  display: flex;
  gap: 8px;
}
.preference {
  display: block;
  margin-inline-start: calc(20px + var(--ha-space-2, 8px));
  color: var(--secondary-text-color);
}
ha-button.preference {
  width: fit-content;
  max-width: calc(100% - 20px - var(--ha-space-2, 8px));
}
ha-button::part(base) {
  height: auto;
  min-height: 44px;
  padding-inline: 0;
  justify-content: flex-start;
}
ha-button::part(label) {
  text-align: start;
  white-space: normal;
  overflow-wrap: anywhere;
}
.doses {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  margin-block: 8px;
}
.dose {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
.dose label {
  flex: 1 1 8em;
  min-width: 0;
}
.dose-input {
  width: min(100%, max(7em, 104px));
  margin-inline-start: auto;
}
</style>
