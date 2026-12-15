import type { BreweryLocalization } from "./localization";

const regionalLocales: ReadonlyMap<string, string | undefined> = new Map([
  ["comma_decimal", "en-US"],
  ["decimal_comma", "de-DE"],
  ["space_comma", "fr-FR"],
  ["quote_decimal", "de-CH"],
  ["none", "en-US"],
  ["system", undefined],
]);

const fractionDigits = {
  recipeTarget: { sg: 3, plato: 1, brix: 1, IBUs: 0, EBC: 1, SRM: 1, Lovi: 1, "%": 1 },
  fermentable: { mg: -3, g: 0, kg: 3 },
  ingredientDose: { mg: -2, g: 1, kg: 4, unit: 0, each: 0 },
  waterPlan: { l: 2, ml: -1 },
  calculatedWater: { l: 2 },
  measuredVolume: { l: 1, ml: -2 },
  saltDose: { mg: -1, g: 2 },
  liquidAcidDose: { ml: 1 },
  spargeRemainder: { l: 2 },
  waterPlanConcentration: { "mg/l": 0 },
  waterPlanDeviation: { "mg/l": 1 },
  waterProfile: { "1": 2, "mg/l": 1, "mg/l CaCO₃": 1 },
  brewReport: {
    l: 1,
    sg: 3,
    plato: 1,
    brix: 1,
    "%": 1,
    pp: 1,
    kg: 2,
    "l/kg": 2,
    "l/l": 2,
    "kg/kg": 3,
    C: 1,
    c_per_min: 1,
    l_per_hour: 1,
    pct_per_hour: 1,
    ph: 2,
    wcf: 2,
    count: 0,
  },
  source: {},
} satisfies Record<string, Readonly<Record<string, number>>>;

const roundingIncrements: Readonly<Record<number, 10 | 100 | 1000>> = {
  [-1]: 10,
  [-2]: 100,
  [-3]: 1000,
};

type QuantityContext = keyof typeof fractionDigits;
type Quantity = Readonly<{ value: number; unit: string }>;

const fixedReportDigits = new Set(["sg", "ph", "wcf"]);

export function reportNumberOptions(unit: string) {
  const digits = (fractionDigits.brewReport as Readonly<Record<string, number>>)[unit];
  return digits === undefined
    ? undefined
    : {
        minimumFractionDigits: fixedReportDigits.has(unit) ? digits : 0,
        maximumFractionDigits: digits,
      };
}

export function quantityUnitLabel(i18n: BreweryLocalization, unit?: string, labelKey?: string) {
  if (labelKey) return i18n.translateDynamic(labelKey);
  switch (unit) {
    case undefined:
    case "1":
    case "dimensionless":
    case "ph":
    case "wcf":
    case "count":
      return "";
    case "unit":
    case "each":
      return i18n.t("ui.catalog.pieces");
    case "C":
      return i18n.t("units.temperature.C");
    case "c_per_min":
    case "l_per_hour":
    case "pct_per_hour":
      return i18n.t(`brew.report.${unit}`);
    case "pp":
      return i18n.t("brew.report.pp");
    case "l/kg":
      return i18n.t("brew.report.l_per_kg");
    case "l/l":
      return i18n.t("brew.report.l_per_l");
    case "kg/kg":
      return i18n.t("brew.report.kg_per_kg");
    case "mg/l":
      return i18n.t("water.fields.concentration_unit") ?? unit;
    case "mg/l CaCO₃":
      return i18n.t("water.profiles.alkalinity_unit") ?? unit;
    case "pkg":
      return i18n.t("ui.catalog.packages");
    case "mg":
    case "g":
    case "kg":
    case "lb":
    case "oz":
      return i18n.t(`units.mass.${unit}`) ?? unit;
    case "ml":
    case "l":
    case "tsp":
    case "tbsp":
    case "floz":
    case "cup":
    case "pt":
    case "qt":
    case "gal":
    case "bbl":
    case "ifloz":
    case "ipt":
    case "iqt":
    case "igal":
    case "ibbl":
      return i18n.t(`units.volume.${unit}`) ?? unit;
    case "sg":
    case "plato":
    case "brix":
    case "IBUs":
    case "Lovi":
      return i18n.t(`units.recipe_target.${unit}`) ?? unit;
    default:
      return unit;
  }
}

