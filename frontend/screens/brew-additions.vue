<script setup lang="ts">
import type { BrewState } from "../websocket/models.jsonschema";
import type { brewDisplay, BrewAction } from "./brew-display";
import BrewOperationRow from "./brew-operation-row.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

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
const icons = { hop: "mdi:hops", malt: "mdi:barley", miscellaneous: "mdi:flask-outline" };

function label(position: Position) {
  return `${position.number}. ${position.name} · ${props.display.quantity(position.amount)}`;
}
</script>

<template>
  <div>
    <BrewOperationRow
      v-for="row in rows"
      :key="row.key"
      :label="label(row.position)"
      :pressed="Boolean(row.fact)"
      :pending="pending === row.key"
      :disabled="disabled || (row.fact ? !row.fact.can_delete : !row.command)"
      :status="i18n.t('ui.states.loading')"
      @toggle="$emit('toggle', row)"
    >
      <ha-icon :icon="icons[row.position.kind]" aria-hidden="true" />
      {{ label(row.position) }}
      <small>{{ display.additionCondition(row.position) }}</small>
    </BrewOperationRow>
  </div>
</template>

<style scoped>
small {
  display: block;
}
</style>
