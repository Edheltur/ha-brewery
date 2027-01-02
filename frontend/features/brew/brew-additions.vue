<script setup lang="ts">
import { computed } from "vue";
import { additionAppearanceKind } from "../recipe/ingredient-appearance";
import type { BrewState } from "../../websocket/models.jsonschema";
import type { brewDisplay, BrewAction } from "./brew-display";
import BrewAdditionRow from "./brew-addition-row.vue";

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

const displayRows = computed(() =>
  props.rows.map((row) => {
    const { position } = row;
    const label = `${position.number}. ${position.name}`;
    const amount = props.display.additionAmount(position);
    const schedule =
      position.phase === "boil" && !position.author_condition
        ? props.display.boilSchedule(position.from_start_seconds, position.planned_due_at)
        : undefined;
    return {
      row,
      label,
      amount,
      detail: schedule?.text ?? props.display.additionCondition(position),
      accessibleLabel: schedule
        ? [label, amount, schedule.accessible].filter(Boolean).join(" · ")
        : undefined,
    };
  }),
);
</script>

<template>
  <div class="additions">
    <BrewAdditionRow
      v-for="{ row, label, amount, detail, accessibleLabel } in displayRows"
      :key="row.key"
      :label="label"
      :amount="amount"
      :pressed="Boolean(row.fact)"
      :pending="pending === row.key"
      :disabled="disabled || (row.fact ? !row.fact.can_delete : !row.command)"
      :kind="additionAppearanceKind(row.position)"
      :color="row.position.color"
      :detail="detail"
      :accessible-label="accessibleLabel"
      @toggle="$emit('toggle', row)"
    />
  </div>
</template>
