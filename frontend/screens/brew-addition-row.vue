<script setup lang="ts">
import BrewOperationRow from "./brew-operation-row.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

defineProps<{
  icon: string;
  label: string;
  accessibleLabel?: string;
  detail?: string;
  pressed: boolean;
  pending: boolean;
  disabled: boolean;
}>();
defineEmits<{ toggle: [] }>();
const { i18n } = useRecipeScreenUi();
</script>

<template>
  <BrewOperationRow
    :label="accessibleLabel ?? label"
    :pressed="pressed"
    :pending="pending"
    :disabled="disabled"
    :status="i18n.t('ui.states.loading')"
    @toggle="$emit('toggle')"
  >
    <slot name="timed">
      <ha-icon :icon="icon" aria-hidden="true" />
      {{ label }}
      <small v-if="detail">{{ detail }}</small>
    </slot>
  </BrewOperationRow>
</template>

<style scoped>
small {
  display: block;
}
</style>
