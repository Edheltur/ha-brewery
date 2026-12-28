<script setup lang="ts">
import { computed, onScopeDispose, shallowRef, useTemplateRef, watch } from "vue";
import DecimalInput from "../../shared/forms/decimal-input.vue";
import { useHaComponents } from "../../shared/ha/ha-components";
import { parseDecimal } from "../../shared/forms/form-values";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { callBreweryWS } from "../../websocket/home-assistant";
import type { BrewState, Commands } from "../../websocket/models.jsonschema";
import { brewDisplay } from "./brew-display";

const props = defineProps<{ state: BrewState; enabled: boolean }>();
const { hass, i18n, formatting } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, formatting.value, props.state.time_zone));
const topUp = computed(() =>
  props.state.commands.find(
    (command) => command.kind === "action" && command.action_type === "top_up_water",
  ),
);
const parameters = computed(() => (topUp.value?.kind === "action" ? topUp.value.parameters : {}));
const offers = computed(() => {
  const values = parameters.value.portion_offers;
  return values && typeof values === "object"
    ? Object.entries(values).map(([id, value]) => ({
        id,
        label: typeof value.label === "string" ? value.label : id,
        eligible: value.can_raise_gravity === true,
      }))
    : [];
});
const offered = computed(
  () =>
    parameters.value.can_raise_gravity === true || offers.value.some(({ eligible }) => eligible),
);

type Result = Commands["brewery/brews/preview_gravity_raise"]["result"];
const open = shallowRef(false);
const portion = shallowRef("");
const surface = useTemplateRef<HTMLElement>("surface");
const { state: portionControl } = useHaComponents(
  () => (offers.value.length ? ["radios"] : []),
  () => hass.value,
  () => surface.value,
);
const extract = shallowRef("");
const result = shallowRef<Result>();
const pending = shallowRef(false);
const failed = shallowRef(false);
let generation = 0;

const percent = computed(() => parseDecimal(extract.value));
const eligible = computed(() =>
  offers.value.length
    ? offers.value.some(({ id, eligible }) => id === portion.value && eligible)
    : parameters.value.can_raise_gravity === true,
);
const valid = computed(
  () => percent.value !== undefined && percent.value >= 0 && percent.value <= 100,
);

function clearResult() {
  generation++;
  result.value = undefined;
  pending.value = false;
  failed.value = false;
}

function clearInput() {
  extract.value = "";
  clearResult();
}

watch(extract, clearResult, { flush: "sync" });
watch(portion, clearInput, { flush: "sync" });
watch(() => props.state.revision, clearInput, { flush: "sync" });
watch(
  [
    () => props.state.batch_id,
    () => props.state.stage,
    () => props.enabled,
    () => hass.value?.user?.id,
  ],
  () => {
    open.value = false;
    portion.value = "";
    clearInput();
  },
  { flush: "sync" },
);
onScopeDispose(clearResult);

function toggle() {
  clearInput();
  open.value = !open.value;
  portion.value = open.value && offers.value.length === 1 ? offers.value[0].id : "";
}

async function calculate() {
  const client = hass.value;
  const fraction = percent.value;
  if (
    !client ||
    !props.enabled ||
    !open.value ||
    !eligible.value ||
    !valid.value ||
    fraction === undefined ||
    pending.value
  )
    return;
  clearResult();
  const attempt = generation;
  pending.value = true;
  try {
    const response = await callBreweryWS(client, {
      type: "brewery/brews/preview_gravity_raise",
      batch_id: props.state.batch_id,
      expected_revision: props.state.revision,
      extract_percent: fraction,
      ...(portion.value ? { portion_id: portion.value } : {}),
    });
    if (generation === attempt) {
      if (response.outcome === "revision_conflict") clearInput();
      result.value = response;
    }
  } catch {
    if (generation === attempt) failed.value = true;
  } finally {
    if (generation === attempt) pending.value = false;
  }
}
</script>

<template>
  <div v-if="offered" ref="surface" class="gravity-raise">
    <ha-button
      type="button"
      appearance="plain"
      :aria-expanded="open"
      :disabled="!enabled"
      @click="toggle"
    >
      {{ i18n.t("brew.gravity_raise.title") }}
    </ha-button>
    <form v-if="open" @submit.prevent="calculate">
      <template v-if="offers.length">
        <ha-radio-group
          v-if="portionControl === 'ready'"
          :label="i18n.t('brew.journal.fields.portion')"
          :value.prop="portion"
          :disabled.prop="!enabled"
          orientation="vertical"
          @change="portion = $event.currentTarget.value"
        >
          <ha-radio-option v-for="offer in offers" :key="offer.id" :value="offer.id">
            {{ offer.label }}
          </ha-radio-option>
        </ha-radio-group>
        <p v-else-if="portionControl === 'error'" role="status">
          {{ i18n.t("ui.states.component_unavailable") }}
        </p>
      </template>
      <DecimalInput
        :value="extract"
        :label="i18n.t('brew.gravity_raise.extract_percent')"
        unit="%"
        :disabled="!enabled || !eligible"
        stack-label
        upgrade-ha-input
        @input="extract = $event"
      />
      <ha-button
        type="button"
        appearance="outlined"
        :disabled="!enabled || !eligible || !valid || pending"
        @click="calculate"
      >
        {{ i18n.t("brew.gravity_raise.calculate") }}
      </ha-button>
      <div role="status">
        <template v-if="result?.outcome === 'calculated'">
          <p>
            {{
              i18n.t("brew.gravity_raise.estimate", {
                dose:
                  result.dose_g < 0.5
                    ? `< ${display.quantity({ value: 1, unit: "g" }) ?? ""}`
                    : (display.quantity({ value: result.dose_g, unit: "g" }, "gravityRaise") ?? ""),
                volume:
                  display.quantity({ value: result.final_volume_l, unit: "l" }, "measurement") ??
                  "",
              })
            }}
          </p>
          <p v-if="result.close_to_target">
            {{ i18n.t("brew.messages.density_correction_close") }}
          </p>
          <p>{{ i18n.t("brew.gravity_raise.model_note") }}</p>
        </template>
        <p v-else-if="failed">{{ i18n.t("ui.catalog.request_failed") }}</p>
        <p v-else-if="result?.outcome === 'revision_conflict'">
          {{ i18n.t("brew.messages.revision_conflict") }}
        </p>
        <p v-else-if="result?.outcome === 'unreachable'">
          {{ i18n.t("brew.gravity_raise.unreachable") }}
        </p>
        <p v-else-if="result?.outcome === 'invalid_extract' || (extract.trim() && !valid)">
          {{ i18n.t("brew.gravity_raise.invalid_extract") }}
        </p>
        <p v-else-if="result?.outcome === 'unavailable' || (portion && !eligible)">
          {{ i18n.t("brew.gravity_raise.unavailable") }}
        </p>
      </div>
    </form>
  </div>
</template>

<style scoped>
form {
  display: grid;
  gap: var(--ha-space-2);
  margin-block: var(--ha-space-2);
}
p {
  margin-block: var(--ha-space-2);
  overflow-wrap: anywhere;
}
</style>
