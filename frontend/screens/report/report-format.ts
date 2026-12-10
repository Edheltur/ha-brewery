import { computed } from "vue";
import { createQuantityFormatter } from "../../quantity-format";
import { useRecipeScreenUi } from "../recipe-screen-ui";

export function useReportFormat() {
  const { i18n, hass } = useRecipeScreenUi();
  const format = computed(() =>
    createQuantityFormatter(i18n.value, hass.value!.language, hass.value!.locale?.number_format),
  );
  return {
    i18n,
    text: (key: string, values?: Record<string, number | string>) =>
      i18n.value.translateDynamic(key, values) ?? "",
    value: (value: number | null, unit: string, signed = false) =>
      value === null ? "—" : format.value.quantity({ value, unit }, "brewReport", signed),
  };
}
