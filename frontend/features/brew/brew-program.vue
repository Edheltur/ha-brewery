<script setup lang="ts">
import { additionAppearanceKind } from "../recipe/ingredient-appearance";
import IngredientIcon from "../recipe/ingredient-icon.vue";
import { instrumentType } from "../../shared/formatting/instrument-display";
import { computed, useId } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import BrewNoteBody from "./brew-note-body.vue";
import BrewNoteTrigger from "./brew-note-trigger.vue";
import { useBrewNoteReading } from "./brew-note-reading";
import { brewDisplay } from "./brew-display";
import GrainConditioning from "../planning/technology/grain/grain-conditioning.vue";
import GrainSummary from "../planning/technology/grain/grain-summary.vue";
import MetricCard from "../../shared/components/metric-card.vue";
import MetricGrid from "../../shared/components/metric-grid.vue";
import WaterSaltTable from "../water/water-salt-table.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{
  program: NonNullable<BrewState["stage_program"]>;
  mashNotes?: BrewState["recipe_notes"];
  section?: "grain" | "water" | "brewery" | "instruments" | "heating";
  timeZone: string;
}>();
const { i18n, formatting } = useRecipeScreenUi();
const id = useId();
const reading = useBrewNoteReading();
const stepNotes = computed(
  () =>
    new Map(
      props.mashNotes?.groups
        .find(({ key }) => key === "mash")
        ?.notes.filter(({ kind, sparge }) => kind === "step" && !sparge)
        .map((note) => [note.source_index, note]),
    ),
);
const rests = computed(() =>
  props.program.mash?.rests.map((rest) => ({
    ...rest,
    note: stepNotes.value.get(rest.source_index),
  })),
);
const display = computed(() => brewDisplay(i18n.value, formatting.value, props.timeZone));
</script>

