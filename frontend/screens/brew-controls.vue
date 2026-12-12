<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormValues } from "../forms/models.jsonschema";
import { breweryWsError } from "../websocket/home-assistant";
import type { BrewState } from "../websocket/models.jsonschema";
import { brewDisplay, isTemperedVolume, type BrewAction, type BrewCommand } from "./brew-display";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import type { BrewMutation, BrewRequest } from "./use-brew-state";

const props = defineProps<{
  state: BrewState;
  live: boolean;
  elapsed?: number;
  mutate: (request: BrewRequest) => Promise<BrewMutation>;
}>();
const { hass, i18n } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, hass.value!, props.state.time_zone));
const pending = ref(false);
const draft = shallowRef<{ stage: string; revision: number; action: BrewAction }>();
const confirmation = shallowRef<{
  stage: string;
  revision: number;
  name: string;
  skipped: string[];
}>();
const failure = shallowRef<{ message?: string; path?: string }>();
const blocked = computed(() => pending.value || Boolean(draft.value || confirmation.value));
defineExpose({ blocked });

function title(command: BrewCommand) {
  let amount: string | undefined;
  if (command.kind === "action") {
    const portion = command.parameters.volume;
    if (portion && typeof portion === "object" && "volume" in portion)
      amount = display.value.quantity(portion.volume, "spargeRemainder");
  }
  return display.value.command(props.state.stage, command.name, amount);
}

async function execute(name: string, revision: number, values?: FormValues, confirming = false) {
  if (pending.value || !props.live) return;
  pending.value = true;
  failure.value = undefined;
  try {
    const result = await props.mutate({
      type: "brewery/brews/execute",
      batch_id: props.state.batch_id,
      expected_revision: revision,
      action: name,
      ...(values === undefined ? {} : { values }),
      ...(confirming ? { confirm_skips: true } : {}),
    });
    if (result.outcome === "confirmation_required") {
      confirmation.value = {
        stage: result.state.stage,
        revision,
        name,
        skipped: result.skipped_actions,
      };
    } else {
      confirmation.value = undefined;
      if (result.outcome === "applied") draft.value = undefined;
      else failure.value = { message: i18n.value.t("brew.messages.revision_conflict") };
    }
  } catch (error) {
    failure.value = await breweryWsError(hass.value, error);
  } finally {
    pending.value = false;
  }
}

function choose(command: BrewCommand) {
  if (blocked.value || !props.live) return;
  failure.value = undefined;
  if (command.kind === "action" && command.form.schema.length) {
    draft.value = { stage: props.state.stage, revision: props.state.revision, action: command };
  } else void execute(command.name, props.state.revision);
}
</script>

<template>
  <h3>{{ display.stage(state.stage) }}</h3>
  <p><time :datetime="state.stage_started_at">{{ display.time(state.stage_started_at) }}</time></p>
  <p v-if="elapsed !== undefined">
    {{ i18n.t("brew.fields.elapsed_duration") }} · {{ display.duration(elapsed) }}
  </p>
  <div v-if="state.sparge">
    <p>
      {{
        i18n.t("brew.messages.sparge_progress", {
          actual: display.volumeAtReference(state.sparge.added_l, "calculatedWater") ?? "",
          planned: display.volumeAtReference(state.sparge.planned_l, "calculatedWater") ?? "",
        })
      }}
    </p>
    <progress
      v-if="state.sparge.planned_l > 0"
      :aria-label="i18n.t('brew.fields.progress')"
      :max="state.sparge.planned_l"
      :value="state.sparge.added_l"
    />
  </div>
  <p v-if="state.transferred_l !== null">
    {{ i18n.t("brew.fields.total_transfer_volume") }} ·
    {{ display.volumeAtReference(state.transferred_l) }}
  </p>
  <p v-if="state.residual_l !== null">
    {{ i18n.t("brew.fields.residual_volume") }} · {{ display.volumeAtReference(state.residual_l) }}
  </p>

  <template v-if="draft && hass">
    <h4>{{ display.command(draft.stage, draft.action.name) }}</h4>
    <BreweryForm
      :definition="draft.action.form"
      :hass="hass"
      :i18n="i18n"
      :pending="pending"
      :confirm-disabled="!live || draft.revision !== state.revision"
      @confirm="(values) => draft && execute(draft.action.name, draft.revision, values)"
      @cancel="
        draft = undefined;
        failure = undefined;
      "
    />
    <p v-if="draft.revision !== state.revision" role="status">
      {{ i18n.t("brew.messages.revision_conflict") }}
    </p>
  </template>
  <section v-else-if="confirmation" class="command">
    <h4>{{ i18n.t("process.stage_exit.title") }}</h4>
    <p>{{ i18n.t("process.stage_exit.warning") }}</p>
    <ul>
      <li v-for="name in confirmation.skipped" :key="name">
        {{ display.command(confirmation.stage, name) }}
      </li>
    </ul>
    <ha-button :disabled="pending" @click="confirmation = undefined">{{
      i18n.t("ui.actions.cancel")
    }}</ha-button>
    <ha-button
      :disabled="pending || !live || state.revision !== confirmation.revision"
      @click="confirmation && execute(confirmation.name, confirmation.revision, undefined, true)"
      >{{ i18n.t("process.stage_exit.confirm") }}</ha-button
    >
    <p v-if="state.revision !== confirmation.revision" role="status">
      {{ i18n.t("brew.messages.revision_conflict") }}
    </p>
  </section>
  <div v-else class="commands">
    <div v-for="command in state.commands" :key="command.name" class="command">
      <ha-button
        v-if="hass?.user?.is_admin"
        :disabled="
          pending || !live || (command.kind === 'transition' && !!command.blocking_actions?.length)
        "
        @click="choose(command)"
      >
        {{ title(command) }}
      </ha-button>
      <template v-if="command.kind === 'action'">
        <p v-for="({ key, args }, index) in command.hints" :key="index">
          {{ display.hint(key, args) }}
        </p>
        <p
          v-if="
            command.action_type === 'top_up_water' &&
            isTemperedVolume(command.parameters.recommended_top_up_volume)
          "
        >
          {{
            i18n.t("brew.messages.recommended_top_up", {
              amount:
                display.temperedVolume(
                  command.parameters.recommended_top_up_volume,
                  "calculatedWater",
                ) ?? "",
            })
          }}
        </p>
        <p v-if="typeof command.parameters.density_unavailable === 'string'" role="status">
          {{ i18n.translateOptional(`ui.density.${command.parameters.density_unavailable}`) }}
        </p>
        <p v-for="(row, index) in command.timing" :key="index">
          <span v-if="display.timing(command, row)">{{ display.timing(command, row) }} · </span>
          <time v-if="row.due_at" :datetime="row.due_at">{{ display.time(row.due_at) }}</time>
          <span v-else-if="!row.timing">{{ i18n.t("process.timing.unscheduled") }}</span>
        </p>
      </template>
    </div>
  </div>
  <ha-alert v-if="failure" alert-type="error" role="alert">
    {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
  </ha-alert>
</template>

<style scoped>
.commands {
  display: grid;
  gap: 0.5rem;
  margin-block: 1rem;
}
.command {
  min-width: 0;
}
.command p {
  margin: 0.25rem 0;
}
progress {
  width: 100%;
}
</style>
