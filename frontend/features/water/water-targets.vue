<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { ions, ionScales } from "./water-ions";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { Targets } from "./water-profile-selection";

defineProps<{ targets: Targets; inline?: boolean }>();
const { formatting, i18n } = useRecipeScreenUi();
const title = computed(
  () =>
    `${i18n.value.t("ui.planning.water_targets")} · ${i18n.value.t("water.fields.concentration_unit")}`,
);
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat),
);
</script>

<template>
  <component
    :is="inline ? 'div' : 'ha-expansion-panel'"
    class="water-targets"
    :header="inline ? undefined : title"
  >
    <h5 v-if="inline">{{ title }}</h5>
    <dl>
      <div
        v-for="ion in ions.filter((key) => key !== 'potassium' || targets.potassium !== undefined)"
        :key="ion"
      >
        <dt :aria-label="i18n.translateDynamic(`water.ions.${ion}.title`) ?? ion">
          {{ ionScales[ion].symbol }}
        </dt>
        <dd :aria-label="targets[ion] === undefined ? i18n.t('ui.planning.unknown') : undefined">
          {{
            targets[ion] === undefined ? "—" : formatter.waterPlanIon(targets[ion], "concentration")
          }}
        </dd>
      </div>
    </dl>
  </component>
</template>

<style scoped>
dl {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px) var(--ha-space-4, 16px);
}
dd {
  margin: 0;
}
</style>
