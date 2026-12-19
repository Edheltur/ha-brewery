import { useStore } from "@nanostores/vue";
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from "vue";
import type { CardDeletion } from "../card-navigation";
import { confirmDeletion, restoreDeletionFocus } from "../ha-confirm-deletion";
import { useHaComponents } from "../ha-components";
import { breweryWsError, wsErrorCode, type HomeAssistant } from "../websocket/home-assistant";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

export const deleteIcon =
  "M19,4H15.5L14.5,3H9.5L8.5,4H5V6H19M6,19A2,2 0 0,0 8,21H16A2,2 0 0,0 18,19V7H6V19Z";

export function useDeletion(options: {
  kind: "recipe" | "batch";
  operation: CardDeletion;
  available: () => boolean;
  busy: () => boolean;
  refresh: (client: HomeAssistant, stillCurrent: () => boolean) => Promise<void | false>;
  leave: (uncertain?: boolean) => void;
}) {
  const { hass, i18n, onlineContext } = useRecipeScreenUi();
  const lifetime = new AbortController();
  onScopeDispose(() => lifetime.abort());
  const { operation } = options;
  const outcomes = useStore(operation.state);
  const outcome = computed(() =>
    operation.key === undefined ? undefined : outcomes.value[operation.key],
  );
  const pending = computed(
    () => outcome.value !== undefined && outcome.value.phase !== "uncertain",
  );
  const uncertain = computed(() => outcome.value?.phase === "uncertain");
  const confirming = ref(false);
  const failure = shallowRef<CatalogFailure>();
  const { state: components } = useHaComponents(
    () => (options.available() && hass.value?.user?.is_admin ? ["dialog"] : []),
    () => hass.value,
  );
  const missing = `${options.kind}_not_found`;

  function leave() {
    if (lifetime.signal.aborted || !operation.isCurrent()) return;
    const unconfirmed = uncertain.value;
    operation.set();
    options.leave(unconfirmed);
  }

  async function run(client: HomeAssistant, remove: (client: HomeAssistant) => Promise<null>) {
    operation.set({ phase: "pending" });
    failure.value = undefined;
    try {
      await remove(client);
      operation.set({ phase: "deleted" });
    } catch (error) {
      operation.set({ phase: "failed", error });
    }
  }

  const verification = shallowRef<{ ready: boolean }>({ ready: false });
  watch(
    [onlineContext, () => hass.value?.connection],
    ([enabled, connection], _, onCleanup) => {
      let connected = false;
      const ready = () => {
        if (connected) return;
        connected = true;
        verification.value = { ready: true };
      };
      const disconnected = () => {
        connected = false;
        verification.value = { ready: false };
      };
      if (!enabled) {
        disconnected();
        return;
      }
      connection?.addEventListener("ready", ready);
      connection?.addEventListener("disconnected", disconnected);
      onCleanup(() => {
        connection?.removeEventListener("ready", ready);
        connection?.removeEventListener("disconnected", disconnected);
      });
      if (connection?.connected === false) disconnected();
      else ready();
    },
    { immediate: true, flush: "sync" },
  );

  watch(
    [outcome, verification],
    async ([result, connection], _, onCleanup) => {
      const client = hass.value;
      if (
        !onlineContext.value ||
        !client ||
        !result ||
        result.phase === "pending" ||
        result.phase === "uncertain" ||
        (result.phase === "failed" && !connection.ready)
      )
        return;
      let active = true;
      onCleanup(() => {
        active = false;
      });
      const stillCurrent = () =>
        active &&
        verification.value === connection &&
        outcome.value === result &&
        operation.isCurrent();
      await nextTick();
      if (!stillCurrent()) return;
      if (result.phase === "deleted") {
        leave();
        return;
      }
      if (result.phase !== "failed") return;

      const code = wsErrorCode(result.error);
      if (code === missing) {
        leave();
        return;
      }

      let reload = !options.available();
      let unknown = false;
      if (code === "recipe_in_use" || code === "batch_started" || code === "unauthorized") {
        failure.value = { message: i18n.value.t(`ui.deletion.${code}`), path: undefined };
        reload ||= code === "batch_started";
      } else if (code === "revision_conflict" || code === "planning_conflict") {
        failure.value = { message: i18n.value.t("ui.deletion.conflict"), path: undefined };
        reload = true;
      } else if (
        code === "unknown_error" ||
        code === "invalid_format" ||
        code === "catalog_unavailable" ||
        code === "planning_unavailable" ||
        code === "invalid_planning_field" ||
        code === "invalid_planning"
      ) {
        const message = await breweryWsError(client, result.error);
        if (!stillCurrent()) return;
        failure.value = message;
      } else {
        unknown = true;
        reload = true;
      }

      if (reload) {
        try {
          if ((await options.refresh(client, stillCurrent)) === false) return;
        } catch (readError) {
          if (!stillCurrent()) return;
          if (wsErrorCode(readError) === missing) {
            operation.set();
            options.leave(unknown);
            return;
          }
        }
      }
      if (stillCurrent()) operation.set(unknown ? { phase: "uncertain" } : undefined);
    },
    { immediate: true },
  );

  function ask(
    event: MouseEvent | HTMLElement,
    text: string | undefined,
    remove: (client: HomeAssistant) => Promise<null>,
  ) {
    const trigger = event instanceof HTMLElement ? event : event.currentTarget;
    if (
      !onlineContext.value ||
      !(trigger instanceof HTMLElement) ||
      !options.available() ||
      options.busy() ||
      pending.value ||
      operation.blocked() ||
      confirming.value ||
      !hass.value?.user?.is_admin ||
      components.value !== "ready"
    )
      return;

    const { t } = i18n.value;
    const title = t(`ui.deletion.${options.kind}`);
    const cancel = t("ui.actions.cancel");
    const confirm = t("ui.deletion.delete");
    if (!text || !title || !cancel || !confirm) return;
    confirming.value = true;
    confirmDeletion(trigger, {
      title,
      text,
      cancel,
      confirm,
      signal: lifetime.signal,
      accept: () => {
        const client = hass.value;
        if (
          onlineContext.value &&
          operation.isCurrent() &&
          client?.user?.is_admin &&
          options.available() &&
          !options.busy() &&
          !operation.blocked() &&
          !pending.value
        )
          void run(client, remove);
      },
      closed: async () => {
        confirming.value = false;
        await nextTick();
        await restoreDeletionFocus(
          trigger,
          () =>
            !lifetime.signal.aborted &&
            operation.isCurrent() &&
            !pending.value &&
            !confirming.value,
        );
      },
    });
  }

  return { ask, components, confirming, failure, pending, uncertain, leave };
}
