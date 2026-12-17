<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "../quantity-format";
import { useRecipeScreenUi } from "./recipe-screen-ui";

type Quantity = Readonly<{ value: number; unit: string }>;
defineProps<{
  percentage?: Quantity;
  water?: Quantity;
  outdated?: boolean;
}>();
const { i18n, formatting } = useRecipeScreenUi();
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat),
);
</script>

<template>
  <div class="grain-conditioning">
    <div class="percentage">
      <slot>
        {{ i18n.t("batch.fields.grain_conditioning") }} ·
        {{ formatter.quantity(percentage, "source") }}
      </slot>
    </div>
    <dl v-if="water" :class="{ outdated }">
      <dt>{{ i18n.t("ui.planning.grain_add_water") }}</dt>
      <dd>{{ formatter.quantity(water, "source") }}</dd>
    </dl>
  </div>
</template>

<style scoped>
.grain-conditioning {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375em 0.75em;
  overflow-wrap: anywhere;
}
.percentage {
  flex: 1 1 10em;
  min-inline-size: 0;
}
dl {
  margin: 0;
  min-inline-size: 0;
}
dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.outdated {
  color: var(--secondary-text-color);
}
</style>
