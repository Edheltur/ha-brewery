<script setup lang="ts">
import { computed } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { ions, ionScales } from "./water-ions";
import type { Targets } from "./water-profile-selection";

const props = defineProps<{ targets: Targets }>();
const { i18n, language, numberFormat } = useRecipeScreenUi();
const format = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);
function concentration(ion: (typeof ions)[number]) {
  const value = props.targets[ion];
  return value === undefined ? "—" : format.value.number(value, "mg/l", "source");
}
</script>
<template>
  <div class="ion-grid">
    <dl>
      <div
        v-for="ion in ions.filter((key) => key !== 'potassium' || targets.potassium !== undefined)"
        :key="ion"
      >
        <dt>{{ ionScales[ion].symbol }}</dt>
        <dd>{{ concentration(ion) }}</dd>
      </div>
    </dl>
  </div>
</template>
<style scoped>
.ion-grid {
  container-type: inline-size;
}
dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  text-align: center;
  margin: var(--ha-space-1, 4px) 0;
  row-gap: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
@container (min-width: 21em) {
  dl {
    grid-template-columns: repeat(6, minmax(0, 1fr));
  }
}
dt {
  color: var(--secondary-text-color);
}
dd {
  margin: 0;
}
</style>
