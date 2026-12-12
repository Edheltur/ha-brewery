<script setup lang="ts">
import type { BreweryLocalization } from "../localization";
import type { Commands } from "../websocket/models.jsonschema";

type CoolingDraft = Pick<
  Commands["brewery/batches/set_cooling"]["request"],
  "chiller_type" | "use_prechiller"
>;
const draft = defineModel<CoolingDraft>({ required: true });
defineProps<{ i18n: BreweryLocalization; disabled: boolean }>();
const types = ["immersion", "counterflow", "plate", "none"] as const;

function selectType(event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  draft.value = { ...draft.value, chiller_type: types.find((type) => type === value) };
}

function togglePrechiller(event: Event) {
  draft.value = { ...draft.value, use_prechiller: (event.target as HTMLInputElement).checked };
}
</script>

<template>
  <div class="cooling-fields">
    <label>
      {{ i18n.t("batch.fields.chiller_type") }}
      <select :value="draft.chiller_type ?? ''" :disabled="disabled" @change="selectType">
        <option value="">{{ i18n.t("ui.planning.chiller_unspecified") }}</option>
        <option v-for="type in types" :key="type" :value="type">
          {{ i18n.t(`batch.chiller_types.${type}.title`) }}
        </option>
      </select>
    </label>
    <label v-if="draft.chiller_type !== 'none'" class="prechiller">
      <input
        type="checkbox"
        :checked="draft.use_prechiller === true"
        :disabled="disabled"
        @change="togglePrechiller"
      />
      {{ i18n.t("batch.fields.use_prechiller") }}
    </label>
  </div>
</template>

<style scoped>
.cooling-fields,
label {
  display: grid;
  gap: 8px;
}

select {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding-inline: 8px;
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  background: var(--secondary-background-color);
  color: var(--primary-text-color);
  font: inherit;
}

.prechiller {
  grid-template-columns: auto 1fr;
  align-items: center;
  min-height: 44px;
}
</style>
