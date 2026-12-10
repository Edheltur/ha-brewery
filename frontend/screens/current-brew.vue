<script setup lang="ts">
import { ref, shallowRef, watch } from "vue";
import { formatDateTime } from "../date-time-format";
import { breweryWsError, callBreweryWS } from "../websocket/home-assistant";
import type { Commands } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{ autoOpen: boolean }>();
const emit = defineEmits<{ open: [batchId: string, recipeId: string, recipeName: string] }>();
const { hass, i18n } = useRecipeScreenUi();

type ActiveBrew = Commands["brewery/batches/list"]["result"][number] & { startedAt: string };
const brews = shallowRef<ActiveBrew[]>([]);
const loading = ref(true);
const disconnected = ref(false);
const failure = shallowRef<CatalogFailure>();
const reload = ref(0);
let generation = 0;

function open(brew: ActiveBrew) {
  emit("open", brew.batch_id, brew.recipe_id, brew.recipe_name);
}

watch(
  [() => hass.value?.connection, () => Boolean(hass.value), reload],
  ([connection, available], _, onCleanup) => {
    function stop() {
      generation++;
      loading.value = false;
      brews.value = [];
      failure.value = undefined;
    }

    async function start() {
      stop();
      const epoch = generation;
      const client = hass.value;
      if (!client) return;
      disconnected.value = false;
      loading.value = true;
      try {
        const batches = await callBreweryWS(client, { type: "brewery/batches/list" });
        const active: ActiveBrew[] = [];
        for (const batch of batches) {
          if (epoch !== generation) return;
          if (!batch.started) continue;
          const state = await callBreweryWS(client, {
            type: "brewery/brews/get",
            batch_id: batch.batch_id,
          });
          if (epoch !== generation) return;
          if (state.batch_id !== batch.batch_id) throw new Error("Brew identity mismatch");
          if (state.stage !== "completed" && state.stage !== "cancelled") {
            active.push({ ...batch, startedAt: state.started_at });
          }
        }
        if (epoch !== generation) return;
        brews.value = active;
        if (props.autoOpen && active.length === 1) open(active[0]!);
      } catch (error) {
        if (epoch !== generation) return;
        const message = await breweryWsError(client, error);
        if (epoch !== generation) return;
        failure.value = message;
      } finally {
        if (epoch === generation) loading.value = false;
      }
    }

    function disconnect() {
      stop();
      disconnected.value = true;
    }

    onCleanup(() => {
      connection?.removeEventListener("ready", start);
      connection?.removeEventListener("disconnected", disconnect);
      stop();
    });
    if (!available) return;
    connection?.addEventListener("ready", start);
    connection?.addEventListener("disconnected", disconnect);
    if (!connection || connection.connected) void start();
    else disconnect();
  },
  { immediate: true, flush: "sync" },
);
</script>

<template>
  <RecipeScreen
    :title="i18n.t('ui.card.current_brew_title')"
    :pending="loading"
    :failure="failure"
    :requires="brews.length ? ['lists'] : []"
  >
    <template v-if="!loading && !failure && !disconnected">
      <ha-list-base
        v-if="brews.length"
        class="current-brews"
        :aria-label="i18n.t('ui.card.current_brew_title')"
      >
        <ha-list-item-button v-for="brew in brews" :key="brew.batch_id" @click="open(brew)">
          <span slot="headline">{{ brew.recipe_name }}</span>
          <span slot="supporting-text">
            <time v-if="hass" :datetime="brew.startedAt">{{
              formatDateTime(brew.startedAt, hass)
            }}</time>
          </span>
          <span slot="end" aria-hidden="true">›</span>
        </ha-list-item-button>
      </ha-list-base>
      <p v-else>{{ i18n.t("ui.card.no_active_brews") }}</p>
    </template>
    <p v-if="disconnected" role="status">{{ i18n.t("brew.messages.disconnected") }}</p>
    <ha-button appearance="plain" :disabled="loading" @click="reload++">
      {{ i18n.t(failure ? "ui.actions.retry" : "ui.actions.refresh") }}
    </ha-button>
  </RecipeScreen>
</template>

<style scoped>
.current-brews ha-list-item-button::part(headline),
.current-brews ha-list-item-button::part(supporting-text) {
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
