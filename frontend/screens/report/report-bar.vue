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
  margin-block: 0.3rem 0.55rem;
  background: var(--divider-color);
}
.fill {
  background: var(--primary-color);
}
</style>
