<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../websocket/models.jsonschema";
import { brewDisplay } from "./brew-display";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{
  program: NonNullable<BrewState["stage_program"]>;
  section?: "grain" | "water" | "brewery" | "instruments" | "heating";
  timeZone: string;
}>();
const { hass, i18n } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, hass.value!, props.timeZone));

function time(seconds: number | null) {
  return seconds === null ? "—" : display.value.duration(seconds);
}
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
    <table>
      <tbody>
        <tr v-for="(grain, index) in program.grain.items" :key="index">
          <td v-if="program.grain.requires_milling" class="milling">
            <ha-icon
              v-if="grain.mill"
              icon="mdi:cogs"
              :aria-label="i18n.t('brew.preparation.milling_selected')"
            />
          </td>
          <td>{{ grain.name }}</td>
          <td class="quantity">{{ display.quantity(grain.mass) }}</td>
        </tr>
      </tbody>
    </table>
    <dl>
      <dt>{{ i18n.t("brew.preparation.total_grain") }}</dt>
      <dd>{{ display.quantity(program.grain.total_mass) }}</dd>
      <template v-if="program.grain.requires_milling">
        <dt>{{ i18n.t("brew.preparation.milling_mass") }}</dt>
        <dd>{{ display.quantity(program.grain.milling_mass) }}</dd>
      </template>
    </dl>
    <p v-if="program.grain.conditioning">
      {{
        i18n.t("brew.preparation.conditioning", {
          water: display.quantity(program.grain.conditioning.water_mass) ?? "",
        })
      }}
    </p>
  </template>

  <template v-if="section === 'water'">
    <template v-for="vessel in ['mash', 'sparge'] as const" :key="vessel">
      <template v-if="program.salts?.some((salt) => salt.vessel === vessel)">
        <h4>
          {{
            i18n.t(
              vessel === "mash" ? "brew.preparation.mash_water" : "brew.preparation.sparge_water",
            )
          }}
          <span>{{
            vessel === "mash"
              ? display.quantity(program.mash_water)
              : program.sparge_with_reserve &&
                display.volumeAtReference(program.sparge_with_reserve.value, "calculatedWater")
          }}</span>
        </h4>
        <dl>
          <template
            v-for="salt in program.salts.filter((row) => row.vessel === vessel)"
            :key="salt.salt"
          >
            <dt>{{ i18n.translateDynamic(`salts.${salt.salt}.title`) ?? salt.salt }}</dt>
            <dd>{{ display.quantity(salt.mass) }}</dd>
          </template>
        </dl>
      </template>
    </template>
  </template>

  <p v-if="section === 'brewery'">{{ i18n.t("brew.preparation.brewery_hint") }}</p>
  <dl v-if="section === 'brewery' || section === 'heating'">
    <template v-if="program.mash_water">
      <dt>{{ i18n.t("brew.preparation.mash_water") }}</dt>
      <dd>{{ display.quantity(program.mash_water) }}</dd>
    </template>
    <template v-if="program.heating_temperature">
      <dt>{{ i18n.t("brew.preparation.heating_temperature") }}</dt>
      <dd>{{ display.quantity(program.heating_temperature) }}</dd>
    </template>
    <template v-if="program.initial_grain">
      <dt>{{ i18n.t("brew.preparation.initial_grain") }}</dt>
      <dd>{{ display.quantity(program.initial_grain) }}</dd>
    </template>
    <template
      v-for="addition in program.initial_other_additions"
      :key="`${addition.kind}:${addition.index}`"
    >
      <dt>{{ addition.name }}</dt>
      <dd>{{ display.quantity(addition.amount) }}</dd>
    </template>
  </dl>
  <p v-if="section === 'heating'">{{ i18n.t("brew.preparation.heating_hint") }}</p>

  <template v-if="(section === 'brewery' || !section) && program.mash?.rests.length">
    <h4>
      {{ i18n.t("brew.preparation.rests") }}
      <span>{{ time(program.mash.seconds) }}</span>
    </h4>
    <table :aria-label="i18n.t('brew.preparation.rests')">
      <tbody>
        <tr v-for="(rest, index) in program.mash.rests" :key="index">
          <td>{{ rest.name }}</td>
          <td class="quantity">{{ display.quantity(rest.temperature) }}</td>
          <td class="quantity">{{ time(rest.seconds) }}</td>
        </tr>
      </tbody>
    </table>
  </template>

  <template v-if="section === 'brewery' && program.boil">
    <h4>
      {{ i18n.t("brew.preparation.boil") }}
      <span>{{ time(program.boil.seconds) }}</span>
    </h4>
    <table v-if="program.boil.additions.length" :aria-label="i18n.t('brew.preparation.boil')">
      <thead>
        <tr>
          <td></td>
          <th scope="col" class="quantity">{{ i18n.t("brew.preparation.from_start") }}</th>
          <th scope="col" class="quantity">{{ i18n.t("brew.preparation.to_end") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="addition in program.boil.additions" :key="`${addition.kind}:${addition.index}`">
          <td>
            {{ addition.number }}. {{ addition.name }} · {{ display.quantity(addition.amount) }}
          </td>
          <td class="quantity">{{ time(addition.from_start_seconds) }}</td>
          <td class="quantity">{{ time(addition.to_end_seconds) }}</td>
        </tr>
      </tbody>
    </table>
    <template v-for="group in program.other_additions" :key="group.stage">
      <h4>{{ display.stage(group.stage) }}</h4>
      <ul>
        <li v-for="addition in group.additions" :key="`${addition.kind}:${addition.index}`">
          {{ addition.number }}. {{ addition.name }} · {{ display.quantity(addition.amount) }}
          <template v-if="addition.temperature">
            · {{ display.quantity(addition.temperature) }}</template
          >
          <template v-else-if="addition.phase !== 'cooling'">
            · {{ time(addition.from_start_seconds) }}</template
          >
        </li>
      </ul>
    </template>
    <p v-if="program.incomplete_additions">{{ i18n.t("brew.preparation.incomplete_additions") }}</p>
  </template>

  <template v-if="section === 'instruments'">
    <p>{{ i18n.t("brew.preparation.instrument_hint") }}</p>
    <ul>
      <li v-for="instrument in program.instruments" :key="instrument">
        {{ i18n.translateDynamic(`instruments.${instrument}.title`) ?? instrument }}
      </li>
      <li>{{ i18n.t("brew.preparation.common_instruments") }}</li>
    </ul>
  </template>
</template>

<style scoped>
h4,
dl,
p,
ul {
  margin-block: 0;
}
h4 {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}
table {
  font: inherit;
  border-collapse: collapse;
  width: 100%;
  overflow-wrap: anywhere;
}
td,
th {
  padding: 4px;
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
.milling {
  width: 24px;
}
dl {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 4px 8px;
}
dd {
  margin: 0;
  text-align: end;
}
</style>
