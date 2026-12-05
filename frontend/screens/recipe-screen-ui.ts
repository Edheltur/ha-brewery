import { inject, provide, toRef, type InjectionKey } from "vue";
import type { HomeAssistant } from "../brewery-card";
import { useI18n } from "../localization";
import type { catalogError } from "../recipe-catalog-api";

export type CatalogFailure = Awaited<ReturnType<typeof catalogError>>;
const screenUi: InjectionKey<ReturnType<typeof createScreenUi>> = Symbol();

export function provideRecipeScreenUi(hass: () => HomeAssistant | undefined) {
  provide(screenUi, createScreenUi(hass));
}

export function useRecipeScreenUi() {
  return inject(screenUi)!;
}

function createScreenUi(getHass: () => HomeAssistant | undefined) {
  const hass = toRef(getHass);
  const i18n = useI18n(() => hass.value?.language);
  return { hass, i18n };
}
