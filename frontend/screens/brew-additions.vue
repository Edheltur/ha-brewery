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

function duration(seconds: number | null) {
  return seconds === null ? "—" : props.display.timer(seconds);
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
      <small v-if="row.position.phase === 'boil'">
        {{ i18n.t("brew.preparation.from_start") }}
        {{ duration(row.position.from_start_seconds) }} · {{ i18n.t("brew.preparation.to_end") }}
        {{ duration(row.position.to_end_seconds) }}
      </small>
      <small v-else-if="row.position.phase === 'cooling'">
        {{ display.stage("cooling") }}
        <template v-if="row.position.temperature">
          · {{ display.quantity(row.position.temperature) }}</template
        >
      </small>
      <small v-else-if="row.position.from_start_seconds !== null">
        {{ duration(row.position.from_start_seconds) }}
      </small>
      <small v-else-if="row.position.step !== null && row.position.step_offset_seconds !== null">
        {{
          i18n.t("process.timing.after_mash_step_start", {
            step: row.position.step,
            duration: duration(row.position.step_offset_seconds),
          })
        }}
      </small>
      <small v-else>{{ i18n.t("process.timing.incomplete") }}</small>
    </BrewOperationRow>
  </div>
</template>

<style scoped>
small {
  display: block;
}
</style>
