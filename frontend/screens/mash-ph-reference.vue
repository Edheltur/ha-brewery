<script setup lang="ts">
import type { Commands } from "../websocket/models.jsonschema";
import { useRecipeScreenUi } from "./recipe-screen-ui";

defineProps<{
  points?: Commands["brewery/batches/create_form"]["result"]["author_mash_ph"];
  number: (value: number) => string;
  invalid: boolean;
  disabled: boolean;
}>();
defineEmits<{ restore: [] }>();
const { i18n } = useRecipeScreenUi();
</script>

<template>
  <p>{{ i18n.t("ui.planning.mash_ph_temperature") }}</p>
  <template v-if="points?.length">
    <p>{{ i18n.t("ui.planning.author_mash_ph") }}</p>
    <ul>
      <li v-for="({ step, at, value }, index) in points" :key="index">
        {{ step }} · {{ i18n.t(`ui.planning.author_mash_ph_${at}`) }} · {{ number(value) }}
      </li>
    </ul>
  </template>
  <p v-if="invalid" role="status">{{ i18n.t("ui.planning.invalid_mash_ph") }}</p>
  <ha-button type="button" appearance="plain" :disabled="disabled" @click="$emit('restore')">
    {{ i18n.t("ui.planning.restore_mash_ph") }}
  </ha-button>
</template>
