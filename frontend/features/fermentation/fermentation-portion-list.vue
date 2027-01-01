<script setup lang="ts">
import BreweryEmptyState from "../../shared/components/brewery-empty-state.vue";
import { computed, watch } from "vue";
import FermentationAction from "./fermentation-action.vue";
import { reconcileFermentationReturn } from "./fermentation-return";
import FermentationSummary from "./fermentation-summary.vue";
import {
  exactFermentation,
  hasFermentation,
  resolveFermentation,
  useFermentationLookup,
  type FermentationData,
} from "./fermentation-data";
import type { FermentationAnchor } from "./fermentation-portions";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";

const props = defineProps<{
  batchId: string;
  anchors: readonly FermentationAnchor[];
  lookupData?: FermentationData;
  report?: boolean;
  visible: boolean;
  stale?: boolean;
  onLinked?: (ids: readonly string[]) => void;
}>();
const { i18n, formatting, hass, admin, onlineContext, navigationIdentity, ownsNavigationIdentity } =
  useRecipeScreenUi();
watch(
  [
    () => props.visible,
    () => props.batchId,
    () => props.anchors,
    () => hass.value?.user?.id,
    onlineContext,
  ],
  ([visible, batch, anchors, actor, online]) => {
    if (visible && online && ownsNavigationIdentity()) {
      reconcileFermentationReturn(actor, batch, navigationIdentity, (id) =>
        anchors.some((anchor) => anchor.id === id && !hasFermentation(anchor)),
      );
    }
  },
  { immediate: true, flush: "pre" },
);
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
const { data: localData } = useFermentationLookup(
  () => (props.lookupData ? [] : props.anchors),
  false,
  () => props.visible,
);
const data = computed(() => props.lookupData ?? localData.value);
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
function label(link: FermentationAnchor, index: number) {
  const name = link.name ?? `${i18n.value.t("brew.journal.types.transfer.title")} ${index + 1}`;
  if (props.report) return name;
  const volume = quantity.value.quantity(
    link.type === "transfer" && link.volume ? link.volume.volume : link.measured_volume,
    "brewReport",
  );
  return volume ? `${name} · ${volume}` : name;
}
const temperatures = computed(() =>
  props.report
    ? new Map<string, string | undefined>()
    : new Map(
        props.anchors.map((link) => [
          link.id,
          quantity.value.quantity(temperature(link), "brewReport"),
        ]),
      ),
);
</script>

<template>
  <BreweryEmptyState
    v-if="!report && !anchors.length && !stale && onlineContext"
    icon="mdi:flask-empty-outline"
    :heading="i18n.t('brew.fermentation.empty')"
    :description="i18n.t('brew.fermentation.empty_description')"
  />
  <div v-for="(link, index) in anchors" :key="link.id" class="fermentation-row">
    <strong v-if="!hasFermentation(link)">{{ label(link, index) }}</strong>
    <FermentationAction
      :batch-id="batchId"
      :link="link"
      :data="data"
      :visible="visible"
      @linked="rememberLink(link.id)"
    >
      <template #linked>
        <FermentationSummary :link="link" :label="label(link, index)" :data="data" anchor />
      </template>
    </FermentationAction>
    <div v-if="temperatures.get(link.id)" class="portion-readings">
      {{ temperatures.get(link.id) }}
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
</style>
