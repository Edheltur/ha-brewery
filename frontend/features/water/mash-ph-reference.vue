<script setup lang="ts">
import { useHaComponents } from "../../shared/ha/ha-components";
import type { Commands } from "../../websocket/models.jsonschema";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{
  points?: Commands["brewery/batches/create_form"]["result"]["author_mash_ph"];
  number: (value: number) => string;
  invalid: boolean;
  collapsible?: boolean;
}>();
const { i18n, hass } = useRecipeScreenUi();
const { state: expansion } = useHaComponents(
  () => (props.collapsible && props.points?.length ? ["expansion"] : []),
  () => hass.value,
);
</script>

<template>
  <p>{{ i18n.t("ui.planning.mash_ph_temperature") }}</p>
  <ha-expansion-panel
    v-if="collapsible && points?.length && expansion === 'ready'"
    .header="i18n.t('ui.planning.author_mash_ph')"
    outlined
  >
    <ul>
      <li v-for="({ step, at, value }, index) in points" :key="index">
        {{ step }} · {{ i18n.t(`ui.planning.author_mash_ph_${at}`) }} · {{ number(value) }}
      </li>
    </ul>
  </ha-expansion-panel>
  <template v-else-if="!collapsible && points?.length">
    <p>{{ i18n.t("ui.planning.author_mash_ph") }}</p>
    <ul>
      <li v-for="({ step, at, value }, index) in points" :key="index">
        {{ step }} · {{ i18n.t(`ui.planning.author_mash_ph_${at}`) }} · {{ number(value) }}
      </li>
    </ul>
  </template>
  <p v-if="invalid" role="status">{{ i18n.t("ui.planning.invalid_mash_ph") }}</p>
</template>
