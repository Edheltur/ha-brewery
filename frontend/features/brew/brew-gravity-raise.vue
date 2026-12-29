<script setup lang="ts">
import { computed, onScopeDispose, shallowRef, useId, useTemplateRef, watch } from "vue";
import ExpandableSection from "../../shared/components/expandable-section.vue";
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import BrewActionRow from "./brew-action-row.vue";
import DecimalInput from "../../shared/forms/decimal-input.vue";
import { useHaComponents } from "../../shared/ha/ha-components";
import { parseDecimal } from "../../shared/forms/form-values";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { callBreweryWS } from "../../websocket/home-assistant";
import type { BrewState, Commands } from "../../websocket/models.jsonschema";
import { brewDisplay } from "./brew-display";

type Action = Extract<BrewState["commands"][number], { kind: "action" }>;
const props = defineProps<{
  state: BrewState;
  enabled: boolean;
  parameters: Action["parameters"];
}>();
const id = useId();
const region = `gravity-raise-${id}`;
const { hass, i18n, formatting } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, formatting.value, props.state.time_zone));
const offers = computed(() => {
  const values = props.parameters.portion_offers;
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
    props.parameters.can_raise_gravity === true || offers.value.some(({ eligible }) => eligible),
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
useHaComponents(
  () => (open.value ? ["textInputs"] : []),
  () => hass.value,
  () => surface.value,
);
const extract = shallowRef("");
const result = shallowRef<Result>();
const pending = shallowRef(false);
const failed = shallowRef(false);
const showPending = useDelayedPending(() => pending.value);
let generation = 0;

const percent = computed(() => parseDecimal(extract.value));
const eligible = computed(() =>
  offers.value.length
    ? offers.value.some(({ id, eligible }) => id === portion.value && eligible)
    : props.parameters.can_raise_gravity === true,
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
watch([() => props.state.revision, () => props.parameters], clearInput, { flush: "sync" });
function close() {
  open.value = false;
  portion.value = "";
  clearInput();
}
watch(
  () => hass.value?.connection,
  (connection, _, cleanup) => {
    close();
    connection?.addEventListener("disconnected", close);
    cleanup(() => connection?.removeEventListener("disconnected", close));
  },
  { immediate: true, flush: "sync" },
);
watch(
  [
    () => props.state.batch_id,
    () => props.state.stage,
    () => props.state.stage_started_at,
    offered,
    () => props.enabled,
    () => hass.value?.user?.id,
  ],
  close,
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
    <BrewActionRow
      :id="region + '-trigger'"
      :label="i18n.t('brew.gravity_raise.title')"
      icon="mdi:flask-plus-outline"
      :details="[]"
      :sparge="false"
      can-brew
      :disabled="!enabled"
      :pending="false"
      :indicator="false"
      :expanded="open"
      :controls="region"
      @activate="toggle"
    />
    <div :id="region">
      <ExpandableSection :open="open" animate>
        <form @submit.prevent="calculate">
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
            class="brewery-button-wrap"
            appearance="outlined"
            :disabled="!enabled || !eligible || !valid || pending"
            :aria-busy="pending"
            @click="calculate"
          >
            <ha-spinner v-if="showPending" slot="start" />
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
                        : (display.quantity({ value: result.dose_g, unit: "g" }, "gravityRaise") ??
                          ""),
                    volume:
                      display.quantity(
                        { value: result.final_volume_l, unit: "l" },
                        "measurement",
                      ) ?? "",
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
      </ExpandableSection>
    </div>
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
