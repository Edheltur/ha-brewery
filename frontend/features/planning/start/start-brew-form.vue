<script setup lang="ts">
import SectionPending from "../../../shared/components/section-pending.vue";
import { computed } from "vue";
import BreweryForm from "../../../shared/forms/brewery-form.vue";
import {
  useHaComponents,
  type HaComponentGroup,
  type HaSelectorConfig,
} from "../../../shared/ha/ha-components";
import type { FormDefinition } from "../../../shared/forms/models.jsonschema";
import type { BreweryLocalization } from "../../../shared/localization/localization";
import type { HomeAssistant } from "../../../websocket/home-assistant";
import { instrumentPrinciple } from "../../../shared/formatting/instrument-display";
import {
  instrumentPrinciples,
  type InstrumentPrinciple,
  type StartBrewDraft,
} from "./start-brew-draft";

const props = defineProps<{
  definition: FormDefinition;
  draft: StartBrewDraft;
  hass: HomeAssistant;
  i18n: BreweryLocalization;
  pending: boolean;
  confirmDisabled: boolean;
  confirmDescription?: string;
}>();
const emit = defineEmits<{
  confirm: [instruments: string[]];
  cancel: [];
  draft: [draft: StartBrewDraft];
}>();
const actions: FormDefinition = { schema: [], data: {} };
const options = computed(() => {
  const field = props.definition.schema.find(({ name }) => name === "instruments");
  const selector = field && "selector" in field ? field.selector : undefined;
  return selector && "select" in selector
    ? selector.select.options.map(({ value, label, label_key }) => ({
        value,
        label: label ?? props.i18n.translateDynamic(label_key) ?? value,
        principle: instrumentPrinciple(value),
      }))
    : [];
});

function instrumentList(options: { value: string; label: string }[]) {
  const ids = new Set(options.map(({ value }) => value));
  const selector: HaSelectorConfig = { select: { multiple: true, mode: "list", options } };
  return { ids, selector };
}

const groups = computed(() =>
  instrumentPrinciples.map((principle) => ({
    principle,
    ...instrumentList(options.value.filter((option) => option.principle === principle)),
  })),
);
const unclassified = computed(() =>
  instrumentList(
    options.value.filter(({ principle }) =>
      instrumentPrinciples.every((known) => known !== principle),
    ),
  ),
);
const required = (): HaComponentGroup[] =>
  options.value.length ? ["expansion", "selector", "select"] : [];
const { state: components, stateOf } = useHaComponents(required, () => props.hass);
// Mount the host while the list implementation is still loading: the host starts that import.
const mountLists = computed(
  () => stateOf("expansion") === "ready" && stateOf("selector") === "ready",
);
const inputsDisabled = computed(() => props.pending || components.value !== "ready");

function selectedFor(ids: ReadonlySet<string>) {
  return props.draft.instruments.filter((id) => ids.has(id));
}

function replaceSelection(ids: ReadonlySet<string>, value: unknown) {
  if (inputsDisabled.value || !Array.isArray(value)) return;
  const choices = new Set(value);
  const next = new Set(props.draft.instruments.filter((id) => !ids.has(id) || choices.has(id)));
  for (const id of ids) {
    if (choices.has(id)) next.add(id);
  }
  emit("draft", { ...props.draft, instruments: [...next] });
}

function toggleGroup(principle: InstrumentPrinciple, expanded: boolean) {
  const groups = props.draft.expanded;
  if (groups.includes(principle) === expanded) return;
  emit("draft", {
    ...props.draft,
    expanded: expanded ? [...groups, principle] : groups.filter((entry) => entry !== principle),
  });
}

function confirm() {
  if (inputsDisabled.value || props.confirmDisabled) return;
  emit("confirm", selectedFor(new Set(options.value.map(({ value }) => value))));
}
</script>

<template>
  <BreweryForm
    :definition="actions"
    :hass="hass"
    :i18n="i18n"
    :pending="pending"
    :confirm-description="confirmDescription"
    :confirm-disabled="confirmDisabled || components !== 'ready'"
    :confirm-label="i18n.t('ui.planning.start')"
    @confirm="confirm"
    @cancel="emit('cancel')"
  >
    <template #before-actions>
      <fieldset v-if="options.length" class="instruments" :disabled="pending">
        <legend>{{ i18n.t("ui.planning.instruments") }}</legend>
        <p class="notice">{{ i18n.t("ui.planning.instruments_notice") }}</p>
        <template v-if="mountLists">
          <ha-expansion-panel
            v-for="group in groups"
            :key="group.principle"
            :expanded="draft.expanded.includes(group.principle)"
            @expanded-changed="toggleGroup(group.principle, $event.detail.expanded)"
            :header="i18n.t(`ui.planning.instrument_groups.${group.principle}`)"
            :secondary="
              i18n.t('ui.planning.instrument_groups.count', {
                count: selectedFor(group.ids).length,
                total: group.ids.size,
              })
            "
          >
            <ha-selector
              v-if="group.ids.size"
              :name="group.principle"
              :hass.prop="hass"
              :selector.prop="group.selector"
              :value.prop="selectedFor(group.ids)"
              :disabled.prop="inputsDisabled"
              :required.prop="false"
              @value-changed="replaceSelection(group.ids, $event.detail.value)"
            />
          </ha-expansion-panel>
          <ha-selector
            v-if="unclassified.ids.size"
            name="instruments"
            :hass.prop="hass"
            :selector.prop="unclassified.selector"
            :value.prop="selectedFor(unclassified.ids)"
            :disabled.prop="inputsDisabled"
            :required.prop="false"
            @value-changed="replaceSelection(unclassified.ids, $event.detail.value)"
          />
        </template>
        <p v-if="components === 'error'" role="alert">
          {{ i18n.t("ui.states.component_unavailable") }}
        </p>
        <SectionPending v-else-if="components === 'loading'" />
      </fieldset>
      <slot />
    </template>
  </BreweryForm>
</template>

<style scoped>
.notice {
  color: var(--secondary-text-color);
}
.instruments {
  min-inline-size: 0;
  margin: 0 0 var(--ha-space-3, 12px);
  padding: 0;
  border: 0;
}
legend {
  padding: 0;
  margin-block-end: var(--ha-space-1, 4px);
  font-weight: 500;
}
ha-expansion-panel {
  display: block;
  margin-block-end: var(--ha-space-1, 4px);
}
</style>
