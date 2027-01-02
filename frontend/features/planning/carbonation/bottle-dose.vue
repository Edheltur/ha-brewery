<script setup lang="ts">
import { computed } from "vue";
import DecimalInput from "../../../shared/forms/decimal-input.vue";
import { parseDecimal } from "../../../shared/forms/form-values";
import { bottleDose } from "./bottle-dose";

const props = defineProps<{
  mass: number;
  portion: number;
  label?: string;
  doseLabel?: string;
  oversize?: string;
  invalid?: string;
  small?: string;
  volumeUnit?: string;
  massUnit?: string;
  formatter: Intl.NumberFormat;
}>();
const volume = defineModel<string>({ required: true });
const presets = [0.33, 0.45, 0.5, 0.75, 1];
const bottle = computed(() => parseDecimal(volume.value));
const result = computed(() =>
  bottle.value === undefined ? undefined : bottleDose(props.mass, props.portion, bottle.value),
);
</script>

<template>
  <div class="bottle">
    <DecimalInput
      appearance="material"
      :label="label"
      :unit="volumeUnit"
      :value="volume"
      :deferred-error="volume.trim() && (bottle === undefined || bottle <= 0) ? invalid : undefined"
      @input="volume = $event"
    />
    <div class="presets">
      <ha-button
        v-for="preset in presets"
        :key="preset"
        type="button"
        appearance="outlined"
        @click="volume = formatter.format(preset)"
      >
        {{ formatter.format(preset) }} {{ volumeUnit }}
      </ha-button>
    </div>
    <div aria-live="polite">
      <span v-if="result?.kind === 'oversize'">{{ oversize }}</span>
      <span v-else-if="result">
        {{ doseLabel }} ·
        {{ result.kind === "small" ? small : formatter.format(result.grams) + " " + massUnit }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.bottle {
  min-width: 0;
}
.presets {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px);
  margin-block: var(--ha-space-1, 4px);
}
</style>
