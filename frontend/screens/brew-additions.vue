<script setup lang="ts">
import type { BrewState } from "../websocket/models.jsonschema";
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
const icons = { hop: "mdi:hops", malt: "mdi:barley", miscellaneous: "mdi:flask-outline" };

function label(position: Position) {
  return `${position.number}. ${position.name} · ${props.display.quantity(position.amount)}`;
}
</script>

<template>
  <div>
    <BrewAdditionRow
      v-for="row in rows"
      :key="row.key"
      :label="label(row.position)"
      :pressed="Boolean(row.fact)"
      :pending="pending === row.key"
      :disabled="disabled || (row.fact ? !row.fact.can_delete : !row.command)"
      :icon="icons[row.position.kind]"
      :detail="display.additionCondition(row.position)"
      @toggle="$emit('toggle', row)"
    />
  </div>
</template>
