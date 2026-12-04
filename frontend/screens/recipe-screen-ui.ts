import { computed } from "vue";
import type { HomeAssistant } from "../brewery-card";
import { useHaComponents } from "../ha-components";
import { useI18n } from "../localization";
import type { catalogError } from "../recipe-catalog-api";

export type CatalogFailure = Awaited<ReturnType<typeof catalogError>>;
export type RecipeScreenUi = ReturnType<typeof useRecipeScreenUi>;

export function useRecipeScreenUi(hass: () => HomeAssistant | undefined) {
  const i18n = useI18n(() => hass()?.language);
  const t: typeof i18n.value.t = (key, values) => i18n.value.t(key, values);
  const available = useHaComponents([
    "ha-button",
    "ha-alert",
    "ha-spinner",
    "ha-file-upload",
    "ha-list-base",
    "ha-list-item-base",
    "ha-list-item-button",
    "ha-radio-group",
    "ha-radio-option",
  ]);
  return {
    i18n,
    t,
    ready: computed(() => Boolean(hass()) && i18n.value.status !== "initial"),
    has: available.has,
    button: computed(() => (available.has("ha-button") ? "ha-button" : "button")),
  };
}
