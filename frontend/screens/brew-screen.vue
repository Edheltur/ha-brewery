<script setup lang="ts">
import { computed, useTemplateRef, watch } from "vue";
import { callBreweryWS } from "../websocket/home-assistant";
import { provideBrewClock } from "./brew-clock";
import BrewControls from "./brew-controls.vue";
import BrewJournal from "./brew-journal.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import { useBrewState, type BrewRequest } from "./use-brew-state";

const props = defineProps<{
  batchId: string;
  journal: boolean;
  recipeName?: string;
  canBack: boolean;
}>();
const emit = defineEmits<{
  back: [];
  openJournal: [batchId: string];
  openReport: [reason: "manual" | "finished" | "alreadyCompleted"];
}>();
const { hass, i18n } = useRecipeScreenUi();
const { state, live, loading, failure, accept, refresh } = useBrewState(hass, props.batchId);
const editor = useTemplateRef<{ blocked: boolean }>("editor");
const pending = computed(() => Boolean(editor.value?.blocked));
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

provideBrewClock(state, live);

async function readSnapshot() {
  if (!hass.value || !live.value) throw new Error("Brew connection unavailable");
  const snapshot = await callBreweryWS(hass.value, {
    type: "brewery/brews/get",
    batch_id: props.batchId,
  });
  accept(snapshot);
  return snapshot;
}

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
    :requires="journal ? ['expansion', 'dialog'] : ['dialog', 'dropdown']"
    @back="emit('back')"
  >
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
      >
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
