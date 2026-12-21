<script setup lang="ts">
import { computed } from "vue";
import type { JournalEntry, journalDisplay } from "./brew-display";

const props = defineProps<{ row: JournalEntry; display: ReturnType<typeof journalDisplay> }>();
const facts = computed(() => props.display.facts(props.row).filter(Boolean).join(" · "));
</script>

<template>
  <time :datetime="row.entry.occurred_at">{{ display.eventTime(row.entry.occurred_at) }}</time>
  <strong>{{ display.label(row) }}</strong>
  <span v-if="facts">{{ facts }}</span>
  <span v-if="row.volume_at_20_c_l !== undefined">{{
    display.volumeAtReference(row.volume_at_20_c_l)
  }}</span>
  <span v-if="row.entry.text" class="note">{{ row.entry.text }}</span>
</template>

<style scoped>
time {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
  display: block;
}
.note {
  white-space: pre-wrap;
}
</style>
