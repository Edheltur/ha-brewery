<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "../quantity-format";
import { ions, ionScales } from "../water-ions";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import type { Targets } from "./water-profile-selection";

defineProps<{ targets: Targets }>();
const { formatting, i18n } = useRecipeScreenUi();
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat),
);
</script>

<template>
  <ha-expansion-panel
    class="water-targets"
    :header="`${i18n.t('ui.planning.water_targets')} · ${i18n.t('water.fields.concentration_unit')}`"
  >
    <dl>
      <div v-for="ion in ions" :key="ion">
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
  </ha-expansion-panel>
</template>

<style scoped>
dl {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5em 1em;
}
dd {
  margin: 0;
}
</style>
