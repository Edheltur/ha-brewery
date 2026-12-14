<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../websocket/models.jsonschema";
import { journalDisplay } from "./brew-display";
import { useRecipeScreenUi } from "./recipe-screen-ui";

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
  for (const row of [...references, ...currentEntries.value]) {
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
  return [...new Set(latest.values())].flatMap((row) => {
    const { entry, density } = row;
    if (entry.type === "sample") {
      return [
        {
          key: entry.id,
          label: journal.value.label(row),
          amount: journal.value
            .facts(row, {
              includeDensity: latest.get(`sample:density:${entry.checkpoint ?? ""}`) === row,
              includePh: latest.get(`sample:ph:${entry.checkpoint ?? ""}`) === row,
            })
            .filter(Boolean)
            .join(" · "),
          temperature: undefined,
          density: undefined,
          reason: undefined,
        },
      ];
    }
    if (entry.type !== "measurement") return [];
    const amount =
      "volume" in entry.value
        ? journal.value.measurement(entry.value.volume)
        : entry.metric === "density" && entry.value.unit === "brix"
          ? journal.value.sourceReading(row, entry.value)
          : journal.value.measurement(entry.value);
    return [
      {
        key: entry.id,
        label: journal.value.label(row),
        amount,
        temperature:
          "volume" in entry.value ? journal.value.measurement(entry.value.temperature) : undefined,
        density:
          density && "sg" in density
            ? journal.value.measurement({ value: density.sg, unit: "sg" })
            : undefined,
        reason:
          density && "reason_key" in density && density.reason_key
            ? i18n.value.translateDynamic(density.reason_key)
            : undefined,
      },
    ];
  });
});
</script>

<template>
  <dl v-if="latestMeasurements.length" class="measurements">
    <div v-for="row in latestMeasurements" :key="row.key">
      <dt>{{ row.label }}</dt>
      <dd>
        <span>{{ row.amount }}</span>
        <span v-if="row.temperature">{{ row.temperature }}</span>
        <span v-if="row.density">{{ row.density }}</span>
        <small v-if="row.reason">{{ row.reason }}</small>
      </dd>
    </div>
  </dl>
</template>

<style scoped>
.measurements {
  display: grid;
  gap: 8px;
  margin-block: 4px;
}
.measurements > div {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  column-gap: 12px;
}
.measurements dd {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.measurements dd span {
  white-space: nowrap;
}
</style>
