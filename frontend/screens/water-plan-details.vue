<script setup lang="ts">
import { computed } from "vue";
import type { Commands } from "../websocket/models.jsonschema";
import { createQuantityFormatter } from "../quantity-format";
import { ions, ionScales } from "../water-ions";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import WaterSaltTable from "./water-salt-table.vue";

type Preview = Commands["brewery/batches/preview_draft_water_plan"]["result"];
type Plan = NonNullable<Commands["brewery/batches/get"]["result"]["batch"]["water_plan"]>;

const props = defineProps<{ preview?: Preview; plan?: Plan }>();
const { formatting, i18n } = useRecipeScreenUi();
const vessels = ["mash", "sparge"] as const;
const doses = computed(() =>
  vessels.flatMap((vessel) => {
    if (props.preview) {
      return Object.entries(props.preview[vessel]?.masses_g ?? {}).map(([salt, value]) => ({
        salt,
        vessel,
        mass: { value, unit: "g" as const },
      }));
    }
    return Object.entries(props.plan?.salt_additions ?? {}).flatMap(([salt, amounts]) => {
      const mass = amounts[vessel];
      return mass ? [{ salt, vessel, mass }] : [];
    });
  }),
);
const profiles = computed(() => {
  const format = createQuantityFormatter(
    i18n.value,
    formatting.value.language,
    formatting.value.numberFormat,
  );
  return vessels.map((vessel) => {
    const concentrations: Partial<Record<(typeof ions)[number], number>> | undefined = props.preview
      ? props.preview[vessel]?.concentrations_mg_l
      : props.plan?.calculated_profiles_mg_l?.[vessel];
    return {
      vessel,
      available: concentrations !== undefined,
      values: ions.map((ion) => {
        const value = concentrations?.[ion];
        return value === undefined ? undefined : format.waterPlanIon(value, "concentration");
      }),
    };
  });
});
const shared = computed(() => {
  const [mash, sparge] = profiles.value;
  return (
    mash.available &&
    sparge.available &&
    mash.values.every((value, i) => value === sparge.values[i])
  );
});
</script>

<template>
  <details :open="preview ? true : undefined">
    <summary>{{ i18n.t("ui.planning.water_details") }}</summary>
    <WaterSaltTable :doses="doses" />
    <h4>
      {{ i18n.t("ui.planning.actual_concentration") }},
      <span class="unit">{{ i18n.t("water.fields.concentration_unit") }}</span>
    </h4>
    <section v-for="profile in shared ? profiles.slice(0, 1) : profiles" :key="profile.vessel">
      <h5>
        {{
          shared
            ? i18n.t("ui.planning.both_vessels")
            : i18n.t(`water.vessels.${profile.vessel}.title`)
        }}
      </h5>
      <dl v-if="profile.available" class="ions">
        <div v-for="(ion, i) in ions" :key="ion">
          <dt :aria-label="i18n.translateDynamic(`water.ions.${ion}.title`) ?? ion">
            {{ ionScales[ion].symbol }}
          </dt>
          <dd>{{ profile.values[i] ?? "—" }}</dd>
        </div>
      </dl>
      <p v-else>{{ i18n.t("ui.planning.concentrations_unavailable") }}</p>
    </section>
  </details>
</template>

<style scoped>
details {
  margin-block: 12px;
}
h4,
h5,
dl,
p {
  margin-block: 0.5em;
}
.unit {
  white-space: nowrap;
}
.ions {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 3.75em), 1fr));
  gap: 0.25em;
  text-align: center;
}
dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
</style>
