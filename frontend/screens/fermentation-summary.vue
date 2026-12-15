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
function metric(value: number | null | undefined, unit: string, delta = false) {
  if (value == null) return "—";
  return `${new Intl.NumberFormat(formatting.value.language, {
    maximumFractionDigits: 2,
    signDisplay: delta ? "exceptZero" : "auto",
  }).format(value)} ${unit}`;
}
</script>

<template>
  <div class="fermentation-summary">
    <strong>
      <a
        v-if="anchor && admin && value.device"
        :href="`/config/devices/device/${encodeURIComponent(value.device)}`"
        >{{ label }}</a
      >
      <template v-else>{{ label }}</template>
    </strong>
    <div>
      {{ i18n.t(`brew.fermentation.${value.status}`) }}
      <template
        v-if="(value.status === 'active' || value.status === 'ended') && value.duration != null"
      >
        · {{ metric(value.duration / 86400, i18n.t("brew.fermentation.days") ?? "") }}
      </template>
    </div>
    <dl v-if="value.status === 'active' || value.status === 'ended'" class="fermentation-metrics">
      <div>
        <dt>ABV</dt>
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
          }}
        </dt>
        <dd>{{ metric(value.extract, "°P") }}</dd>
      </div>
      <div v-if="value.status === 'active'">
        <dt>{{ i18n.t("brew.fermentation.delta") }}</dt>
        <dd>{{ metric(value.delta, "°P", true) }}</dd>
      </div>
    </dl>
  </div>
</template>

<style scoped>
.fermentation-summary {
  overflow-wrap: anywhere;
}
dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.4em;
  margin: 0.3em 0;
}
dd {
  margin: 0;
}
</style>
