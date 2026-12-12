<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from "vue";
import type { RecipeCreation } from "../card-navigation";
import { callBreweryWS } from "../websocket/home-assistant";
import BrewControls from "./brew-controls.vue";
import BrewJournal from "./brew-journal.vue";
import RecipeExportActions from "./recipe-export-actions.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import { useBrewState, type BrewRequest } from "./use-brew-state";

const props = defineProps<{
  batchId: string;
  journal: boolean;
  recipeName?: string;
  canBack: boolean;
  recipeCreation: RecipeCreation;
}>();
const emit = defineEmits<{
  back: [];
  openJournal: [batchId: string];
  openReport: [reason: "manual" | "finished" | "alreadyCompleted"];
}>();
const { hass, i18n } = useRecipeScreenUi();
const { state, live, loading, failure, accept, refresh } = useBrewState(hass, props.batchId);
const editor = useTemplateRef<{ blocked: boolean }>("editor");
const exportPending = ref(false);
const pending = computed(() => Boolean(editor.value?.blocked || exportPending.value));
defineExpose({ pending });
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

const elapsed = ref<number>();
watch(
  [state, live],
  ([snapshot, connected], _, onCleanup) => {
    const stage = snapshot?.journal.at(-1);
    elapsed.value = stage?.duration_seconds ?? undefined;
    if (!connected || stage?.duration_seconds == null) return;
    const seconds = stage.duration_seconds;
    const received = performance.now();
    const timer = setInterval(() => {
      elapsed.value = seconds + (performance.now() - received) / 1000;
    }, 1000);
    onCleanup(() => clearInterval(timer));
  },
  { immediate: true },
);

async function mutate(request: BrewRequest) {
  if (!hass.value || !live.value) throw new Error("Brew connection unavailable");
  const result = await callBreweryWS(hass.value, request);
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
    :can-back="canBack"
    :back-disabled="pending"
    :back-label="
      journal ? i18n.t('brew.actions.back') : (recipeName ?? i18n.t('brew.actions.back'))
    "
    :pending="loading"
    :failure="failure"
    :requires="journal ? ['expansion', 'dialog'] : ['dialog']"
    @back="emit('back')"
  >
    <template v-if="state">
      <BrewJournal
        v-if="journal"
        ref="editor"
        :state="state"
        :live="live"
        :elapsed="elapsed"
        :mutate="mutate"
      />
      <BrewControls
        v-else
        ref="editor"
        :state="state"
        :live="live"
        :elapsed="elapsed"
        :mutate="mutate"
        :external-pending="exportPending"
        :refresh="refresh"
      >
        <RecipeExportActions
          source="batch"
          :id="batchId"
          :creation="recipeCreation"
          :completed="state.stage === 'completed'"
          :disabled="!live || editor?.blocked"
          @pending="exportPending = $event"
        />
        <ha-button
          v-if="live"
          appearance="plain"
          :disabled="pending"
          @click="emit('openReport', 'manual')"
        >
          {{ i18n.t("brew.report.title") }}
        </ha-button>
        <ha-button appearance="plain" :disabled="pending" @click="emit('openJournal', batchId)">
          {{ i18n.t("brew.journal.title") }}
        </ha-button>
      </BrewControls>
    </template>
    <template v-if="!live && !loading">
      <p role="status">{{ i18n.t("brew.messages.disconnected") }}</p>
      <ha-button @click="refresh">{{ i18n.t("brew.actions.reload") }}</ha-button>
    </template>
  </RecipeScreen>
</template>