<template>
  <template v-if="section === 'grain' && program.grain">
    <h4>
      {{
        i18n.t(
          program.grain.requires_milling
            ? "brew.preparation.weighing_milling"
            : "brew.preparation.weighing",
        )
      }}
    </h4>
    <GrainSummary
      :total="program.grain.total_mass"
      :milling="program.grain.requires_milling ? program.grain.milling_mass : undefined"
    />
    <table class="grain-table">
      <tbody>
        <tr v-for="(grain, index) in program.grain.items" :key="index">
          <td v-if="program.grain.requires_milling" class="milling">
            <ha-icon
              v-if="grain.mill"
              icon="mdi:cogs"
              :aria-label="i18n.t('brew.preparation.milling_selected')"
            />
          </td>
          <td>
            <span class="ingredient-name"
              ><IngredientIcon kind="malt" :color="grain.color" /><span>{{
                grain.name
              }}</span></span
            >
          </td>
          <td class="quantity">{{ display.quantity(grain.mass, "grain") }}</td>
        </tr>
      </tbody>
    </table>
    <GrainConditioning
      v-if="program.grain.conditioning"
      :percentage="program.grain.conditioning.percentage"
      :water="program.grain.conditioning.water_mass"
    />
  </template>

  <WaterSaltTable
    v-if="section === 'water' && program.salts?.length"
    :doses="program.salts"
    :volumes="{
      mash: display.quantity(program.mash_water, 'waterPlan'),
      sparge:
        program.sparge_with_reserve &&
        display.volumeAtReference(program.sparge_with_reserve.value, 'calculatedWater'),
    }"
  />

  <p v-if="section === 'brewery'" class="hint">{{ i18n.t("brew.preparation.brewery_hint") }}</p>
  <MetricGrid
    v-if="
      section === 'heating' &&
      (program.mash_water || program.initial_grain || program.heating_temperature)
    "
    class="heating-metrics"
    :class="{ 'heating-metrics-pair': program.mash_water && program.initial_grain }"
  >
    <MetricCard
      v-if="program.mash_water"
      :label="i18n.t('brew.preparation.mash_water')"
      :value="display.quantity(program.mash_water, 'waterPlan')"
    />
    <MetricCard
      v-if="program.initial_grain"
      :label="i18n.t('brew.preparation.grain_bill')"
      :value="display.quantity(program.initial_grain, 'grain')"
    />
    <MetricCard
      v-if="program.heating_temperature"
      class="heating-temperature"
      :label="i18n.t('brew.preparation.heating_temperature')"
      :value="display.quantity(program.heating_temperature, 'measurement')"
    />
  </MetricGrid>
  <dl
    v-if="
      section === 'brewery' || (section === 'heating' && program.initial_other_additions?.length)
    "
  >
    <template v-if="section === 'brewery' && program.mash_water">
      <dt>{{ i18n.t("brew.preparation.mash_water") }}</dt>
      <dd>{{ display.quantity(program.mash_water, "waterPlan") }}</dd>
    </template>
    <template v-if="section === 'brewery' && program.heating_temperature">
      <dt>{{ i18n.t("brew.preparation.heating_temperature") }}</dt>
      <dd>{{ display.quantity(program.heating_temperature, "measurement") }}</dd>
    </template>
    <template v-if="section === 'brewery' && program.initial_grain">
      <dt>{{ i18n.t("brew.preparation.initial_grain") }}</dt>
      <dd>{{ display.quantity(program.initial_grain, "grain") }}</dd>
    </template>
    <template
      v-for="addition in program.initial_other_additions"
      :key="`${addition.kind}:${addition.index}`"
    >
      <dt>
        <span class="ingredient-name"
          ><IngredientIcon :kind="additionAppearanceKind(addition)" /><span>{{
            addition.name
          }}</span></span
        >
      </dt>
      <dd>{{ display.quantity(addition.amount, "ingredientDose") }}</dd>
    </template>
  </dl>
  <p class="hint" v-if="section === 'heating'">{{ i18n.t("brew.preparation.heating_hint") }}</p>

  <template v-if="(section === 'brewery' || !section) && program.mash?.rests.length">
    <h4>
      {{ i18n.t("brew.preparation.rests") }}
      <span>{{ display.programTime(program.mash.seconds).label }}</span>
    </h4>
    <table :aria-label="i18n.t('brew.preparation.rests')">
      <tbody>
        <template v-for="(rest, index) in rests" :key="rest.source_index ?? index">
          <tr>
            <td>
              <span :class="{ 'rest-with-note': rest.note }">
                <span>{{ rest.name }}</span>
                <BrewNoteTrigger
                  v-if="rest.note"
                  :area="`mash-${rest.source_index}`"
                  :controls="`${id}-note-${rest.source_index}`"
                  :label="i18n.t('ui.recipe_notes.step', { name: rest.name })"
                />
              </span>
            </td>
            <td class="quantity">{{ display.quantity(rest.temperature, "measurement") }}</td>
            <td class="quantity">{{ display.programTime(rest.seconds).label }}</td>
          </tr>
          <tr v-if="rest.note" :hidden="reading?.opened.value !== `mash-${rest.source_index}`">
            <td :id="`${id}-note-${rest.source_index}`" colspan="3">
              <BrewNoteBody
                v-if="mashNotes && reading && reading.opened.value === `mash-${rest.source_index}`"
                :notes="[{ ...rest.note, title: undefined }]"
                :scale="mashNotes.scale"
                @finish="reading.finish()"
              />
            </td>
          </tr>
        </template>
      </tbody>
    </table>
  </template>

  <template v-if="section === 'brewery' && program.boil">
    <h4>
      {{ i18n.t("brew.preparation.boil") }}
      <span>{{ display.programTime(program.boil.seconds).label }}</span>
    </h4>
    <div v-if="program.boil.additions.length" class="boil-layout">
      <table role="table" class="boil-program" :aria-label="i18n.t('brew.preparation.boil')">
        <thead role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader" colspan="2">
              {{ i18n.t("brew.preparation.additions") }}, {{ display.programMinuteUnit }}
            </th>
            <th
              v-for="direction in ['from_start', 'to_end'] as const"
              :key="direction"
              scope="col"
              role="columnheader"
              class="quantity"
              :aria-label="`${i18n.t(`brew.preparation.${direction}`)}, ${display.programMinuteUnit}`"
            >
              {{ i18n.t(`brew.preparation.${direction}`) }}
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          <tr
            role="row"
            v-for="addition in program.boil.additions"
            :key="`${addition.kind}:${addition.index}`"
          >
            <th scope="row" role="rowheader">
              <span class="ingredient-name"
                ><IngredientIcon
                  :kind="additionAppearanceKind(addition)"
                  :color="addition.color"
                /><span>{{ addition.number }}. {{ addition.name }}</span></span
              >
            </th>
            <td role="cell" class="quantity">
              {{ display.additionAmount(addition)?.replace(/ (?=\S+$)/, " ") }}
            </td>
            <template
              v-if="
                !addition.author_condition &&
                addition.from_start_seconds !== null &&
                addition.to_end_seconds !== null
              "
            >
              <td
                v-for="(elapsed, index) in [addition.from_start_seconds, addition.to_end_seconds]"
                :key="index"
                role="cell"
                class="quantity elapsed"
                :aria-label="display.programTime(elapsed).label"
              >
                {{ display.programTime(elapsed).compact }}
              </td>
            </template>
            <td v-else role="cell" colspan="2" class="condition">
              {{ display.additionCondition(addition) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <template v-for="group in program.other_additions" :key="group.stage">
      <h4>{{ display.stage(group.stage) }}</h4>
      <ul>
        <li v-for="addition in group.additions" :key="`${addition.kind}:${addition.index}`">
          <span class="ingredient-name"
            ><IngredientIcon
              :kind="additionAppearanceKind(addition)"
              :color="addition.color"
            /><span
              >{{ addition.number }}. {{ addition.name }} · {{ display.additionAmount(addition) }}
              <template v-if="display.additionCondition(addition)">
                · {{ display.additionCondition(addition) }}
              </template></span
            ></span
          >
        </li>
      </ul>
    </template>
    <p v-if="program.incomplete_additions">{{ i18n.t("brew.preparation.incomplete_additions") }}</p>
  </template>

  <template v-if="section === 'instruments'">
    <ul class="instruments" role="list">
      <li v-for="instrument in program.instruments" :key="instrument">
        {{ i18n.translateDynamic(`instruments.${instrument}.title`) ?? instrument }}
        <small v-if="instrumentType(i18n, instrument)">{{
          instrumentType(i18n, instrument)
        }}</small>
      </li>
      <li>{{ i18n.t("brew.preparation.common_instruments") }}</li>
    </ul>
    <p class="hint">{{ i18n.t("brew.preparation.instrument_hint") }}</p>
  </template>
</template>

<style scoped>
.heating-metrics {
  margin: 0;
}
.heating-metrics:not(.heating-metrics-pair) > *,
.heating-temperature {
  grid-column: 1 / -1;
}
.heating-metrics > .metric-card {
  display: flex;
  flex-direction: column;
}
.heating-metrics > .metric-card :deep(dd) {
  margin-block-start: auto;
}
.rest-with-note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ha-space-1, 4px);
}
.hint {
  color: var(--secondary-text-color);
}
h4,
dl,
p,
ul {
  margin-block: 0;
}
h4 {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: var(--ha-space-2, 8px);
}
h4 span {
  white-space: nowrap;
}
table {
  font: inherit;
  border-collapse: collapse;
  width: 100%;
  overflow-wrap: anywhere;
}
td,
th {
  padding: calc(var(--ha-space-1, 4px) / 2) var(--ha-space-1, 4px);
}
td:first-child,
th:first-child {
  padding-inline-start: 0;
}
.quantity {
  text-align: end;
  font-variant-numeric: tabular-nums;
}
td.quantity {
  white-space: nowrap;
}
.ingredient-name {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: var(--ha-space-1, 4px);
  overflow-wrap: anywhere;
}
.ingredient-name ha-icon {
  --mdc-icon-size: 1em;
}
.grain-table {
  table-layout: fixed;
}
.grain-table .quantity {
  inline-size: 36%;
  white-space: normal;
}
.milling {
  width: 24px;
}
th {
  text-align: start;
}
.boil-layout {
  container-type: inline-size;
}
.boil-program thead th,
.boil-program .condition {
  overflow-wrap: normal;
}
.boil-program th.quantity {
  width: 1%;
  white-space: nowrap;
}
.boil-program tbody th {
  font-weight: normal;
}
@container (max-width: 17em) {
  .boil-program,
  .boil-program thead,
  .boil-program tbody {
    display: block;
  }
  .boil-program tr {
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) repeat(2, minmax(0, 1fr));
  }
  .boil-program thead th:first-child {
    grid-column: 1 / -1;
  }
  .boil-program th.quantity {
    width: auto;
    white-space: normal;
    font-size: var(--ha-font-size-s, 12px);
    padding-inline: 0;
  }
  .boil-program th.quantity:nth-child(2) {
    grid-column: 2;
  }
  .boil-program tbody th {
    grid-column: 1 / -1;
  }
  .boil-program .condition {
    grid-column: span 2;
    text-align: end;
    overflow-wrap: anywhere;
  }
  .boil-program td.quantity {
    padding-inline: 0;
    white-space: normal;
  }
  .boil-program td.elapsed {
    white-space: nowrap;
  }
}
.boil-program td:last-child,
.boil-program th:last-child {
  padding-inline-end: 0;
}
.hint {
  color: var(--secondary-text-color);
}
dl {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
dd {
  margin: 0;
  text-align: end;
}
.instruments {
  display: grid;
  gap: var(--ha-space-1, 4px);
  list-style: none;
  padding-inline-start: 0;
  overflow-wrap: anywhere;
}
.instruments small {
  display: block;
  color: var(--secondary-text-color);
}
</style>
