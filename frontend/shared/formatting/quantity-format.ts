import unitFactors from "./shopping-units.json";
import type { BreweryLocalization } from "../localization/localization";

const regionalLocales: ReadonlyMap<string, string | undefined> = new Map([
  ["comma_decimal", "en-US"],
  ["decimal_comma", "de-DE"],
  ["space_comma", "fr-FR"],
  ["quote_decimal", "de-CH"],
  ["none", "en-US"],
  ["system", undefined],
]);

const summaryDigits = {
  sg: 3,
  ph: 2,
  wcf: 3,
  plato: 1,
  brix: 1,
  "%": 1,
  pp: 1,
  l: 1,
  kg: 2,
  C: 1,
  F: 1,
  IBUs: 0,
  c_per_min: 1,
  l_per_hour: 1,
  pct_per_hour: 1,
  count: 0,
};

// Largest decimal step whose volume is at most 1 mL in the selected unit.
const ingredientVolumeDigits: Readonly<Record<string, number>> = Object.fromEntries(
  Object.entries(unitFactors[1]).map(([unit, milliliters]) => [
    unit,
    Math.ceil(Math.log10(milliliters)),
  ]),
);

const fractionDigits = {
  normalizedIngredient: { "%": 1, "g/l": 2, "ml/l": 2, "each/l": 2 },
  recipeTarget: { ...summaryDigits, EBC: 1, SRM: 1, Lovi: 1 },
  grain: { mg: -3, g: 0, kg: 3 },
  fermentable: { mg: -2, g: 1, kg: 3 },
  calculatedIngredientVolume: ingredientVolumeDigits,
  conditioningWater: { ml: 0 },
  ingredientDose: { mg: -2, g: 1, kg: 4, unit: 0, each: 0 },
  hopAgingFactor: { "1": 4 },
  hopForecast: { IBUs: 1 },
  hopRemainingAlpha: { "%": 1 },
  hopCalculation: { l: 2, g: 1 },
  carbonation: { l: 2, vols: 1, C: 1, bar: 2, sg: 4, hr: 1, g: 0 },
  primingDetails: { g: 1, "g/(L·vol)": 3 },
  waterPlan: { l: 2, ml: -1 },
  calculatedWater: { l: 2 },
  measuredVolume: { l: summaryDigits.l, ml: -2 },
  saltDose: { mg: -1, g: 2 },
  liquidAcidDose: { ml: 1 },
  topUp: { l: 1 },
  gravityRaise: { g: 0 },
  recipeScale: { "1": 3 },
  waterPlanConcentration: { "mg/l": 0 },
  waterPlanDeviation: { "mg/l": 1 },
  waterProfile: { "1": 2, "mg/l": 1, "mg/l CaCO₃": 1 },
  measurement: { ...summaryDigits, ml: 0 },
  brewReport: { ...summaryDigits, "l/kg": 2, "l/l": 2, "kg/kg": 3 },
  sourceReading: {},
  source: {},
} satisfies Record<string, Readonly<Record<string, number>>>;

const roundingIncrements: Readonly<Record<number, 10 | 100 | 1000>> = {
  [-1]: 10,
  [-2]: 100,
  [-3]: 1000,
};

type QuantityContext = keyof typeof fractionDigits;
type Quantity = Readonly<{ value: number; unit: string }>;

const massFactors: Readonly<Record<string, number | undefined>> = unitFactors[0]!;

export function calculatedIngredientContext(
  unit: string,
  context: "grain" | "fermentable" | "ingredientDose",
) {
  return Object.hasOwn(ingredientVolumeDigits, unit) ? "calculatedIngredientVolume" : context;
}

export function massInGrams(amount: Quantity): number | undefined {
  const factor = massFactors[amount.unit];
  return typeof factor === "number" ? amount.value * factor : undefined;
}

export function volumeInLiters(amount: Quantity): number | undefined {
  const factor = (unitFactors[1] as Readonly<Record<string, number | undefined>>)[amount.unit];
  return factor === undefined ? undefined : amount.value * (factor / 1000);
}

export function grainAmount(amount: Quantity): Quantity {
  const grams = massInGrams(amount);
  if (grams === undefined) return amount;
  return grams < 1000
    ? { value: grams, unit: "g" }
    : { value: amount.unit === "kg" ? amount.value : grams / 1000, unit: "kg" };
}

const fixedDigits = new Set(["sg", "ph", "wcf"]);
const exactSmallDoses = new Set<QuantityContext>([
  "grain",
  "fermentable",
  "ingredientDose",
  "calculatedIngredientVolume",
  "saltDose",
  "liquidAcidDose",
]);

