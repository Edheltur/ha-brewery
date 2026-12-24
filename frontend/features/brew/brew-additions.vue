<script setup lang="ts">
import { additionAppearanceKind } from "../recipe/ingredient-appearance";
import { grainAmount } from "../../shared/formatting/quantity-format";
import type { BrewState } from "../../websocket/models.jsonschema";
import type { brewDisplay, BrewAction } from "./brew-display";
import BrewAdditionRow from "./brew-addition-row.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

type Position = NonNullable<BrewState["additions"]>[number];
type Fact = BrewState["journal"][number]["entries"][number];
type Row = {
  position: Position;
  key: string;
  fact: Fact | undefined;
  command: BrewAction | undefined;
};

const props = defineProps<{
  rows: Row[];
  display: ReturnType<typeof brewDisplay>;
  pending?: string;
  disabled: boolean;
}>();
defineEmits<{ toggle: [row: Row] }>();

const { i18n } = useRecipeScreenUi();

function condition(position: Position) {
  const { phase, from_start_seconds: start, to_end_seconds: end } = position;
  if (phase !== "boil" || start === null || end === null) {
    return props.display.additionCondition(position);
  }
  const wholeMinutes = start % 60 === 0 && end % 60 === 0;
  const from = props.display.programTime(start);
  const to = props.display.programTime(end);
  const fromStart = wholeMinutes ? from.compact : from.label;
  const toEnd = wholeMinutes ? `${to.compact} ${props.display.programMinuteUnit}` : to.label;
  return `${i18n.value.t("brew.preparation.from_start")}: ${fromStart} · ${i18n.value.t("brew.preparation.to_end")}: ${toEnd}`;
}
</script>

<template>
  <div class="additions">
    <BrewAdditionRow
      v-for="row in rows"
      :key="row.key"
      :label="`${row.position.number}. ${row.position.name}`"
      :amount="
        display.quantity(
          row.position.phase === 'mash' && row.position.kind === 'malt'
            ? grainAmount(row.position.amount)
            : row.position.amount,
          'ingredientDose',
        )
      "
      :pressed="Boolean(row.fact)"
      :pending="pending === row.key"
      :disabled="disabled || (row.fact ? !row.fact.can_delete : !row.command)"
      :kind="additionAppearanceKind(row.position)"
      :color="row.position.color"
      :detail="condition(row.position)"
      @toggle="$emit('toggle', row)"
    />
  </div>
</template>
