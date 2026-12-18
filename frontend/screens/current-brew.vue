<script setup lang="ts">
import { ref, shallowRef, watch } from "vue";
import { formatDateTime } from "../date-time-format";
import { breweryWsError } from "../websocket/home-assistant";
import type { ActiveBrewEntry, ActiveBrewEvent } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{ autoOpen: boolean }>();
const emit = defineEmits<{ open: [batchId: string, recipeId: string, recipeName: string] }>();
const { hass, i18n } = useRecipeScreenUi();

const brews = shallowRef<ActiveBrewEntry[]>([]);
const loading = ref(true);
const read = ref(false);
const disconnected = ref(false);
const failure = shallowRef<CatalogFailure>();
const reload = ref(0);
let generation = 0;

function open(brew: ActiveBrewEntry) {
  emit("open", brew.batch_id, brew.recipe_id, brew.recipe_name);
}

watch(
  [() => hass.value?.connection, () => Boolean(hass.value), reload],
  ([connection, available], _, onCleanup) => {
    let unsubscribe: (() => Promise<void>) | undefined;

    function stop() {
      generation++;
      loading.value = false;
      failure.value = undefined;
      if (unsubscribe) void unsubscribe().catch(() => undefined);
      unsubscribe = undefined;
    }

    async function start() {
      stop();
      const epoch = generation;
      const client = hass.value;
      if (!client || !connection) {
        disconnected.value = true;
        return;
      }
      disconnected.value = false;
      loading.value = true;
      try {
        const close = await connection.subscribeMessage<ActiveBrewEvent>(
          ({ brews: active }) => {
            if (epoch !== generation) return;
            loading.value = false;
            if (active === null) {
              failure.value = {};
              return;
            }
            failure.value = undefined;
            brews.value = active;
            read.value = true;
            if (props.autoOpen && active.length === 1) open(active[0]!);
          },
          { type: "brewery/brews/subscribe_active" },
          { resubscribe: false },
        );
        if (epoch === generation) unsubscribe = close;
        else void close().catch(() => undefined);
      } catch (error) {
        if (epoch !== generation) return;
        const message = await breweryWsError(client, error);
        if (epoch !== generation) return;
        failure.value = message;
        loading.value = false;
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
    if (connection?.connected) void start();
    else disconnect();
  },
  { immediate: true, flush: "sync" },
);
</script>

<template>
  <RecipeScreen
    :title="i18n.t('ui.card.current_brew_title')"
    :pending="loading"
    :initial-pending="loading && !read"
    :scroll-ready="read"
    :retain-content="read"
    :failure="failure"
    :requires="brews.length ? ['lists'] : []"
  >
    <template v-if="read">
      <ha-list-base
        v-if="brews.length"
        class="current-brews"
        :aria-label="i18n.t('ui.card.current_brew_title')"
      >
        <ha-list-item-button
          v-for="brew in brews"
          :key="brew.batch_id"
          :aria-disabled="loading || disconnected || Boolean(failure)"
          @click="!loading && !disconnected && !failure && open(brew)"
        >
          <span slot="headline">{{ brew.recipe_name }}</span>
          <span slot="supporting-text">
            <time v-if="hass" :datetime="brew.started_at">{{
              formatDateTime(brew.started_at, hass)
            }}</time>
          </span>
          <span slot="end" aria-hidden="true">›</span>
        </ha-list-item-button>
      </ha-list-base>
      <p v-else-if="!loading && !failure && !disconnected">
        {{ i18n.t("ui.card.no_active_brews") }}
      </p>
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
