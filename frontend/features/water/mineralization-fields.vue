<script setup lang="ts">
import { computed } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { availableSaltForms, type MineralizationDraft } from "./mineralization-draft";

const props = defineProps<{ disabled: boolean; hasPotassiumTarget: boolean }>();
const draft = defineModel<MineralizationDraft>({ required: true });
const { i18n } = useRecipeScreenUi();
const saltForms = computed(() => availableSaltForms(props.hasPotassiumTarget));
const groups = computed(() => [...Map.groupBy(saltForms.value, (salt) => salt.base_salt_name)]);
const titles = computed(() =>
  Object.fromEntries(
    saltForms.value.map(({ name }) => [
      name,
      i18n.value.translateDynamic(`salts.${name}.title`) ?? name,
    ]),
  ),
);
const preferred = computed(() =>
  Object.fromEntries(
    groups.value.flatMap(([base, group]) => {
      const selected = draft.value.forms.filter((name) => group.some((salt) => salt.name === name));
      return selected.length > 1 ? [[base, selected[0]]] : [];
    }),
  ),
);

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
    action.closest("li")?.querySelector<HTMLElement>("ha-checkbox")?.focus();
  }
  const forms = draft.value.forms.filter((form) => form !== name);
  forms.splice(forms.indexOf(before), 0, name);
  draft.value = { ...draft.value, forms };
}
</script>

<template>
  <ha-expansion-panel
    :header="i18n.t('ui.planning.available_salts_count', { count: draft.forms.length })"
  >
    <ul v-for="[base, group] in groups" :key="base" class="forms">
      <li v-for="{ name } in group" :key="name">
        <ha-checkbox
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
            class="brewery-button-wrap preference"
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
</template>

<style scoped>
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
.forms ha-checkbox::part(base) {
  min-height: 44px;
  align-items: center;
}
.forms ha-checkbox::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
}
.preference {
  display: block;
  margin-inline-start: calc(var(--ha-space-5, 20px) + var(--ha-space-2, 8px));
  color: var(--secondary-text-color);
}
ha-button.preference {
  width: fit-content;
  max-width: calc(100% - 20px - var(--ha-space-2, 8px));
}
ha-button::part(base) {
  padding-inline: 0;
  justify-content: flex-start;
}
ha-button::part(label) {
  text-align: start;
}
</style>