export function createRegionalNumberFormatter(
  language: string,
  regionalFormat: string | undefined,
  options: Intl.NumberFormatOptions,
) {
  const locale =
    regionalFormat && regionalLocales.has(regionalFormat)
      ? regionalLocales.get(regionalFormat)
      : language.replaceAll("_", "-");
  return new Intl.NumberFormat(locale, {
    ...options,
    useGrouping: regionalFormat === "none" ? false : options.useGrouping,
  });
}

export function createQuantityFormatter(
  i18n: BreweryLocalization,
  language: string,
  regionalFormat?: string,
) {
  const sourcePrecision = createRegionalNumberFormatter(language, regionalFormat, {
    maximumSignificantDigits: 21,
  });
  const reportFormatters = new Map<string, Intl.NumberFormat>();
  const roundedFormatters = new Map<number, Intl.NumberFormat>();

  function number(value: number, unit: string, context: QuantityContext): string {
    const digits = (fractionDigits[context] as Readonly<Record<string, number>>)[unit];
    // Source precision also covers units without an applicable display step.
    if (digits === undefined) return sourcePrecision.format(value);
    if (
      (context === "waterPlanConcentration" || context === "waterPlanDeviation") &&
      value !== 0 &&
      Math.abs(value) < 0.5 / 10 ** digits
    ) {
      return "<" + number(10 ** -digits, unit, context);
    }
    // Keep a dose visible when its normal display step would round it to zero.
    if (
      context !== "recipeTarget" &&
      context !== "brewReport" &&
      context !== "measuredVolume" &&
      context !== "calculatedWater" &&
      value !== 0 &&
      Math.abs(value) < 0.5 / 10 ** digits
    ) {
      return sourcePrecision.format(value);
    }

    let rounded = roundedFormatters.get(digits);
    if (!rounded) {
      rounded = createRegionalNumberFormatter(language, regionalFormat, {
        minimumFractionDigits: 0,
        maximumFractionDigits: Math.max(0, digits),
        roundingIncrement: roundingIncrements[digits] ?? 1,
        roundingMode: "halfExpand",
      });
      roundedFormatters.set(digits, rounded);
    }
    return rounded.format(value);
  }

  function withUnit(text: string, unit: string) {
    const label = quantityUnitLabel(i18n, unit);
    return label ? `${text} ${label}` : text;
  }

  return {
    number,
    waterPlanIon(value: number, kind: "concentration" | "deviation") {
      const context = kind === "deviation" ? "waterPlanDeviation" : "waterPlanConcentration";
      const sign = value < 0 ? "−" : value > 0 && kind === "deviation" ? "+" : "";
      return sign + number(Math.abs(value), "mg/l", context);
    },
    quantity(amount: Quantity | null | undefined, context: QuantityContext, signed = false) {
      if (amount == null) return undefined;
      if (context === "brewReport") {
        const { value, unit } = amount;
        const options = reportNumberOptions(unit);
        if (options) {
          let decimals = reportFormatters.get(unit);
          if (!decimals) {
            decimals = createRegionalNumberFormatter(language, regionalFormat, options);
            reportFormatters.set(unit, decimals);
          }
          const step = 10 ** -options.maximumFractionDigits;
          const sign = signed && value > 0 ? "+" : "";
          if (value !== 0 && Math.abs(value) < step / 2) {
            const relation = value < 0 ? ">" : "<";
            return withUnit(`${relation} ${sign}${decimals.format(Math.sign(value) * step)}`, unit);
          }
          return withUnit(sign + decimals.format(value === 0 ? 0 : value), unit);
        }
      }
      const text = number(amount.value, amount.unit, context);
      return withUnit(signed && amount.value > 0 ? "+" + text : text, amount.unit);
    },
    range(min: number, max: number, unit: string, context: QuantityContext) {
      return withUnit(`${number(min, unit, context)}–${number(max, unit, context)}`, unit);
    },
  };
}
