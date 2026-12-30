import { computed, inject, provide, shallowRef, toRef, type InjectionKey } from "vue";
import { useI18n } from "../localization/localization";
import type { breweryWsError, HomeAssistant } from "../../websocket/home-assistant";

export type CatalogFailure = Awaited<ReturnType<typeof breweryWsError>>;
export type BackDestination =
  | "catalog"
  | "carbonation-list"
  | "carbonation-session"
  | "active_brews"
  | "recipe"
  | "planning"
  | "brew"
  | "report"
  | "journal"
  | "import";

const screenUi: InjectionKey<ReturnType<typeof provideRecipeScreenUi>> = Symbol();

export function provideRecipeScreenUi(
  hass: () => HomeAssistant | undefined,
  attached = () => true,
  backDestination: () => BackDestination | undefined = () => undefined,
  navigationIdentity?: string,
  ownsNavigationIdentity = () => Boolean(navigationIdentity),
) {
  const opening = shallowRef<{
    name: "planning" | "recipe" | "brew" | "journal" | "report";
    id?: string;
  }>();
  const ui = {
    opening,
    navigationIdentity,
    ownsNavigationIdentity,
    ...createScreenUi(hass, attached),
    backDestination: toRef(backDestination),
  };
  provide(screenUi, ui);
  return ui;
}

export function useRecipeScreenUi() {
  return inject(screenUi)!;
}

function createScreenUi(getHass: () => HomeAssistant | undefined, attached: () => boolean) {
  const hass = toRef(getHass);
  const available = computed(() => Boolean(hass.value));
  const onlineContext = computed(() => attached() && available.value);
  const language = computed<string>((previous) => hass.value?.language ?? previous ?? "en");
  const numberFormat = computed<string | undefined>((previous) =>
    hass.value ? hass.value.locale?.number_format : previous,
  );
  const timeFormat = computed<NonNullable<HomeAssistant["locale"]>["time_format"]>((previous) =>
    hass.value ? hass.value.locale?.time_format : previous,
  );
  const dark = computed((previous?: boolean) =>
    hass.value ? (hass.value.themes?.darkMode ?? false) : (previous ?? false),
  );
  const admin = computed(() => hass.value?.user?.is_admin ?? false);
  const i18n = useI18n(() => hass.value?.language);
  const formatting = computed(() => ({
    language: language.value,
    numberFormat: numberFormat.value,
    timeFormat: timeFormat.value,
  }));
  return {
    hass,
    available,
    attached,
    onlineContext,
    language,
    numberFormat,
    dark,
    admin,
    canBrew: computed(() => Boolean(hass.value?.user)),
    i18n,
    formatting,
  };
}
