<script setup lang="ts">
import { useTemplateRef } from "vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

defineProps<{ disabled: boolean; pending?: boolean }>();
const emit = defineEmits<{ select: [value: string, trigger: HTMLElement] }>();
const { i18n } = useRecipeScreenUi();
const trigger = useTemplateRef<HTMLElement>("trigger");
const moreIcon =
  "M16 12a2 2 0 1 1 4 0 2 2 0 0 1-4 0m-6 0a2 2 0 1 1 4 0 2 2 0 0 1-4 0m-6 0a2 2 0 1 1 4 0 2 2 0 0 1-4 0";

function select(event: CustomEvent<{ item: { value: string } }>) {
  if (trigger.value) emit("select", event.detail.item.value, trigger.value);
}
</script>

<template>
  <ha-dropdown placement="top-end" @wa-select="select">
    <ha-icon-button
      ref="trigger"
      slot="trigger"
      :label="i18n.t('brew.messages.more_actions')"
      :path="pending ? '' : moreIcon"
      :aria-busy="Boolean(pending)"
      :disabled="disabled"
    >
      <ha-spinner v-if="pending" aria-hidden="true" />
    </ha-icon-button>
    <slot />
  </ha-dropdown>
</template>

<style scoped>
ha-icon-button {
  --ha-icon-button-size: 44px;
}
ha-spinner {
  display: block;
  --ha-spinner-size: 24px;
}
</style>
