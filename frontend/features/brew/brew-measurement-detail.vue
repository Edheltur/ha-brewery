<script setup lang="ts">
import MetricCard from "../../shared/components/metric-card.vue";
import MetricGrid from "../../shared/components/metric-grid.vue";
import ContextMessage from "../../shared/components/context-message.vue";
import { computed } from "vue";
import type { JournalEntry, journalDisplay } from "./brew-display";

const props = defineProps<{
  row: JournalEntry;
  display: ReturnType<typeof journalDisplay>;
  cards?: boolean;
}>();
const isSample = computed(() => props.row.entry.type === "sample");
const detail = computed(() => props.display.measurementDetail(props.row));

// On narrow layouts a long decimal can wrap, with the last digit and unit kept together.
function readingParts(amount: string | undefined) {
  return amount?.split(/(\p{Nd}\s+\S+)$/u).filter(Boolean) ?? [];
}
</script>

<template>
  <div class="measurement-detail" :class="{ sample: isSample }">
    <MetricGrid v-if="cards && isSample && (detail.plato || detail.ph)" class="sample-cards">
      <MetricCard
        v-if="detail.plato"
        class="density"
        :label="display.sampleLabels.density"
        :value="detail.plato"
      >
        <template v-if="detail.sg" #hint>{{ detail.sg }}</template>
      </MetricCard>
      <MetricCard v-if="detail.ph" :label="display.sampleLabels.acidity" :value="detail.ph" />
    </MetricGrid>
    <dl v-else-if="isSample && (detail.plato || detail.ph)" class="results sample-results">
      <div v-if="detail.plato" class="density">
        <dt>{{ display.sampleLabels.density }}</dt>
        <dd>
          <strong>{{ detail.plato }}</strong>
          <span>{{ detail.sg }}</span>
        </dd>
      </div>
      <div v-if="detail.ph">
        <dt>{{ display.sampleLabels.acidity }}</dt>
        <dd><strong>{{ detail.ph }}</strong></dd>
      </div>
    </dl>
    <div v-else-if="!isSample && (detail.plato || detail.ph || detail.amount)" class="results">
      <span v-if="detail.plato" class="density">
        <strong>{{ detail.plato }}</strong>
        <span>{{ detail.sg }}</span>
      </span>
      <strong v-if="detail.ph">{{ detail.ph }}</strong>
      <strong v-if="detail.amount">{{ detail.amount }}</strong>
      <span v-if="detail.temperature">{{ detail.temperature }}</span>
    </div>
    <div v-if="isSample && detail.readings.length" class="readings-heading">
      {{ display.sampleLabels.readings }}
    </div>
    <dl v-if="detail.readings.length" class="readings">
      <div v-for="reading in detail.readings" :key="reading.key">
        <dt>{{ reading.instrument ?? "—" }}</dt>
        <dd>
          <span class="reading-amount"
            ><span v-for="(part, index) in readingParts(reading.amount)" :key="index">{{
              part
            }}</span></span
          >
          <span v-if="reading.temperature">
            {{ isSample ? " · " + reading.temperature : reading.temperature }}
          </span>
        </dd>
      </div>
    </dl>
    <ContextMessage
      v-for="message in detail.messages"
      :key="message.code"
      :code="message.code"
      severity="warning"
      inline
      quiet
      :description="display.warningDescription(message.description)"
      >{{ message.text }}</ContextMessage
    >
    <ContextMessage
      v-if="detail.messages.length && !detail.sg && row.density && 'reason_key' in row.density"
      severity="warning"
      inline
      quiet
      :description="display.warningDescription(display.normalizedUnavailable)"
      >{{ display.normalizedUnavailable }}</ContextMessage
    >
  </div>
</template>

<style scoped>
.measurement-detail {
  display: grid;
  gap: var(--ha-space-1, 4px);
  min-width: 0;
  font-variant-numeric: tabular-nums;
  container-type: inline-size;
}
.results:not(.sample-results),
.results > span.density {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
.results:not(.sample-results) {
  column-gap: var(--ha-space-4, 16px);
}
.results:not(.sample-results) strong {
  font-size: max(var(--ha-font-size-l, 16px), var(--ha-font-size-m, 14px));
}
.results > span.density > span {
  color: var(--secondary-text-color);
}
.readings {
  display: grid;
  row-gap: var(--ha-space-1, 4px);
  margin: 0;
}
@container (min-width: 34em) {
  .measurement-detail:not(.sample) .readings {
    grid-template-columns: fit-content(45%) minmax(0, 1fr);
    column-gap: var(--ha-space-3, 12px);
  }
  .measurement-detail:not(.sample) .readings > div {
    display: contents;
  }
}
.readings dd {
  min-width: 0;
  max-width: 100%;
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  column-gap: var(--ha-space-2, 8px);
}
.readings dd > span {
  white-space: nowrap;
}
.sample-cards {
  margin: 0;
}
.sample {
  gap: calc(var(--ha-space-1, 4px) * 0.75);
  line-height: 1.25;
}
.sample .readings {
  row-gap: calc(var(--ha-space-1, 4px) / 2);
  font-size: var(--ha-font-size-s, 12px);
}
.sample-results,
.sample .readings > div {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
}
.sample-results {
  gap: var(--ha-space-1, 4px) var(--ha-space-4, 16px);
  margin: 0;
}
.sample-results > div {
  flex: 1 1 auto;
  min-width: 0;
}
.sample-results dd {
  display: grid;
  justify-items: start;
  margin: 0;
}
.sample-results strong {
  font-size: max(var(--ha-font-size-l, 16px), var(--ha-font-size-m, 14px));
}
.sample-results dd > * {
  white-space: nowrap;
}
.sample-results dt,
.sample-results dd > span,
.readings-heading {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
.readings-heading {
  margin-block-start: calc(var(--ha-space-1, 4px) / 2);
  padding-block-start: calc(var(--ha-space-1, 4px) / 2);
  border-block-start: 1px solid var(--divider-color);
}
.sample .readings > div {
  gap: 0 var(--ha-space-2, 8px);
}
.sample .readings dd {
  justify-content: flex-end;
  margin-inline-start: auto;
  column-gap: var(--ha-space-1, 4px);
}
.readings .reading-amount {
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}
.sample .reading-amount {
  text-align: end;
}
.reading-amount > :last-child {
  white-space: nowrap;
}
dt {
  overflow-wrap: anywhere;
}
</style>
