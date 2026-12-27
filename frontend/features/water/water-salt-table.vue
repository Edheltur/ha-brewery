<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const vessels = ["mash", "sparge"] as const;
type Vessel = (typeof vessels)[number];
const gramsPerUnit = { mg: 0.001, g: 1, kg: 1000, lb: 453.59237, oz: 28.349523125 };
type Mass = { value: number; unit: keyof typeof gramsPerUnit };

const props = defineProps<{
  doses: readonly { salt: string; vessel: Vessel; mass: Mass }[];
  vesselLabels?: Record<Vessel, string>;
  volumes?: Partial<Record<Vessel, string | undefined>>;
}>();
const shownVessels = computed(() =>
  props.vesselLabels
    ? vessels.filter((vessel) => props.doses.some((dose) => dose.vessel === vessel))
    : vessels,
);
const { i18n, formatting } = useRecipeScreenUi();
const rows = computed(() => {
  const format = createQuantityFormatter(
    i18n.value,
    formatting.value.language,
    formatting.value.numberFormat,
  );
  const rows = new Map<string, Partial<Record<Vessel, string>>>();
  for (const { salt, vessel, mass } of props.doses) {
    const row = rows.get(salt) ?? {};
    row[vessel] = format.number(mass.value * gramsPerUnit[mass.unit], "g", "saltDose");
    rows.set(salt, row);
  }
  return [...rows];
});
</script>

<template>
  <div v-if="rows.length" class="salt-doses">
    <table role="table">
      <caption>
        {{ i18n.t("ui.planning.salt_doses", { unit: i18n.t("units.mass.g") ?? "g" }) }}
      </caption>
      <thead role="rowgroup">
        <tr role="row">
          <th scope="col" role="columnheader">{{ i18n.t("ui.planning.salt") }}</th>
          <th v-for="vessel in shownVessels" :key="vessel" scope="col" role="columnheader">
            <span>{{ vesselLabels?.[vessel] ?? i18n.t(`ui.planning.${vessel}`) }}</span>
            <small v-if="volumes?.[vessel]">{{
              volumes[vessel]?.replace(/(\d) (?=\S)/g, "$1 ")
            }}</small>
          </th>
        </tr>
      </thead>
      <tbody role="rowgroup">
        <tr role="row" v-for="[salt, amounts] in rows" :key="salt">
          <th scope="row" role="rowheader">
            {{ i18n.translateDynamic(`salts.${salt}.title`) ?? salt }}
          </th>
          <td role="cell" v-for="vessel in shownVessels" :key="vessel">
            <span class="vessel-label" aria-hidden="true">{{
              vesselLabels?.[vessel] ?? i18n.t(`ui.planning.${vessel}`)
            }}</span>
            <span>{{ amounts[vessel] ?? "—" }}</span>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
  <p v-else>{{ i18n.t("ui.planning.no_salts") }}</p>
</template>

<style scoped>
.salt-doses {
  container-type: inline-size;
}
table {
  border-collapse: collapse;
  font: inherit;
  width: 100%;
}
caption,
th:first-child {
  text-align: start;
}
th,
td {
  padding: calc(var(--ha-space-1, 4px) / 2) var(--ha-space-1, 4px);
  text-align: end;
  vertical-align: top;
}
tbody th {
  font-weight: normal;
  overflow-wrap: anywhere;
}
td,
small {
  font-variant-numeric: tabular-nums;
}
thead {
  border-block-end: 1px solid var(--divider-color);
}
thead th:not(:first-child) {
  width: 1%;
}
thead th span {
  white-space: nowrap;
}
small {
  display: block;
  font-weight: normal;
  color: var(--secondary-text-color);
}
.vessel-label {
  display: none;
}
@container (max-width: 16em) {
  table,
  caption,
  thead,
  tbody {
    display: block;
  }
  tr {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
  }
  th,
  td {
    padding-inline: calc(var(--ha-space-1, 4px) / 2);
  }
  th:first-child {
    grid-column: 1 / -1;
  }
  thead th:not(:first-child) {
    width: auto;
  }
  tbody tr {
    border-block-start: 1px solid var(--divider-color);
  }
  td {
    overflow-wrap: anywhere;
  }
}
@container (max-width: 8.5em) {
  tr {
    grid-template-columns: minmax(0, 1fr);
  }
  thead th {
    text-align: start;
  }
  td {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    column-gap: var(--ha-space-1, 4px);
  }
  td span:last-child {
    margin-inline-start: auto;
  }
  .vessel-label {
    display: inline;
  }
}
</style>
