import { onScopeDispose, ref, shallowRef } from "vue";
import { confirmDeletion } from "../ha-confirm-deletion";
import { useHaComponents } from "../ha-components";
import { breweryWsError, wsErrorCode, type HomeAssistant } from "../websocket/home-assistant";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

export const deleteIcon =
  "M19,4H15.5L14.5,3H9.5L8.5,4H5V6H19M6,19A2,2 0 0,0 8,21H16A2,2 0 0,0 18,19V7H6V19Z";

export function useDeletion(options: {
  kind: "recipe" | "batch";
  available: () => boolean;
  busy: () => boolean;
  refresh: (client: HomeAssistant) => Promise<void>;
  leave: (uncertain?: boolean) => void;
}) {
  const { hass, i18n } = useRecipeScreenUi();
  const lifetime = new AbortController();
  onScopeDispose(() => lifetime.abort());
  const pending = ref(false);
  const confirming = ref(false);
  const failure = shallowRef<CatalogFailure>();
  const uncertain = ref(false);
  const { state: components } = useHaComponents(
    () => (options.available() && hass.value?.user?.is_admin ? ["dialog"] : []),
    () => hass.value,
  );
  const missing = `${options.kind}_not_found`;

  async function run(client: HomeAssistant, remove: (client: HomeAssistant) => Promise<null>) {
    pending.value = true;
    failure.value = undefined;
    uncertain.value = false;
    try {
      await remove(client);
      if (!lifetime.signal.aborted) options.leave();
    } catch (error) {
      if (lifetime.signal.aborted) return;
      const code = wsErrorCode(error);
      if (code === missing) {
        options.leave();
        return;
      }

      if (code === "recipe_in_use" || code === "batch_started" || code === "unauthorized") {
        failure.value = { message: i18n.value.t(`ui.deletion.${code}`), path: undefined };
        if (code !== "batch_started") return;
      } else if (code === "revision_conflict" || code === "planning_conflict") {
        failure.value = { message: i18n.value.t("ui.deletion.conflict"), path: undefined };
      } else if (
        code === "unknown_error" ||
        code === "invalid_format" ||
        code === "catalog_unavailable" ||
        code === "planning_unavailable" ||
        code === "invalid_planning_field" ||
        code === "invalid_planning"
      ) {
        failure.value = await breweryWsError(client, error);
        return;
      } else {
        uncertain.value = true;
      }

      try {
        await options.refresh(client);
      } catch (readError) {
        if (lifetime.signal.aborted) return;
        if (wsErrorCode(readError) === missing) options.leave(uncertain.value);
      }
    } finally {
      pending.value = false;
    }
  }

  function ask(
    event: MouseEvent,
    text: string | undefined,
    remove: (client: HomeAssistant) => Promise<null>,
  ) {
    const trigger = event.currentTarget;
    if (
      !(trigger instanceof HTMLElement) ||
      !options.available() ||
      options.busy() ||
      pending.value ||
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
        if (client?.user?.is_admin && options.available() && !options.busy() && !pending.value)
          void run(client, remove);
      },
      closed: () => {
        confirming.value = false;
        if (trigger.isConnected && !pending.value) trigger.focus();
      },
    });
  }

  return { ask, components, confirming, failure, pending, uncertain };
}
