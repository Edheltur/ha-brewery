<script setup lang="ts">
import { computed } from "vue";
import type { JournalEntry, journalDisplay } from "./brew-display";

const props = defineProps<{ row: JournalEntry; display: ReturnType<typeof journalDisplay> }>();
const detail = computed(() => props.display.measurementDetail(props.row));
</script>

<template>
  <div class="measurement-detail">
    <div v-if="detail.plato || detail.ph || detail.amount" class="results">
      <span v-if="detail.plato" class="density">
        <strong>{{ detail.plato }}</strong>
        <span>{{ detail.sg }}</span>
      </span>
      <strong v-if="detail.ph">{{ detail.ph }}</strong>
      <strong v-if="detail.amount">{{ detail.amount }}</strong>
      <span v-if="detail.temperature">{{ detail.temperature }}</span>
    </div>
    <dl v-if="detail.readings.length" class="readings">
      <div v-for="reading in detail.readings" :key="reading.key">
        <dt>{{ reading.instrument ?? "—" }}</dt>
        <dd>
          <span>{{ reading.amount }}</span>
          <span v-if="reading.temperature">{{ reading.temperature }}</span>
        </dd>
      </div>
    </dl>
    <small v-for="(message, index) in detail.messages" :key="index">{{ message }}</small>
  </div>
</template>

<style scoped>
.measurement-detail {
  display: grid;
  gap: 4px;
  min-width: 0;
  font-variant-numeric: tabular-nums;
  container-type: inline-size;
}
.results,
.density {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
}
.results {
  column-gap: 16px;
}
.results strong {
  font-size: var(--ha-font-size-l, 1.125em);
}
.density > span {
  color: var(--secondary-text-color);
}
.readings {
  display: grid;
  row-gap: 4px;
  margin: 0;
}
@container (min-width: 34em) {
  .readings {
    grid-template-columns: fit-content(45%) minmax(0, 1fr);
    column-gap: 12px;
  }
  .readings > div {
    display: contents;
  }
}
.readings dd {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  column-gap: 8px;
}
.readings dd > span {
  white-space: nowrap;
}
dt,
small {
  overflow-wrap: anywhere;
}
</style>
