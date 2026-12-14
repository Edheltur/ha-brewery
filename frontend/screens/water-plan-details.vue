<script setup lang="ts">
import { computed } from "vue";
import type { Commands } from "../websocket/models.jsonschema";
import { createQuantityFormatter } from "../quantity-format";
import { ionScales } from "../water-ions";
import { useRecipeScreenUi } from "./recipe-screen-ui";

type Preview = Commands["brewery/batches/preview_draft_water_plan"]["result"];
type Plan = NonNullable<Commands["brewery/batches/get"]["result"]["batch"]["water_plan"]>;

const props = defineProps<{
  preview?: Preview;
  plan?: Plan;
  targets?: Partial<Record<string, number>>;
}>();
const { hass, i18n } = useRecipeScreenUi();
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, hass.value!.language, hass.value?.locale?.number_format),
);

const vessels = computed(() =>
  (["mash", "sparge"] as const).flatMap((name) => {
    const preview = props.preview?.[name];
    const concentrations =
      preview?.concentrations_mg_l ?? props.plan?.calculated_profiles_mg_l?.[name];
    const masses = preview
      ? Object.entries(preview.masses_g).map(([salt, value]) => ({
          salt,
          value,
          unit: "g" as const,
        }))
      : Object.entries(props.plan?.salt_additions ?? {}).flatMap(([salt, amounts]) => {
          const mass = amounts[name];
          return mass ? [{ salt, ...mass }] : [];
        });
    if (!concentrations && !masses.length) return [];
    const rows = Object.entries(concentrations ?? {}).map(([key, value]) => {
      const ion = key as keyof typeof ionScales;
      const concentration = value as number;
      const target = props.targets?.[ion];
      return {
        ion,
        concentration,
        deviation: preview
          ? preview.deviations_mg_l[ion]
          : target === undefined
            ? undefined
            : concentration - target,
      };
    });
    return [
      {
        name,
        rows,
        masses,
      },
    ];
  }),
);
const gramsPerUnit = { mg: 0.001, g: 1, kg: 1000, lb: 453.59237, oz: 28.349523125 };
const totals = computed(() => {
  const sums = new Map<string, number>();
  for (const { masses } of vessels.value) {
    for (const { salt, value, unit } of masses) {
      sums.set(salt, (sums.get(salt) ?? 0) + value * gramsPerUnit[unit]);
    }
  }
  return [...sums].map(([salt, value]) => ({ salt, value, unit: "g" as const }));
});
</script>

<template>
  <details :open="preview ? true : undefined">
    <summary>{{ i18n.t("ui.planning.water_details") }}</summary>
    <p v-if="!vessels.length">{{ i18n.t("ui.planning.no_salts") }}</p>
    <section v-for="vessel in vessels" :key="vessel.name">
      <h4>{{ i18n.t(`water.vessels.${vessel.name}.title`) }}</h4>
      <ul v-if="vessel.masses.length">
        <li v-for="mass in vessel.masses" :key="mass.salt">
          {{ i18n.translateDynamic(`salts.${mass.salt}.title`) ?? mass.salt }} ·
          {{ formatter.quantity(mass, "saltDose") }}
        </li>
      </ul>
      <p v-else>{{ i18n.t("ui.planning.no_salts") }}</p>
      <table v-if="vessel.rows.length">
        <thead>
          <tr>
            <th scope="col">{{ i18n.t("ui.planning.ion") }}</th>
            <th scope="col">
              {{ i18n.t("ui.planning.actual_concentration") }}
            </th>
            <th scope="col" :aria-label="i18n.t('ui.planning.concentration_deviation_label')">
              {{ i18n.t("ui.planning.concentration_deviation") }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="{ ion, concentration, deviation } in vessel.rows" :key="ion">
            <th scope="row" :aria-label="i18n.translateDynamic(`water.ions.${ion}.title`) ?? ion">
              {{ ionScales[ion]?.symbol ?? ion }}
            </th>
            <td>{{ formatter.waterPlanIon(concentration, "concentration") }}</td>
            <td>
              <span
                v-if="deviation === undefined"
                role="img"
                :aria-label="i18n.t('ui.planning.no_ion_target')"
                >—</span
              >
              <template v-else>{{ formatter.waterPlanIon(deviation, "deviation") }}</template>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
    <section v-if="totals.length">
      <h4>{{ i18n.t("ui.planning.total_salt_doses") }}</h4>
      <ul>
        <li v-for="mass in totals" :key="mass.salt">
          {{ i18n.translateDynamic(`salts.${mass.salt}.title`) ?? mass.salt }} ·
          {{ formatter.quantity(mass, "saltDose") }}
        </li>
      </ul>
    </section>
  </details>
</template>

<style scoped>
details {
  margin-block: 12px;
}
table {
  border-collapse: collapse;
  width: 100%;
}
th,
td {
  padding: 4px;
  text-align: end;
}
th:first-child {
  text-align: start;
}
tbody th,
td {
  white-space: nowrap;
}
td {
  font-variant-numeric: tabular-nums;
}
</style>
