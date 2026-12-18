<script setup lang="ts">
import { computed, shallowRef } from "vue";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition } from "../forms/models.jsonschema";
import type { BreweryLocalization } from "../localization";
import type { HomeAssistant } from "../websocket/home-assistant";
import { instrumentType } from "./instrument-display";

const props = defineProps<{
  definition: FormDefinition;
  hass: HomeAssistant;
  i18n: BreweryLocalization;
  pending: boolean;
  confirmDisabled: boolean;
}>();
const emit = defineEmits<{ confirm: [instruments: string[]]; cancel: [] }>();
const actions: FormDefinition = { schema: [], data: {} };
const options = computed(() => {
  const field = props.definition.schema.find(({ name }) => name === "instruments");
  const selector = field && "selector" in field ? field.selector : undefined;
  return selector && "select" in selector
    ? selector.select.options.map(({ value, label, label_key }) => ({
        id: value,
        title: label ?? props.i18n.translateDynamic(label_key) ?? value,
        type: instrumentType(props.i18n, value),
      }))
    : [];
});
const selected = shallowRef(
  Array.isArray(props.definition.data.instruments) ? [...props.definition.data.instruments] : [],
);
// Keep the initial control stable if HA registers its checkbox while the form is open.
const nativeCheckbox = !customElements.get("ha-checkbox");

function toggle(id: string, event: Event) {
  if (props.pending) return;
  const { checked } = event.currentTarget as HTMLInputElement;
  const ids = new Set(selected.value);
  if (checked) ids.add(id);
  else ids.delete(id);
  selected.value = [...ids];
}

function confirm() {
  const available = new Set(options.value.map(({ id }) => id));
  emit(
    "confirm",
    selected.value.filter((id) => available.has(id)),
  );
}
</script>

<template>
  <BreweryForm
    :definition="actions"
    :hass="hass"
    :i18n="i18n"
    :pending="pending"
    :confirm-disabled="confirmDisabled"
    :confirm-label="i18n.t('ui.planning.start')"
    @confirm="confirm"
    @cancel="emit('cancel')"
  >
    <template #before-actions>
      <fieldset v-if="options.length" class="instruments" :disabled="pending">
        <legend>{{ i18n.t("ui.planning.instruments") }}</legend>
        <template v-for="option in options" :key="option.id">
          <label v-if="nativeCheckbox" class="native-option">
            <input
              type="checkbox"
              :value="option.id"
              :checked="selected.includes(option.id)"
              @change="toggle(option.id, $event)"
            />
            <span class="instrument-label">
              <span>{{ option.title }}</span>
              <span v-if="option.type" class="instrument-type">{{ option.type }}</span>
            </span>
          </label>
          <ha-checkbox
            v-else
            :value.prop="option.id"
            :disabled.prop="pending"
            :checked.prop="selected.includes(option.id)"
            @change="toggle(option.id, $event)"
          >
            <span class="instrument-label">
              <span>{{ option.title }}</span>
              <span v-if="option.type" class="instrument-type">{{ option.type }}</span>
            </span>
          </ha-checkbox>
        </template>
      </fieldset>
      <slot />
    </template>
  </BreweryForm>
</template>

<style scoped>
.instruments {
  min-inline-size: 0;
  margin: 0 0 12px;
  padding: 0;
  border: 0;
}
legend {
  padding: 0;
  margin-block-end: 4px;
  font-weight: 500;
}
ha-checkbox {
  display: block;
}
ha-checkbox::part(base),
.native-option {
  display: flex;
  align-items: center;
  min-block-size: 44px;
}
ha-checkbox::part(label) {
  flex: 1;
  min-inline-size: 0;
  white-space: normal;
}
.native-option {
  gap: 8px;
}
.native-option input {
  flex: none;
  accent-color: var(--primary-color);
}
.instrument-label {
  display: grid;
  min-inline-size: 0;
  padding-block: 4px;
  overflow-wrap: anywhere;
}
.instrument-type {
  color: var(--secondary-text-color, inherit);
}
</style>
