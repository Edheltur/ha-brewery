<script setup lang="ts">
import { computed, useTemplateRef } from "vue";
import ExpandableSection from "../../shared/components/expandable-section.vue";
import ContextMessage from "../../shared/components/context-message.vue";
import catalog from "../../../custom_components/brewery/data/water_profiles.json";
import tolerances from "../../../custom_components/brewery/domain/calculations/water_tolerances.json";
import type { Commands } from "../../websocket/models.jsonschema";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { ions, ionScales } from "./water-ions";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { recognizeProfile, targetsMgL, type Targets } from "./water-profile-selection";
import WaterSaltTable from "./water-salt-table.vue";

type Preview = Commands["brewery/batches/preview_draft_water_plan"]["result"];
type Plan = NonNullable<Commands["brewery/batches/get"]["result"]["batch"]["water_plan"]>;

const props = defineProps<{
  preview?: Preview;
  livePreview?: boolean;
  animatePreview?: boolean;
  plan?: Plan;
  targets?: Targets;
  vesselLabels?: Record<"mash" | "sparge", string>;
  volumes?: Partial<Record<"mash" | "sparge", string | undefined>>;
}>();
const previewSection = useTemplateRef<InstanceType<typeof ExpandableSection>>("previewSection");
const { formatting, i18n } = useRecipeScreenUi();
const concentrationHeader = computed(
  () =>
    `${i18n.value.t("ui.planning.actual_concentration")} · ${i18n.value.t("water.fields.concentration_unit")}`,
);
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
const referenceProfiles = catalog.profiles.map(({ ions }) => ({ values: targetsMgL(ions) }));
const individualTargets = computed(() => {
  const targets = props.targets;
  return targets && (props.vesselLabels || !recognizeProfile(targets, referenceProfiles))
    ? targets
    : undefined;
});
const profiles = computed(() => {
  const format = createQuantityFormatter(
    i18n.value,
    formatting.value.language,
    formatting.value.numberFormat,
  );
  return vessels
    .map((vessel) => {
      const concentrations: Partial<Record<(typeof ions)[number], number>> | undefined =
        props.preview
          ? props.preview[vessel]?.concentrations_mg_l
          : props.plan?.calculated_profiles_mg_l?.[vessel];
      return {
        vessel,
        available: concentrations !== undefined,
        outsideTolerance: ions.filter((ion) => {
          const actual = concentrations?.[ion];
          const target = individualTargets.value?.[ion];
          return (
            actual !== undefined &&
            target !== undefined &&
            Math.abs(actual - target) > tolerances[ion]
          );
        }),
        values: ions.map((ion) => {
          const value = concentrations?.[ion];
          return value === undefined ? undefined : format.waterPlanIon(value, "concentration");
        }),
      };
    })
    .filter((profile) => !props.vesselLabels || profile.available);
});
const shared = computed(() => {
  const [mash, sparge] = profiles.value;
  return (
    mash?.available &&
    sparge?.available &&
    mash.values.every((value, i) => value === sparge.values[i])
  );
});
</script>

<template>
  <template v-if="preview || !livePreview">
    <ContextMessage
      v-for="profile in profiles.filter(({ outsideTolerance }) => outsideTolerance.length)"
      :key="profile.vessel"
      class="water-warning"
      severity="warning"
    >
      {{ vesselLabels?.[profile.vessel] ?? i18n.t(`water.vessels.${profile.vessel}.title`) }} ·
      {{ i18n.t("water.messages.unreachable") }} ·
      {{ profile.outsideTolerance.map((ion) => ionScales[ion].symbol).join(", ") }}
    </ContextMessage>
  </template>
  <ExpandableSection
    v-if="livePreview"
    ref="previewSection"
    :open="Boolean(preview)"
    :animate="Boolean(animatePreview)"
  >
    <WaterSaltTable :doses="doses" :volumes="volumes" :vessel-labels="vesselLabels" />
  </ExpandableSection>
  <WaterSaltTable
    v-else-if="preview"
    :doses="doses"
    :volumes="volumes"
    :vessel-labels="vesselLabels"
  />
  <ha-expansion-panel
    v-if="preview || !livePreview"
    :header="preview ? concentrationHeader : i18n.t('ui.planning.water_details')"
    @expanded-will-change="previewSection?.finish()"
  >
    <WaterSaltTable
      v-if="!preview"
      :doses="doses"
      :volumes="volumes"
      :vessel-labels="vesselLabels"
    />
    <h4 v-if="!preview">{{ concentrationHeader }}</h4>
    <section v-for="profile in shared ? profiles.slice(0, 1) : profiles" :key="profile.vessel">
      <h5>
        {{
          shared
            ? i18n.t("ui.planning.both_vessels")
            : (vesselLabels?.[profile.vessel] ?? i18n.t(`water.vessels.${profile.vessel}.title`))
        }}
      </h5>
      <dl v-if="profile.available" class="ions">
        <template v-for="(ion, i) in ions" :key="ion">
          <div v-if="ion !== 'potassium' || profile.values[i] !== undefined">
            <dt :aria-label="i18n.translateDynamic(`water.ions.${ion}.title`) ?? ion">
              {{ ionScales[ion].symbol }}
            </dt>
            <dd>{{ profile.values[i] ?? "—" }}</dd>
          </div>
        </template>
      </dl>
      <p v-else>{{ i18n.t("ui.planning.concentrations_unavailable") }}</p>
    </section>
  </ha-expansion-panel>
</template>

<style scoped>
ha-expansion-panel {
  margin-block: var(--ha-space-3, 12px);
}
h4,
h5,
dl,
p {
  margin-block: var(--ha-space-2, 8px);
}
.ions {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 3.75em), 1fr));
  gap: var(--ha-space-1, 4px);
  text-align: center;
}
dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
</style>
