<script setup lang="ts">
import { computed, watch } from "vue";
import FermentationAction from "./fermentation-action.vue";
import FermentationSummary from "./fermentation-summary.vue";
import {
  exactFermentation,
  hasFermentation,
  resolveFermentation,
  useFermentationLookup,
} from "./fermentation-data";
import type { FermentationAnchor } from "./fermentation-portions";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";

const props = defineProps<{
  batchId: string;
  anchors: readonly FermentationAnchor[];
  report?: boolean;
  visible: boolean;
  onLinked?: (ids: readonly string[]) => void;
}>();
const { i18n, formatting, hass, admin, onlineContext } = useRecipeScreenUi();
const confirmed = new Set<string>();

function refreshConfirmedLinks() {
  if (!props.visible || !props.onLinked || !admin.value || !onlineContext.value) return;
  const ids = props.anchors
    .filter((link) => confirmed.has(link.id) && !hasFermentation(link))
    .map(({ id }) => id);
  confirmed.clear();
  if (ids.length) props.onLinked(ids);
}

function rememberLink(id: string) {
  confirmed.add(id);
  refreshConfirmedLinks();
}

watch([() => props.visible, () => props.onLinked, onlineContext], refreshConfirmedLinks, {
  flush: "post",
});
watch([() => props.batchId, () => hass.value?.user?.id, admin], () => confirmed.clear(), {
  flush: "sync",
});
const { data } = useFermentationLookup(
  () => props.anchors,
  false,
  () => props.visible,
);
const quantity = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat),
);
function temperature(link: FermentationAnchor) {
  if (!hasFermentation(link)) return;
  const batch = resolveFermentation(data.value, link);
  const role = exactFermentation(data.value.batches, batch?.id, "temperature");
  const reading = role && data.value.states?.[role.entity];
  const unit = reading?.attributes?.unit_of_measurement;
  const value = reading?.state.trim() ? Number(reading.state) : NaN;
  if (!Number.isFinite(value) || (unit !== "°C" && unit !== "°F")) return;
  return { value, unit: unit === "°C" ? "C" : "F" };
}
const readings = computed(() =>
  props.report
    ? new Map<string, string[]>()
    : new Map(
        props.anchors.map((link) => [
          link.id,
          [
            quantity.value.quantity(
              link.type === "transfer" && link.volume ? link.volume.volume : link.measured_volume,
              "brewReport",
            ),
            quantity.value.quantity(temperature(link), "brewReport"),
          ].filter((value): value is string => value !== undefined),
        ]),
      ),
);
</script>

<template>
  <p v-if="!report && !anchors.length">{{ i18n.t("brew.fermentation.empty") }}</p>
  <div v-for="(link, index) in anchors" :key="link.id" class="fermentation-row">
    <FermentationSummary
      v-if="!report && !hasFermentation(link)"
      :link="link"
      :label="link.name ?? `${i18n.t('brew.journal.types.transfer.title')} ${index + 1}`"
      :data="data"
    />
    <strong v-else-if="!hasFermentation(link)">{{
      link.name ?? `${i18n.t("brew.journal.types.transfer.title")} ${index + 1}`
    }}</strong>
    <FermentationAction
      :batch-id="batchId"
      :link="link"
      :data="data"
      :visible="visible"
      @linked="rememberLink(link.id)"
    >
      <template #linked>
        <FermentationSummary
          :link="link"
          :label="link.name ?? `${i18n.t('brew.journal.types.transfer.title')} ${index + 1}`"
          :data="data"
          anchor
        />
      </template>
    </FermentationAction>
    <div v-if="readings.get(link.id)?.length" class="portion-readings">
      <span v-for="reading in readings.get(link.id)" :key="reading">{{ reading }}</span>
    </div>
  </div>
</template>

<style scoped>
.fermentation-row {
  overflow-wrap: anywhere;
}
.fermentation-row + .fermentation-row {
  border-block-start: 1px solid var(--divider-color);
  margin-block-start: var(--ha-space-2, 8px);
  padding-block-start: var(--ha-space-2, 8px);
}
.portion-readings {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px);
}
</style>
