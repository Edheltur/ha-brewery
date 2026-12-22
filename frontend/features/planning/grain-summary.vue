<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter, grainAmount } from "../../shared/formatting/quantity-format";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

type Quantity = Readonly<{ value: number; unit: string }>;
const props = defineProps<{
  total?: Quantity;
  milling?: Quantity;
  reserveStatus?: boolean;
  outdated?: boolean;
  pending?: boolean;
}>();
const { i18n, formatting } = useRecipeScreenUi();
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat),
);
const mass = computed(() => {
  const total = formatter.value.quantity(props.total, "fermentable") ?? "—";
  if (!props.milling) return total;
  const selected = grainAmount(props.milling);
  const milling =
    props.total && selected.unit === grainAmount(props.total).unit
      ? formatter.value.number(selected.value, selected.unit, "fermentable")
      : (formatter.value.quantity(props.milling, "fermentable") ?? "—");
  return i18n.value.t("ui.planning.grain_mass_fraction", { milling, total });
});
</script>

<template>
  <dl class="grain-summary">
    <dt>
      {{
        i18n.t(
          milling || reserveStatus
            ? "brew.preparation.milling_mass"
            : "ui.planning.grain_total_mass",
        )
      }}
    </dt>
    <dd :class="{ outdated }">{{ mass }}</dd>
  </dl>
  <div
    v-if="reserveStatus"
    class="status"
    :class="{ quiet: !outdated && !pending }"
    :aria-hidden="(!outdated && !pending) || undefined"
    role="status"
  >
    <span class="indicator" aria-hidden="true"><ha-spinner v-if="pending" /></span>
    {{
      i18n.t(
        pending && !outdated
          ? "ui.planning.grain_preview_pending"
          : "ui.planning.grain_preview_outdated",
      )
    }}
  </div>
</template>

<style scoped>
.grain-summary {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: calc(var(--ha-space-1, 4px) / 2) var(--ha-space-2, 8px);
  margin: 0;
  font-weight: 600;
  overflow-wrap: anywhere;
}
dd {
  min-inline-size: 0;
  margin: 0 0 0 auto;
  text-align: end;
  font-variant-numeric: tabular-nums;
}
.status {
  display: flex;
  align-items: center;
  gap: calc(var(--ha-space-3, 12px) / 2);
  overflow-wrap: anywhere;
}
.status,
.outdated {
  color: var(--secondary-text-color);
}
dd.outdated {
  text-decoration: line-through;
}
.quiet {
  visibility: hidden;
}
.indicator {
  flex: 0 0 0.875em;
  block-size: 0.875em;
}
ha-spinner {
  display: block;
  --ha-spinner-size: 0.875em;
}
</style>