function precision(unit: string, context: QuantityContext) {
  const digits = (fractionDigits[context] as Readonly<Record<string, number>>)[unit];
  if (digits === undefined) return;
  return {
    minimumFractionDigits: fixedDigits.has(unit) ? digits : 0,
    maximumFractionDigits: Math.max(0, digits),
    roundingIncrement: roundingIncrements[digits] ?? 1,
    roundingMode: "halfExpand",
  } satisfies Intl.NumberFormatOptions;
}

export function reportNumberOptions(unit: string) {
  return precision(unit, "brewReport");
}

export function formatCompactNumber(
  value: number,
  formatter: Intl.NumberFormat,
  step: number,
  sign = "",
  spacing = " ",
) {
  if (value !== 0 && Math.abs(value) < step / 2) {
    return `${value < 0 ? ">" : "<"}${spacing}${sign}${formatter.format(Math.sign(value) * step)}`;
  }
  return sign + formatter.format(value === 0 ? 0 : value);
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
    case "F":
      return i18n.t(`units.temperature.${unit}`);
    case "W":
      return i18n.t("units.power.W");
    case "sec":
      return i18n.t("brew.report.seconds");
    case "c_per_min":
    case "l_per_hour":
    case "pct_per_hour":
      return i18n.t(`brew.report.${unit}`);
    case "pp":
      return i18n.t("brew.report.pp");
    case "min":
    case "hr":
    case "day":
    case "week":
      return i18n.t(`recipe.composition.${unit}`);
    case "g/l":
    case "ml/l":
    case "each/l":
      return i18n.t(`recipe.composition.${unit}`);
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
  numberStyle?: Pick<Intl.NumberFormatOptions, "useGrouping" | "numberingSystem">,
) {
  const sourcePrecision = createRegionalNumberFormatter(language, regionalFormat, {
    maximumSignificantDigits: 21,
    ...numberStyle,
  });
  const roundedFormatters = new Map<string, Intl.NumberFormat>();

  function number(value: number, unit: string, context: QuantityContext, signed = false): string {
    if (unit === "pH") unit = "ph";
    const sign = signed && value > 0 ? "+" : "";
    const options = precision(unit, context);
    if (!options) return sign + sourcePrecision.format(value);
    const step = options.roundingIncrement / 10 ** options.maximumFractionDigits;
    const small = value !== 0 && Math.abs(value) < step / 2;
    if (small && exactSmallDoses.has(context)) return sign + sourcePrecision.format(value);

    const key = `${options.minimumFractionDigits}/${options.maximumFractionDigits}/${options.roundingIncrement}`;
    let rounded = roundedFormatters.get(key);
    if (!rounded) {
      rounded = createRegionalNumberFormatter(language, regionalFormat, {
        ...options,
        ...numberStyle,
      });
      roundedFormatters.set(key, rounded);
    }
    const ion = context === "waterPlanConcentration" || context === "waterPlanDeviation";
    return formatCompactNumber(
      value,
      rounded,
      step,
      sign,
      ion || context === "hopForecast" ? "" : context === "measurement" ? " " : " ",
    );
  }

  function withUnit(text: string, unit: string, separator = " ") {
    const label = quantityUnitLabel(i18n, unit === "pH" ? "ph" : unit);
    return label ? `${text}${separator}${label}` : text;
  }

  return {
    number,
    hopForecast(value: number | null | undefined, includeUnit = true) {
      if (value == null) return "—";
      const text = number(value, "IBUs", "hopForecast");
      return includeUnit ? withUnit(text, "IBUs") : text;
    },
    hopForecastRange(lower: number, upper: number) {
      const first = number(lower, "IBUs", "hopForecast");
      const last = number(upper, "IBUs", "hopForecast");
      return withUnit(first === last ? first : `${first} – ${last}`, "IBUs");
    },
    waterPlanIon(value: number, kind: "concentration" | "deviation") {
      const context = kind === "deviation" ? "waterPlanDeviation" : "waterPlanConcentration";
      const sign = value < 0 ? "−" : value > 0 && kind === "deviation" ? "+" : "";
      return sign + number(Math.abs(value), "mg/l", context);
    },
    quantity(amount: Quantity | null | undefined, context: QuantityContext, signed = false) {
      if (amount == null) return undefined;
      if (context === "fermentable" || context === "grain") amount = grainAmount(amount);
      const text = number(amount.value, amount.unit, context, signed);
      return withUnit(
        text,
        amount.unit,
        context === "measurement" || context === "sourceReading" ? " " : " ",
      );
    },
    range(min: number, max: number, unit: string, context: QuantityContext) {
      return withUnit(`${number(min, unit, context)}–${number(max, unit, context)}`, unit);
    },
  };
}
