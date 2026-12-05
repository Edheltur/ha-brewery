import { inject, provide, toRef, type InjectionKey } from "vue";
import { useI18n } from "../localization";
import type { breweryWsError, HomeAssistant } from "../websocket/home-assistant";

export type CatalogFailure = Awaited<ReturnType<typeof breweryWsError>>;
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
