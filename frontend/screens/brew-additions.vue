<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../websocket/models.jsonschema";
import type { brewDisplay, BrewAction } from "./brew-display";
import BrewAdditionRow from "./brew-addition-row.vue";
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
const icons = { hop: "mdi:hops", malt: "mdi:barley", miscellaneous: "mdi:flask-outline" };

const { i18n } = useRecipeScreenUi();

function boilTime(position: Position) {
  const { phase, from_start_seconds: start, to_end_seconds: end } = position;
  if (phase !== "boil" || start === null || end === null) return;
  return [props.display.programTime(start).compact, props.display.programTime(end).compact];
}

const entries = computed(() =>
  props.rows.map((row) => {
    const { position } = row;
    const name = `${position.number}. ${position.name}`;
    const amount = props.display.quantity(position.amount);
    const label = `${name} · ${amount}`;
    const detail = props.display.additionCondition(position);
    return { row, name, amount, label, detail, times: boilTime(position) };
  }),
);
</script>

<template>
  <div class="additions">
    <div v-if="entries.some(({ times }) => times)" class="timing heading" aria-hidden="true">
      <span>{{ i18n.t("brew.preparation.from_start") }}, {{ display.programMinuteUnit }}</span>
      <span>{{ i18n.t("brew.preparation.to_end") }}, {{ display.programMinuteUnit }}</span>
    </div>
    <BrewAdditionRow
      v-for="{ row, name, amount, label, detail, times } in entries"
      :key="row.key"
      :label="label"
      :accessible-label="detail ? `${label} · ${detail}` : label"
      :pressed="Boolean(row.fact)"
      :pending="pending === row.key"
      :disabled="disabled || (row.fact ? !row.fact.can_delete : !row.command)"
      :icon="icons[row.position.kind]"
      :detail="detail"
      @toggle="$emit('toggle', row)"
    >
      <template v-if="times" #timed>
        <span class="timing">
          <span class="addition">
            <span>
              <ha-icon :icon="icons[row.position.kind]" aria-hidden="true" />
              {{ name }}
            </span>
            <span class="amount">{{ amount?.replace(/ (?=\S+$)/, " ") }}</span>
          </span>
          <span v-for="(value, index) in times" :key="index" class="elapsed">{{ value }}</span>
        </span>
      </template>
    </BrewAdditionRow>
  </div>
</template>

<style scoped>
.additions {
  container-type: inline-size;
}
.timing {
  display: grid;
  grid-template-columns: minmax(0, 1fr) repeat(2, minmax(0, 25%));
  align-items: baseline;
  gap: 0.25em;
}
.timing > span:not(.addition) {
  text-align: end;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.timing.heading {
  /* Match the operation button padding, gap and status icon column. */
  margin-inline: 13px 49px;
  color: var(--secondary-text-color);
  font-size: 0.875em;
}
.heading > :first-child {
  grid-column: 2;
}
.elapsed {
  white-space: nowrap;
}
.addition {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  column-gap: 0.25em;
  overflow-wrap: anywhere;
}
.amount {
  margin-inline-start: auto;
  font-variant-numeric: tabular-nums;
}
@container (max-width: 17em) {
  .timing {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .timing .addition {
    grid-column: 1 / -1;
  }
  .heading > :first-child {
    grid-column: 1;
  }
}
</style>
