<script setup lang="ts">
import { computed } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{ retainOnDisconnect?: boolean }>();
const { hass } = useRecipeScreenUi();
const client = computed<typeof hass.value>(
  (previous) => hass.value ?? (props.retainOnDisconnect ? previous : undefined),
);
</script>

<template>
  <slot v-if="client" :hass="client" />
</template>
