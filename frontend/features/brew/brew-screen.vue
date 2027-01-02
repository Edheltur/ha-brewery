<script setup lang="ts">
import { computed, onScopeDispose, useId, useTemplateRef, watch } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { callBreweryWS } from "../../websocket/home-assistant";
import { provideBrewClock } from "./brew-clock";
import BrewControls from "./brew-controls.vue";
import BrewNoteTrigger from "./brew-note-trigger.vue";
import { provideBrewNoteReading, type createBrewNotePosition } from "./brew-note-reading";
import BrewJournal from "./brew-journal.vue";
import RecipeScreen from "../../shared/components/recipe-screen.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { useBrewState, type BrewRequest } from "./use-brew-state";

const props = defineProps<{
  batchId: string;
  journal: boolean;
  initialState?: BrewState;
  notePosition?: ReturnType<typeof createBrewNotePosition>;
  recipeName?: string;
  canBack: boolean;
}>();
const emit = defineEmits<{
  back: [];
  openJournal: [batchId: string];
  openReport: [reason: "manual" | "finished" | "alreadyCompleted"];
}>();
const { hass, i18n, onlineContext } = useRecipeScreenUi();
const { state, live, loading, failure, accept, refresh } = useBrewState(
  hass,
  props.batchId,
  onlineContext,
  props.initialState,
);
const reading = provideBrewNoteReading(() => state.value, props.notePosition);
const notesId = useId();
const editor = useTemplateRef<{ blocked: boolean }>("editor");
const pending = computed(() => Boolean(editor.value?.blocked));
defineExpose({ pending, state });
let observedActiveBrew = false;
watch(
  [() => state.value?.stage, live, pending],
  ([stage, connected, blocked]) => {
    if (props.journal || !stage || !connected) return;
    if (stage === "completed") {
      if (!blocked) emit("openReport", observedActiveBrew ? "finished" : "alreadyCompleted");
    } else if (stage !== "cancelled") {
      observedActiveBrew = true;
    }
  },
  { immediate: true },
);

provideBrewClock(state, live);

let session = 0;
watch([live, () => hass.value?.connection, () => hass.value?.user?.id], () => session++, {
  flush: "sync",
});
onScopeDispose(() => session++);

async function readSnapshot(isCurrent?: () => boolean) {
  if (!hass.value || !live.value) throw new Error("Brew connection unavailable");
  const epoch = session;
  const snapshot = await callBreweryWS(hass.value, {
    type: "brewery/brews/get",
    batch_id: props.batchId,
  });
  if (epoch !== session || isCurrent?.() === false || !accept(snapshot))
    throw new Error("Brew snapshot superseded");
  return snapshot;
}

async function mutate(request: BrewRequest, isCurrent?: () => boolean) {
  if (!hass.value || !live.value) throw new Error("Brew connection unavailable");
  const epoch = session;
  const result = await callBreweryWS(hass.value, request);
  if (
    request.type === "brewery/brews/apply_hop_refinement" ||
    request.type === "brewery/brews/reset_hop_refinement"
  ) {
    if (epoch !== session || isCurrent?.() === false) throw new Error("Brew request superseded");
  }
  accept(result.state);
  return result;
}
</script>

<template>
  <RecipeScreen
    :title="
      journal
        ? i18n.t('brew.journal.title')
        : canBack
          ? undefined
          : (recipeName ?? i18n.t('brew.title'))
    "
    :adaptive-header="!journal"
    :can-back="canBack"
    :back-disabled="pending"
    :navigation-title="journal ? undefined : (recipeName ?? i18n.t('brew.title'))"
    :retain-content="state !== undefined"
    :initial-pending="loading && !state"
    :scroll-ready="Boolean(state)"
    :pending="loading"
    :failure="failure"
    :requires="journal ? ['expansion', 'dialog'] : ['expansion', 'dialog', 'dropdown']"
    @back="emit('back')"
  >
    <template #navigation-action>
      <BrewNoteTrigger
        v-if="
          !journal &&
          state?.recipe_notes &&
          state.stage !== 'completed' &&
          state.stage !== 'cancelled'
        "
        class="reference-trigger"
        area="reference"
        :controls="notesId"
        :label="i18n.t('ui.recipe_notes.title')"
      />
    </template>
    <template v-if="state">
      <BrewJournal
        v-if="journal"
        ref="editor"
        :state="state"
        :live="live"
        :mutate="mutate"
        :read-snapshot="readSnapshot"
      />
      <BrewControls
        v-else
        ref="editor"
        :state="state"
        :live="live"
        :mutate="mutate"
        :refresh="refresh"
        :read-snapshot="readSnapshot"
        :notes-id="notesId"
        @open-report="emit('openReport', 'manual')"
        @open-journal="emit('openJournal', batchId)"
      />
    </template>
    <template v-if="!live && !loading">
      <p role="status">{{ i18n.t("brew.messages.disconnected") }}</p>
      <ha-button @click="refresh">{{ i18n.t("brew.actions.reload") }}</ha-button>
    </template>
  </RecipeScreen>
</template>

<style scoped>
:where(ha-icon-button).reference-trigger {
  flex: none;
  --ha-icon-button-size: 44px;
}
</style>
