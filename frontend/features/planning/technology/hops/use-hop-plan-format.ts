import { computed } from "vue";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import {
  createQuantityFormatter,
  createRegionalNumberFormatter,
  massInGrams,
  quantityUnitLabel,
} from "../../../../shared/formatting/quantity-format";
import { decimalFormatter } from "../../../../shared/forms/form-values";
import { hopAgingReason } from "../../../hops/hop-passport";
import type { Commands } from "../../../../websocket/models.jsonschema";
type EditorRow = NonNullable<Commands["brewery/batches/get"]["result"]["hop_editor_rows"]>[number];
type PackageSnapshot =
  Commands["brewery/batches/preview_hop_calculation"]["result"]["draft"]["packages"][string];

export function useHopPlanFormat() {
  const { hass, i18n, language, numberFormat } = useRecipeScreenUi();
  const t: typeof i18n.value.t = (key, values) => i18n.value.t(key, values);
  const format = computed(() =>
    decimalFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format),
  );
  const editableGrams = computed(
    () =>
      createRegionalNumberFormatter(language.value, numberFormat.value, {
        maximumFractionDigits: 1,
        useGrouping: false,
        numberingSystem: "latn",
      }).format,
  );
  const quantities = computed(() =>
    createQuantityFormatter(i18n.value, language.value, numberFormat.value),
  );
  function agingFactor(value: number) {
    return quantities.value.number(value, "1", "hopAgingFactor");
  }

  function civilDate(value?: string, precision: "month" | "day" = "day") {
    if (!value) return "";
    return new Intl.DateTimeFormat(hass.value?.language ?? "en", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      ...(precision === "day" ? { day: "2-digit" } : {}),
    }).format(new Date(`${value}${precision === "month" ? "-01" : ""}T00:00:00Z`));
  }

  function summaryDose(amount: EditorRow["original"]["amount"]): string {
    if (!amount) return "—";
    const grams = massInGrams(amount);
    return grams === undefined
      ? quantity(amount)
      : (quantities.value.quantity({ unit: "g", value: grams }, "ingredientDose") ?? "—");
  }

  function passportBasis(passport: PackageSnapshot["passport"]) {
    const { growing_origin, harvest_year, purchased, retail_repacked } = passport.facts;
    return [
      growing_origin?.country_code,
      harvest_year?.value,
      purchased &&
        `${t("hop_passport.purchase")} ${civilDate(purchased.value, purchased.precision)}`,
      retail_repacked &&
        `${t("hop_passport.retail")} ${civilDate(retail_repacked.value, retail_repacked.precision)}`,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  function snapshotBasisLines(snapshot: PackageSnapshot, includePassport = true) {
    const { aging, passport } = snapshot;
    const material = includePassport ? passportBasis(passport) : "";
    const assessed = t("hop_plan.estimated_on", { date: civilDate(snapshot.evaluated_on) });
    if (!aging) return [material, assessed, unavailableAging(snapshot)].filter(Boolean);
    const { retail_storage: retail, home_storage: home } = passport.facts;
    const temperature = (value: number) => `${format.value(value)} °C`;
    return [
      material,
      assessed,
      `F ${agingFactor(aging.factor)}`,
      aging.reported_intervals?.length &&
        `${t("hop_passport.month_basis")} (${[
          aging.start_source === "industrial_date" ? civilDate(aging.start) : "",
          aging.retail ? civilDate(aging.retail) : "",
        ]
          .filter(Boolean)
          .join(" · ")})`,
      aging.retail === null && t("hop_passport.unknown_repacking_basis"),
      aging.retail &&
        `${t("hop_passport.retail_temp")} ${[
          retail?.temperature_c === undefined
            ? t("hop_passport.retail_default")
            : temperature(retail.temperature_c),
          t("hop_passport.retail_vacuum_assumption"),
        ].join(" · ")}`,
      aging.purchase &&
        `${t("hop_passport.home_temp")} ${[
          home?.temperature_c === undefined
            ? t("hop_passport.home_default")
            : temperature(home.temperature_c),
          home?.packaging
            ? t(`hop_passport.${home.packaging}`)
            : t("hop_passport.packaging_default"),
        ].join(" · ")}`,
    ].filter((line): line is string => Boolean(line));
  }

  function snapshotBasis(snapshot: PackageSnapshot, includePassport = true) {
    return snapshotBasisLines(snapshot, includePassport).join(" · ");
  }

  function ibuText(ibu?: number) {
    return quantities.value.hopForecast(ibu);
  }

  function timing(original: { timing?: EditorRow["original"]["timing"] }, grouped = false) {
    const { use, time, duration, step, continuous, specific_gravity, pH } = original.timing ?? {};
    const timeKey =
      continuous || specific_gravity || pH || !use
        ? "time"
        : use === "add_to_boil"
          ? grouped
            ? "hop_summary_before_end"
            : "before_step_end"
          : grouped
            ? "hop_summary_after_start"
            : "after_step_start";
    return [
      !grouped && use && t(`recipe.composition.${use}`),
      !grouped && step !== undefined && t("recipe.composition.step", { value: step }),
      time && t(`recipe.composition.${timeKey}`, { value: quantity(time) }),
      duration && t("recipe.composition.duration", { value: quantity(duration) }),
      specific_gravity &&
        t("recipe.composition.specific_gravity", { value: quantity(specific_gravity) }),
      pH && t("recipe.composition.pH", { value: quantity(pH) }),
      continuous && t("recipe.composition.continuous"),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  function quantity(value?: { unit?: string; value?: number }) {
    if (value?.value === undefined || !value.unit) return "";
    return `${format.value(value.value)} ${quantityUnitLabel(i18n.value, value.unit)}`;
  }

  function unavailableAging(snapshot: PackageSnapshot) {
    const reason = hopAgingReason(snapshot.unavailable_reason);
    return t(reason ? `hop_passport.${reason}` : "hop_passport.aging_unavailable");
  }
  return {
    t,
    format,
    editableGrams,
    quantities,
    civilDate,
    summaryDose,
    passportBasis,
    snapshotBasisLines,
    snapshotBasis,
    ibuText,
    timing,
    quantity,
  };
}
