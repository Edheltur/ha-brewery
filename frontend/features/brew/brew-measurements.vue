<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import BrewMeasurementDetail from "./brew-measurement-detail.vue";
import { journalDisplay } from "./brew-display";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{ state: BrewState }>();
const { i18n, formatting } = useRecipeScreenUi();
const journal = computed(() => journalDisplay(i18n.value, formatting.value, props.state.time_zone));
const currentEntries = computed(
  () => props.state.journal.findLast(({ stage }) => stage === props.state.stage)?.entries ?? [],
);
const latestMeasurements = computed(() => {
  const references =
    props.state.stage === "pre_boil"
      ? (props.state.journal
          .findLast(({ stage }) => stage === "lautering")
          ?.entries.filter(
            ({ entry }) =>
              (entry.type === "sample" || entry.type === "measurement") &&
              "checkpoint" in entry &&
              entry.checkpoint === "start",
          ) ?? [])
      : [];
  const latest = new Map<string, (typeof currentEntries.value)[number]>();
  const candidates = [...references, ...currentEntries.value];
  for (const row of candidates) {
    if (row.entry.type === "sample") {
      const checkpoint = row.entry.checkpoint ?? "";
      if (
        (row.entry.hydrometer || row.entry.refractometer) &&
        (props.state.stage !== "boil" || checkpoint)
      )
        latest.set(`sample:density:${checkpoint}`, row);
      if (row.entry.ph) latest.set(`sample:ph:${checkpoint}`, row);
      continue;
    }
    if (row.entry.type !== "measurement") continue;
    if (
      props.state.stage === "cooling" &&
      (row.entry.metric === "volume" || row.entry.metric === "temperature")
    )
      continue;
    if (
      props.state.stage === "transfer" &&
      row.entry.metric === "volume" &&
      row.entry.checkpoint === "end"
    )
      continue;
    if (props.state.stage === "boil" && row.entry.metric === "volume" && !row.entry.checkpoint)
      continue;
    const key = `${row.entry.metric}:${"checkpoint" in row.entry ? (row.entry.checkpoint ?? "") : ""}`;
    latest.set(key, row);
  }
  const selected = new Set(latest.values());
  return candidates.filter((row) => selected.has(row));
});
</script>

<template>
  <ul v-if="latestMeasurements.length" class="measurements">
    <li v-for="row in latestMeasurements" :key="row.entry.id">
      <header>
        <strong>{{ journal.label(row) }}</strong>
        <time :datetime="row.entry.occurred_at">{{
          journal.eventTime(row.entry.occurred_at)
        }}</time>
      </header>
      <BrewMeasurementDetail :row="row" :display="journal" />
    </li>
  </ul>
</template>

<style scoped>
.measurements {
  display: grid;
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-1, 4px);
  padding: 0;
  list-style: none;
}
.measurements li {
  min-width: 0;
  padding-block: var(--ha-space-2, 8px);
  border-block-end: 1px solid var(--divider-color);
}
header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: var(--ha-space-1, 4px) var(--ha-space-3, 12px);
  overflow-wrap: anywhere;
}
time {
  color: var(--secondary-text-color);
  font-variant-numeric: tabular-nums;
}
</style>
