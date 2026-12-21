<script setup lang="ts">
defineProps<{
  segments: { value: number; color?: string }[];
  maximum: number;
}>();
</script>
<template>
  <div class="track" aria-hidden="true">
    <span
      v-for="(segment, index) in segments"
      :key="index"
      class="fill"
      :style="{
        width: maximum > 0 ? `${(100 * segment.value) / maximum}%` : '0%',

        /* ha-lint-disable-next-line ha-colors -- Bar segments follow the plotted quantities. */
        background: segment.color,
      }"
    />
  </div>
</template>
<style scoped>
.track {
  position: relative;
  display: flex;
  height: 0.45rem;
  margin-block: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
  background: var(--divider-color);
}
.fill {
  background: var(--primary-color);
}
</style>
