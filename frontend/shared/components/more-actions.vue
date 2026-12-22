<script setup lang="ts">
import { useDelayedPending } from "./use-delayed-pending";
import { useTemplateRef } from "vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{
  disabled: boolean;
  pending?: boolean;
  immediate?: boolean;
  delayPending?: boolean;
}>();
const delayed = useDelayedPending(() => Boolean(props.delayPending && props.pending));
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
  <div class="more-actions">
    <ha-dropdown placement="top-end" @wa-select="select">
      <ha-icon-button
        ref="trigger"
        slot="trigger"
        :label="i18n.t('brew.messages.more_actions')"
        :path="immediate || (delayPending ? delayed : pending) ? '' : moreIcon"
        :aria-busy="Boolean(immediate || pending)"
        :disabled="disabled"
      >
        <ha-spinner v-if="immediate || (delayPending ? delayed : pending)" aria-hidden="true" />
      </ha-icon-button>
      <slot />
      <template v-if="$slots.danger">
        <hr />
        <slot name="danger" />
      </template>
    </ha-dropdown>
  </div>
</template>

<style scoped>
.more-actions {
  /* HA renders the dropdown host with display: contents. */
  --ha-icon-button-size: 44px;
  grid-column: 2;
  justify-self: end;
  inline-size: var(--ha-icon-button-size);
}
hr {
  align-self: stretch;
  min-block-size: 0;
  block-size: 0;
  margin: var(--ha-space-1, 4px) 0;
  border: 0;
  border-block-start: 1px solid var(--divider-color, currentColor);
}
ha-spinner {
  display: block;
  --ha-spinner-size: 24px;
}
</style>
