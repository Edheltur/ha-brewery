<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { additionAppearanceKind } from "../recipe/ingredient-appearance";
import IngredientIcon from "../recipe/ingredient-icon.vue";
import { brewDisplay } from "./brew-display";

const props = defineProps<{
  additions: NonNullable<BrewState["additions"]>;
  label: string;
  mode: "mash" | "boil" | "condition";
  timeZone: string;
}>();
const { i18n, formatting } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, formatting.value, props.timeZone));
const directions = computed(() => {
  if (props.mode === "boil") return ["from_start", "to_end"] as const;
  if (props.mode === "mash") return ["from_start"] as const;
  return [];
});
</script>

<template>
  <div v-if="additions.length" class="addition-layout">
    <table role="table" class="addition-program" :class="mode" :aria-label="label">
      <thead role="rowgroup">
        <tr role="row">
          <th scope="col" role="columnheader" :colspan="directions.length ? 2 : 3">
            {{ i18n.t("brew.preparation.additions")
            }}<template v-if="directions.length">, {{ display.programMinuteUnit }}</template>
          </th>
          <th
            v-for="direction in directions"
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
        <tr role="row" v-for="addition in additions" :key="`${addition.kind}:${addition.index}`">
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
              mode !== 'condition' &&
              (mode === 'mash' || addition.to_end_seconds !== null)
            "
          >
            <td
              v-for="(elapsed, index) in mode === 'mash'
                ? [addition.from_start_seconds]
                : [addition.from_start_seconds, addition.to_end_seconds]"
              :key="index"
              role="cell"
              class="quantity elapsed"
              :aria-label="display.programTime(elapsed).label"
            >
              {{ display.programTime(elapsed).compact }}
            </td>
          </template>
          <td v-else role="cell" :colspan="mode === 'boil' ? 2 : 1" class="condition">
            {{ display.additionCondition(addition) }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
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
th {
  text-align: start;
}
.addition-layout {
  container-type: inline-size;
}
.addition-program thead th,
.addition-program .condition {
  overflow-wrap: anywhere;
}
.addition-program th.quantity {
  width: 1%;
  white-space: nowrap;
}
.addition-program tbody th {
  font-weight: normal;
}
@container (max-width: 17em) {
  .addition-program,
  .addition-program thead,
  .addition-program tbody {
    display: block;
  }
  .addition-program tr {
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) repeat(2, minmax(0, 1fr));
  }
  .addition-program:not(.boil) tr {
    grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
  }
  .addition-program thead th:first-child {
    grid-column: 1 / -1;
  }
  .addition-program th.quantity {
    width: auto;
    white-space: normal;
    font-size: var(--ha-font-size-s, 12px);
    padding-inline: 0;
  }
  .addition-program th.quantity:nth-child(2) {
    grid-column: 2;
  }
  .addition-program tbody th {
    grid-column: 1 / -1;
  }
  .addition-program .condition {
    grid-column: 2 / -1;
    text-align: end;
    overflow-wrap: anywhere;
  }
  .addition-program td.quantity {
    padding-inline: 0;
    white-space: normal;
  }
  .addition-program td.elapsed {
    white-space: nowrap;
  }
}
.addition-program td:last-child,
.addition-program th:last-child {
  padding-inline-end: 0;
}
</style>
