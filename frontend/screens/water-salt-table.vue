<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "../quantity-format";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const vessels = ["mash", "sparge"] as const;
type Vessel = (typeof vessels)[number];
const gramsPerUnit = { mg: 0.001, g: 1, kg: 1000, lb: 453.59237, oz: 28.349523125 };
type Mass = { value: number; unit: keyof typeof gramsPerUnit };

const props = defineProps<{
  doses: readonly { salt: string; vessel: Vessel; mass: Mass }[];
  volumes?: Partial<Record<Vessel, string | undefined>>;
  sourcePrecision?: boolean;
}>();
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
    row[vessel] = format.number(
      mass.value * gramsPerUnit[mass.unit],
      "g",
      props.sourcePrecision ? "source" : "saltDose",
    );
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
          <th v-for="vessel in vessels" :key="vessel" scope="col" role="columnheader">
            {{ i18n.t(`ui.planning.${vessel}`) }}
            <small v-if="volumes?.[vessel]">{{ volumes[vessel] }}</small>
          </th>
        </tr>
      </thead>
      <tbody role="rowgroup">
        <tr role="row" v-for="[salt, amounts] in rows" :key="salt">
          <th scope="row" role="rowheader">
            {{ i18n.translateDynamic(`salts.${salt}.title`) ?? salt }}
          </th>
          <td role="cell" v-for="vessel in vessels" :key="vessel">{{ amounts[vessel] ?? "—" }}</td>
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
  width: 100%;
}
caption,
th:first-child {
  text-align: start;
}
th,
td {
  padding: 0.2em;
  text-align: end;
  vertical-align: top;
}
tbody th {
  font-weight: normal;
  hyphens: auto;
  overflow-wrap: break-word;
}
td,
small {
  font-variant-numeric: tabular-nums;
}
small {
  display: block;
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
    grid-template-columns: minmax(0, 3fr) minmax(0, 5fr);
  }
  th,
  td {
    padding-inline: 0.1em;
  }
  th:first-child {
    grid-column: 1 / -1;
  }
  tbody tr {
    border-block-start: 1px solid var(--divider-color);
  }
  td {
    overflow-wrap: anywhere;
  }
}
</style>
