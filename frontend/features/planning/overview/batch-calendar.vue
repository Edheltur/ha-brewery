<script setup lang="ts">
import { computed } from "vue";
import { formatDateTime } from "../../../shared/formatting/date-time-format";
import type { HomeAssistant } from "../../../websocket/home-assistant";

const props = defineProps<{
  date?: string | undefined;
  status: string | undefined;
  unavailable: string | undefined;
  hass?: HomeAssistant;
  timeZone?: string | undefined;
  name?: string;
}>();

const formatted = computed(() => {
  const { date, hass, timeZone } = props;
  if (!hass || !date || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(date)) return undefined;
  return formatDateTime(date, hass, undefined, timeZone);
});
</script>

<template>
  <div class="batch-calendar" :class="{ compact: name !== undefined }">
    <ha-icon icon="mdi:calendar-clock" aria-hidden="true" />
    <div class="calendar-text">
      <div v-if="name !== undefined" class="calendar-name">{{ name }}</div>
      <time v-if="formatted" :datetime="date">{{ formatted }}</time>
      <div v-else>{{ unavailable }}</div>
      <div class="calendar-status">{{ status }}</div>
      <slot />
    </div>
  </div>
</template>

<style scoped>
.batch-calendar {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: var(--ha-space-2, 8px);
  white-space: normal;
  overflow-wrap: anywhere;
}
.batch-calendar ha-icon {
  color: var(--secondary-text-color);
  --mdc-icon-size: 1.25em;
}
.calendar-status,
.compact time {
  color: var(--secondary-text-color);
}
.compact .calendar-status,
.compact time {
  font-size: var(--ha-font-size-s, 12px);
}
</style>
