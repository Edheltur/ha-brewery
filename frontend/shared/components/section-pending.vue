<script setup lang="ts">
import { useDelayedPending } from "./use-delayed-pending";

const props = defineProps<{ quiet?: boolean }>();
const visible = useDelayedPending(() => !props.quiet);
</script>

<template>
  <div class="section-pending" aria-busy="true">
    <ha-spinner v-if="visible" aria-hidden="true" />
  </div>
</template>

<style scoped>
.section-pending {
  min-block-size: 24px;
}
ha-spinner {
  --ha-spinner-size: 24px;
  display: block;
}
</style>
