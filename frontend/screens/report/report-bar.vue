<script setup lang="ts">
defineProps<{
  segments: { value: number; color?: string }[];
  maximum: number;
  marker?: number;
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
        background: segment.color,
      }"
    />
    <span
      v-if="marker !== undefined"
      class="marker"
      :style="{ insetInlineStart: `${(100 * marker) / maximum}%` }"
    />
  </div>
</template>
<style scoped>
.track {
  position: relative;
  display: flex;
  height: 0.45rem;
  margin-block: 0.3rem 0.55rem;
  background: var(--divider-color);
}
.fill {
  background: var(--primary-color);
}
.marker {
  position: absolute;
  height: 100%;
  border-inline-end: 2px solid var(--primary-text-color);
  margin-inline-start: -2px;
}
</style>
