<script setup lang="ts">
import { computed, useTemplateRef, watch } from "vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{
  label: string;
  checked: boolean;
  pending: boolean;
  disabled: boolean;
  status?: string;
}>();
defineEmits<{ toggle: [] }>();
const { i18n } = useRecipeScreenUi();
const action = computed(() =>
  i18n.value.t(
    props.checked ? "brew.preparation.clear_readiness" : "brew.preparation.confirm_readiness",
  ),
);
const group = useTemplateRef<HTMLElementTagNameMap["ha-expansion-panel"]>("group");
const actionButton = useTemplateRef<HTMLElement>("actionButton");
watch(
  () => props.checked,
  (checked) => {
    if (checked && group.value?.expanded) {
      const panel = group.value;
      const root = panel.getRootNode() as Document | ShadowRoot;
      const returnFocus = root.activeElement === actionButton.value;
      panel.expanded = false;
      if (returnFocus) panel.shadowRoot?.querySelector<HTMLElement>('[part="summary"]')?.focus();
    }
  },
);
</script>

<template>
  <ha-expansion-panel ref="group" :header="label">
    <span slot="leading-icon" class="readiness-icon" aria-hidden="true">
      <ha-icon v-if="checked" icon="mdi:check" />
    </span>
    <div class="content">
      <slot />
      <ha-button
        ref="actionButton"
        appearance="plain"
        type="button"
        :accessible-label="`${action} · ${label}`"
        :disabled.prop="disabled && !pending"
        :loading.prop="pending"
        :aria-disabled="disabled"
        :aria-busy="pending"
        @click="!disabled && $emit('toggle')"
      >
        {{ action }}
      </ha-button>
      <span class="status" role="status">{{ pending ? status : "" }}</span>
    </div>
  </ha-expansion-panel>
</template>

<style scoped>
.content {
  display: grid;
  gap: 0.375rem;
  padding: 0 0.25rem 0.25rem;
}
ha-expansion-panel {
  --expansion-panel-content-padding: 0;
  border-block-end: 1px solid var(--divider-color);
}
.readiness-icon {
  display: grid;
  place-items: center;
  inline-size: 24px;
  block-size: 24px;
  color: var(--success-color, #388e3c);
}
ha-button {
  justify-self: start;
  max-inline-size: 100%;
  --ha-button-height: 44px;
}
ha-button::part(base) {
  height: auto;
  min-height: var(--ha-button-height);
}
ha-button::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.25;
}
.status {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
