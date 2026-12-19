<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";
import { formatDateTime } from "../date-time-format";
import { breweryWsError } from "../websocket/home-assistant";
import type { ActiveBrewEntry, ActiveBrewEvent } from "../websocket/models.jsonschema";
import BreweryEmptyState from "./brewery-empty-state.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{ autoOpen: boolean; panel?: boolean }>();
const emit = defineEmits<{ open: [batchId: string, recipeId: string, recipeName: string] }>();
const { hass, i18n } = useRecipeScreenUi();

const brews = shallowRef<ActiveBrewEntry[]>([]);
const loading = ref(true);
const read = ref(false);
const disconnected = ref(false);
const failure = shallowRef<CatalogFailure>();
const reload = ref(0);
let generation = 0;
const retryButton = useTemplateRef<HTMLElement>("retryButton");
const emptyState = useTemplateRef<HTMLElement>("emptyState");
const empty = computed(
  () =>
    read.value && !brews.value.length && !loading.value && !failure.value && !disconnected.value,
);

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
      if (unsubscribe) void unsubscribe().catch(() => undefined);
      unsubscribe = undefined;
    }

    async function start() {
      stop();
      const epoch = generation;
      const client = hass.value;
      if (!client || !connection?.connected) {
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
            const button = retryButton.value;
            const root = button?.getRootNode();
            const wasFocused = root instanceof ShadowRoot && root.activeElement === button;
            failure.value = undefined;
            brews.value = active;
            if (wasFocused && active.length === 0) {
              void nextTick(() => {
                if (!root.activeElement && document.activeElement === document.body)
                  emptyState.value
                    ?.querySelector<HTMLElement>(".empty-heading")
                    ?.focus({ preventScroll: true });
              });
            }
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
      failure.value = undefined;
    }

    onCleanup(() => {
      connection?.removeEventListener("ready", start);
      connection?.removeEventListener("disconnected", disconnect);
      stop();
    });
    if (!available) {
      disconnect();
      return;
    }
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
    :title="empty && panel ? undefined : i18n.t('ui.card.current_brew_title')"
    :pending="loading"
    :initial-pending="loading && !read && !failure"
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
      <div v-else-if="empty" ref="emptyState">
        <BreweryEmptyState
          :panel="panel"
          :section="!panel"
          icon="mdi:pot-steam-outline"
          :heading="i18n.t('ui.card.no_active_brews')"
          :description="i18n.t('ui.card.no_active_brews_description')"
        />
      </div>
    </template>
    <p v-if="disconnected || (failure && brews.length)" role="status">
      <span v-if="disconnected">{{ i18n.t("brew.messages.disconnected") }}</span>
      <template v-if="brews.length"> {{ i18n.t("ui.catalog.list_stale") }} </template>
    </p>
    <ha-button
      v-if="failure && !disconnected"
      ref="retryButton"
      appearance="plain"
      :aria-disabled="loading"
      @click="!loading && reload++"
    >
      {{ i18n.t("ui.actions.retry") }}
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
