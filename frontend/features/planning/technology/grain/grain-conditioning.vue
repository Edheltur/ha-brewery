<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "../../../../shared/formatting/quantity-format";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";

type Quantity = Readonly<{ value: number; unit: string }>;
const props = defineProps<{
  percentage?: Quantity;
  water?: Quantity;
  outdated?: boolean;
  compact?: boolean;
}>();
const { i18n, formatting } = useRecipeScreenUi();
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat),
);
const waterVolume = computed(() =>
  props.water && props.water.value > 0
    ? formatter.value.quantity({ value: props.water.value, unit: "ml" }, "conditioningWater")
    : undefined,
);
</script>

<template>
  <div class="grain-conditioning" :class="{ compact }">
    <div class="percentage">
      <slot>
        {{ i18n.t("batch.fields.grain_conditioning") }} ·
        {{ formatter.quantity(percentage, "source")?.replace(/ (?!.* )/, "\u00a0") }}
      </slot>
    </div>
    <p v-if="waterVolume" :class="{ outdated }" class="water-instruction">
      {{ i18n.t("ui.planning.grain_add_water", { amount: waterVolume }) }}
    </p>
  </div>
</template>

<style scoped>
.grain-conditioning {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: calc(var(--ha-space-3, 12px) / 2) var(--ha-space-3, 12px);
  overflow-wrap: anywhere;
}
.percentage {
  flex: 1 1 10em;
  min-inline-size: 0;
}
.compact {
  margin-block-end: var(--ha-space-3, 12px);
}
.compact .percentage {
  flex: 0 1 11em;
  max-inline-size: 100%;
}
.water-instruction {
  margin: 0;
  min-inline-size: 0;
  font-variant-numeric: tabular-nums;
}
.outdated {
  color: var(--secondary-text-color);
  text-decoration: line-through;
}
</style>
