<script setup lang="ts">
import { computed } from "vue";
import { fermentationStatus, type FermentationData, type TransferLink } from "./fermentation-data";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{
  link: TransferLink;
  data: FermentationData;
  label: string;
  anchor?: boolean;
}>();
const { i18n, admin, formatting } = useRecipeScreenUi();
const value = computed(() => fermentationStatus(props.data, props.link, Date.now() / 1000));
function metric(value: number | null | undefined, delta = false) {
  if (value == null) return "—";
  return `${new Intl.NumberFormat(formatting.value.language, {
    maximumFractionDigits: 2,
    signDisplay: delta ? "exceptZero" : "auto",
  }).format(value)}`;
}
</script>

<template>
  <div class="fermentation-summary">
    <div class="fermentation-heading">
      <strong>
        <a
          v-if="anchor && admin && value.device"
          :href="`/config/devices/device/${encodeURIComponent(value.device)}`"
          >{{ label }}</a
        >
        <template v-else>{{ label }}</template>
      </strong>
      <div>
        <span class="fermentation-status">{{ i18n.t(`brew.fermentation.${value.status}`) }}</span>
        <template
          v-if="(value.status === 'active' || value.status === 'ended') && value.duration != null"
        >
          · {{ metric(value.duration / 86400) }} {{ i18n.t("brew.fermentation.days") }}
        </template>
      </div>
    </div>
    <dl v-if="value.status === 'active' || value.status === 'ended'" class="fermentation-metrics">
      <div>
        <dt>ABV, %</dt>
        <dd>{{ metric(value.abv) }}</dd>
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
        <dd>{{ metric(value.extract) }}</dd>
      </div>
      <div v-if="value.status === 'active'">
        <dt>{{ i18n.t("brew.fermentation.delta") }}, °P</dt>
        <dd>{{ metric(value.delta, true) }}</dd>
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
  gap: 0.3em 0.6em;
}
.fermentation-heading strong {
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
  gap: 0.4em;
  margin: 0.3em 0;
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
