<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { formatFermentationDuration } from "./fermentation-duration";
import { fermentationStatus, type FermentationData, type TransferLink } from "./fermentation-data";
import HaDestination from "../../shared/ha/ha-destination.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{
  link: TransferLink;
  data: FermentationData;
  label: string;
  anchor?: boolean;
}>();
const { i18n, admin, formatting } = useRecipeScreenUi();
const value = computed(() => fermentationStatus(props.data, props.link, Date.now() / 1000));
const duration = computed(() => formatFermentationDuration(value.value, i18n.value.t));
const quantity = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat),
);
function metric(value: number | null | undefined, unit: "%" | "plato", signed = false) {
  return value == null ? "—" : quantity.value.number(value, unit, "brewReport", signed);
}
</script>

<template>
  <div class="fermentation-summary">
    <div class="fermentation-heading" :class="{ anchored: anchor }">
      <div class="fermentation-label">
        <HaDestination
          v-if="anchor && admin && value.device"
          :path="`/config/devices/device/${encodeURIComponent(value.device)}`"
          icon="mdi:check"
          success
        >
          {{ label }}
        </HaDestination>
        <strong v-else>{{ label }}</strong>
      </div>
      <div>
        <span class="fermentation-status">{{ i18n.t(`brew.fermentation.${value.status}`) }}</span>
        <template v-if="duration !== undefined"> · {{ duration }}</template>
      </div>
    </div>
    <dl v-if="value.status === 'active' || value.status === 'ended'" class="fermentation-metrics">
      <div>
        <dt>ABV, %</dt>
        <dd>{{ metric(value.abv, "%") }}</dd>
      </div>
      <div>
        <dt>
          {{
            i18n.t(
              value.status === "ended"
                ? "brew.fermentation.final_extract"
                : "brew.fermentation.extract",
            )
          }}, °P
        </dt>
        <dd>{{ metric(value.extract, "plato") }}</dd>
      </div>
      <div v-if="value.status === 'active'">
        <dt>{{ i18n.t("brew.fermentation.delta") }}, °P</dt>
        <dd>{{ metric(value.delta, "plato", true) }}</dd>
      </div>
    </dl>
  </div>
</template>

<style scoped>
.fermentation-summary {
  overflow-wrap: anywhere;
  container-type: inline-size;
}
.fermentation-heading {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
.fermentation-heading.anchored {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.fermentation-label {
  min-width: 0;
  flex: 1 1 10ch;
}
.fermentation-status {
  color: var(--primary-color);
  font-weight: 600;
}
dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--ha-space-2, 8px);
  margin: var(--ha-space-1, 4px) 0;
}
dl > div {
  display: grid;
  grid-template-rows: subgrid;
  grid-row: span 2;
}
@container (max-width: 17em) {
  dl {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
dd {
  margin: 0;
}
</style>
