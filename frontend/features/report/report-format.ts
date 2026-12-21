import { computed } from "vue";
import type { BrewReport } from "./use-brew-report";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const beforeHeatingLabels: Record<string, string | undefined> = {
  boil_start: "before_heating",
  "points.boil_start": "before_heating",
  "subjects.boil_start_readings": "before_heating_readings",
  "subjects.boil_start_volume": "before_heating_volume",
};

export function useReportFormat() {
  const { i18n, language, numberFormat } = useRecipeScreenUi();
  const format = computed(() =>
    createQuantityFormatter(i18n.value, language.value, numberFormat.value),
  );
  return {
    i18n,
    timeAxis: (origin: "brew" | "stage") => ({
      minutes: i18n.value.translateDynamic(`brew.report.time_axis.${origin}_minutes`) ?? "",
      hours: i18n.value.translateDynamic(`brew.report.time_axis.${origin}_hours`) ?? "",
    }),
    checkpointText: (report: BrewReport, key: string) => {
      const label = (report.start_before_heating ? beforeHeatingLabels[key] : undefined) ?? key;
      return i18n.value.translateDynamic(`brew.report.${label}`) ?? "";
    },
    text: (key: string, values?: Record<string, number | string>) =>
      i18n.value.translateDynamic(key, values) ?? "",
    value: (value: number | null, unit: string, signed = false) =>
      value === null ? "—" : format.value.quantity({ value, unit }, "brewReport", signed),
  };
}
