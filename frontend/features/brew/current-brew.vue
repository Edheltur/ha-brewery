<script lang="ts">
// Lovelace can replace a card while its subscription acknowledgement is still in flight.
const closingActiveLists = new WeakMap<object, Promise<void>>();
</script>

<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue";
import { formatDateTime } from "../../shared/formatting/date-time-format";
import { breweryWsError } from "../../websocket/home-assistant";
import type { ActiveBrewEntry, ActiveBrewEvent } from "../../websocket/models.jsonschema";
import BreweryEmptyState from "../../shared/components/brewery-empty-state.vue";
import RecipeScreen from "../../shared/components/recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{ autoOpen: boolean; panel?: boolean }>();
const emit = defineEmits<{ open: [batchId: string, recipeId: string, recipeName: string] }>();
const { opening, canBrew, hass, i18n, onlineContext } = useRecipeScreenUi();

const brews = shallowRef<ActiveBrewEntry[]>([]);
const loading = ref(true);
const read = ref(false);
const disconnected = ref(false);
const failure = shallowRef<CatalogFailure>();
const reload = ref(0);
let generation = 0;
const selection = useTemplateRef<HTMLElement>("selection");
const empty = computed(
  () =>
    read.value && !brews.value.length && !loading.value && !failure.value && !disconnected.value,
);

function open(brew: ActiveBrewEntry) {
  emit("open", brew.batch_id, brew.recipe_id, brew.recipe_name);
}

watch(
  [() => hass.value?.connection, onlineContext, reload],
  ([connection, available], _, onCleanup) => {
    let running = false;
    let subscription: Promise<() => Promise<void>> | undefined;

    function stop() {
      generation++;
      loading.value = false;
      running = false;
      const previous = subscription;
      subscription = undefined;
      if (!previous || !connection) return;
      const closed = previous.then((close) => close()).catch(() => undefined);
      if (!connection.connected) return;
      const closing = Promise.all([closingActiveLists.get(connection), closed]).then(() => {
        if (closingActiveLists.get(connection) === closing) closingActiveLists.delete(connection);
      });
      closingActiveLists.set(connection, closing);
    }

    async function start() {
      if (running) return;
      const epoch = ++generation;
      const client = hass.value;
      if (!client || !connection?.connected) {
        disconnected.value = true;
        return;
      }
      running = true;
      disconnected.value = false;
      loading.value = true;
      try {
        const closing = closingActiveLists.get(connection);
        if (closing) await closing;
        if (epoch !== generation) return;
        subscription = connection.subscribeMessage<ActiveBrewEvent>(
          ({ brews: active }) => {
            if (epoch !== generation) return;
            loading.value = false;
            if (active === null) {
              failure.value = {};
              return;
            }
            const firstRead = !read.value;
            const wasEmpty = read.value && brews.value.length === 0;
            failure.value = undefined;
            brews.value = active;
            read.value = true;
            if (((firstRead && props.autoOpen) || wasEmpty) && active.length === 1)
              open(active[0]!);
          },
          { type: "brewery/brews/subscribe_active" },
          { resubscribe: false },
        );
        await subscription;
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
const focusSources = [brews, failure, disconnected] as const;
let savedFocus: { root: ShadowRoot; control: HTMLElement; neighbors: HTMLElement[] } | undefined;

watch(focusSources, () => {
  savedFocus = undefined;
  const root = selection.value?.getRootNode();
  if (!(root instanceof ShadowRoot)) return;
  const control = root.activeElement;
  if (!(control instanceof HTMLElement) || !selection.value?.contains(control)) return;
  const rows = [...selection.value.querySelectorAll<HTMLElement>("ha-list-item-button")];
  const index = rows.indexOf(control);
  if (index < 0 && !control.matches(".current-retry, .empty-heading, h2[tabindex]")) return;
  savedFocus = {
    root,
    control,
    neighbors: index < 0 ? [] : [...rows.slice(index + 1), ...rows.slice(0, index).reverse()],
  };
});

let cancelRestore: (() => void) | undefined;
onScopeDispose(() => cancelRestore?.());

watch(
  focusSources,
  async () => {
    const saved = savedFocus;
    savedFocus = undefined;
    if (!saved || saved.root.activeElement) return;
    const { root, control, neighbors } = saved;
    const candidates = [control, ...neighbors];
    const host = selection.value;
    if (!host?.isConnected) return;
    cancelRestore?.();
    const document = host.ownerDocument;
    const lifetime = new AbortController();
    const observer = new MutationObserver(restore);

    function cancel() {
      lifetime.abort();
      observer.disconnect();
      cancelRestore = undefined;
    }

    function restore() {
      if (lifetime.signal.aborted) return;
      if (!host?.isConnected || root.activeElement || document.activeElement !== document.body) {
        cancel();
        return;
      }
      const target =
        candidates.find((candidate) => host.contains(candidate)) ??
        host.querySelector<HTMLElement>(".empty-heading") ??
        host.querySelector<HTMLElement>("h2");
      if (!target) {
        observer.observe(host, { childList: true, subtree: true });
        return;
      }
      cancel();
      target.focus({ preventScroll: true });
    }

    cancelRestore = cancel;
    document.addEventListener("focusin", cancel, { capture: true, signal: lifetime.signal });
    const target = candidates.find((candidate) => host.contains(candidate));
    if (target && "updateComplete" in target) await target.updateComplete;
    restore();
  },
  { flush: "post" },
);
</script>

<template>
  <div ref="selection">
    <RecipeScreen
      :title="empty && panel ? undefined : i18n.t('ui.card.current_brew_title')"
      :center-content="panel && empty"
      focusable-title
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
            <ha-spinner
              v-if="opening?.name === 'brew' && opening.id === brew.batch_id"
              slot="end"
              aria-hidden="true"
            />
            <ha-icon v-else slot="end" icon="mdi:chevron-right" aria-hidden="true" />
          </ha-list-item-button>
        </ha-list-base>
        <BreweryEmptyState
          v-else-if="empty"
          class="current-empty"
          :section="!panel"
          icon="mdi:pot-steam-outline"
          :heading="i18n.t('ui.card.no_active_brews')"
          :description="canBrew ? i18n.t('ui.card.no_active_brews_description') : undefined"
        />
      </template>
      <p v-if="disconnected || (failure && brews.length)" role="status">
        <span v-if="disconnected">{{ i18n.t("brew.messages.disconnected") }}</span>
        <template v-if="brews.length"> {{ i18n.t("ui.catalog.list_stale") }} </template>
      </p>
      <ha-button
        v-if="failure && !disconnected"
        class="current-retry"
        appearance="plain"
        :aria-disabled="loading"
        @click="!loading && reload++"
      >
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
    </RecipeScreen>
  </div>
</template>

<style scoped>
ha-spinner[slot="end"] {
  --ha-spinner-size: 24px;
  flex: none;
}
.current-empty {
  flex: 1;
}
.current-brews ha-icon[slot="end"] {
  color: var(--secondary-text-color);
  --mdc-icon-size: 24px;
  flex: none;
}
.current-brews ha-list-item-button::part(headline),
.current-brews ha-list-item-button::part(supporting-text) {
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
