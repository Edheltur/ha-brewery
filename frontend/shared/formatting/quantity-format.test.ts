import { expect, it, vi } from "vitest";
import { createBreweryLocalization } from "../localization/localization";
import {
  calculatedIngredientContext,
  createQuantityFormatter,
  quantityUnitLabel,
} from "./quantity-format";
import { brewDisplay } from "../../features/brew/brew-display";

async function localization(language: string) {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale(language);
  return state.get();
}

it.each([
  ["comma_decimal", "1,234.5"],
  ["decimal_comma", "1.234,5"],
  ["space_comma", "1\u202f234,5"],
  ["quote_decimal", "1'234.5"],
  ["none", "1234.5"],
])("honors HA's %s preference independently of the UI language", async (format, expected) => {
  const formatter = createQuantityFormatter(await localization("ru"), "ru", format);
  const value = formatter.quantity({ value: 1234.5, unit: "l" }, "waterPlan");
  expect(value?.replace("’", "'").replace("\u00a0", "\u202f")).toBe(`${expected} л`);
});

it("uses the same precision and unit for a target and its BJCP bounds", async () => {
  const formatter = createQuantityFormatter(await localization("en"), "en");
  expect(formatter.quantity({ value: 1.0405, unit: "sg" }, "recipeTarget")).toBe("1.041 SG");
  expect(formatter.range(1.0405, 1.0495, "sg", "recipeTarget")).toBe("1.041–1.050 SG");
  expect(formatter.quantity({ value: -4.25, unit: "%" }, "recipeTarget")).toBe("-4.3 %");
});

it("distinguishes absence, zero, and small nonzero doses", async () => {
  const formatter = createQuantityFormatter(await localization("en"), "en");
  expect(formatter.quantity(undefined, "ingredientDose")).toBeUndefined();
  expect(formatter.quantity({ value: 0, unit: "g" }, "ingredientDose")).toBe("0 g");
  expect(formatter.quantity({ value: 0.003, unit: "g" }, "ingredientDose")).toBe("0.003 g");
  expect(formatter.quantity({ value: 0.05, unit: "g" }, "ingredientDose")).toBe("0.1 g");
});

it("distinguishes missing, unusable, and zero readings in the active brew", async () => {
  const { measurement } = brewDisplay(await localization("en"), { language: "en" }, "UTC");
  expect(measurement(null)).toBe("—");
  expect(measurement({ value: Number.NaN, unit: "l" })).toBe("Unavailable");
  expect(measurement({ value: 0, unit: "l" })).toBe("0\u00a0L");
  expect(measurement({ value: 0.003, unit: "l" })).toBe("< 0.1\u00a0L");
  const reading = { value: 1.05003, unit: "sg" };
  expect(measurement(reading)).toBe("1.050\u00a0SG");
  expect(reading.value).toBe(1.05003);
});

it.each([
  [1, "lb", "453.6 g"],
  [5, "lb", "2.268 kg"],
  [1, "oz", "28.3 g"],
  [36, "oz", "1.021 kg"],
  [999.99, "g", "1,000 g"],
  [1000, "g", "1 kg"],
] as const)("selects the grain unit before rounding %s %s", async (value, unit, expected) => {
  const formatter = createQuantityFormatter(await localization("en"), "en");
  expect(formatter.quantity(Object.freeze({ value, unit }), "fermentable")).toBe(expected);
});

it("rounds calculated grain to grams without changing lactose or losing a small dose", async () => {
  const format = createQuantityFormatter(await localization("en"), "en");
  const amount = Object.freeze({ value: 530.2226086956522, unit: "g" });
  expect(format.quantity(amount, "grain")).toBe("530 g");
  expect(format.quantity(amount, "fermentable")).toBe("530.2 g");
  expect(format.quantity({ value: 0.024, unit: "g" }, "grain")).toBe("0.024 g");
});

it("uses the display step for the context and keeps the supplied unit", async () => {
  const formatter = createQuantityFormatter(await localization("en"), "en");
  const amount = { value: 1.23456, unit: "kg" };
  expect(formatter.quantity(amount, "fermentable")).toBe("1.235 kg");
  expect(formatter.quantity(amount, "ingredientDose")).toBe("1.2346 kg");
  expect(amount.value).toBe(1.23456);
  expect(
    [0.0405, 0.378, 0.765, 0.9999, 1, 1.005, 4.05, 5.2335].map((value) =>
      formatter.quantity({ value, unit: "kg" }, "fermentable"),
    ),
  ).toEqual(["40.5 g", "378 g", "765 g", "999.9 g", "1 kg", "1.005 kg", "4.05 kg", "5.234 kg"]);
  expect(formatter.quantity({ value: 15, unit: "mg" }, "saltDose")).toBe("20 mg");
  expect(formatter.quantity({ value: 1.25, unit: "l" }, "measuredVolume")).toBe("1.3 L");
  expect(formatter.quantity({ value: 0.01234, unit: "l" }, "source")).toBe("0.01234 L");
});

it("uses the coarsest decimal volume step at most 1 mL only for calculated ingredients", async () => {
  const format = createQuantityFormatter(await localization("en"), "en");
  const quantities = {
    ml: "1",
    l: "1.347",
    tsp: "1.3",
    tbsp: "1.35",
    floz: "1.35",
    cup: "1.347",
    pt: "1.347",
    qt: "1.347",
    gal: "1.3468",
    bbl: "1.346789",
    ifloz: "1.35",
    ipt: "1.347",
    iqt: "1.3468",
    igal: "1.3468",
    ibbl: "1.346789",
    custom: "1.3467894",
  };
  for (const [unit, expected] of Object.entries(quantities)) {
    const context = calculatedIngredientContext(unit, "ingredientDose");
    expect(format.number(1.3467894, unit, context), unit).toBe(expected);
    expect(format.number(1.3467894, unit, "ingredientDose"), unit).toBe("1.3467894");
  }
  expect(format.number(0.034567, "tsp", "calculatedIngredientVolume")).toBe("0.034567");
});

it.each([
  ["en", "g", "L", "US beer bbl", "imp bbl"],
  ["ru", "г", "л", "пивной баррель (США)", "баррель (имп.)"],
])("shares %s unit labels with forms", async (language, mass, volume, us, imperial) => {
  const i18n = await localization(language);
  expect(quantityUnitLabel(i18n, "g")).toBe(mass);
  expect(quantityUnitLabel(i18n, "l")).toBe(volume);
  expect(quantityUnitLabel(i18n, undefined, "units.volume.l")).toBe(volume);
  expect(quantityUnitLabel(i18n, "bbl")).toBe(us);
  expect(quantityUnitLabel(i18n, "ibbl")).toBe(imperial);
  expect(quantityUnitLabel(i18n, "dimensionless")).toBe("");
  expect(quantityUnitLabel(i18n, "custom")).toBe("custom");
});

it("translates known units without probing missing keys", async ({ onTestFinished }) => {
  const i18n = await localization("en");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());

  const units = ["sg", "IBUs", "plato", "EBC", "%", "kg", "gal", "custom"];
  expect(units.map((unit) => quantityUnitLabel(i18n, unit))).toEqual([
    "SG",
    "IBU",
    "°P",
    "EBC",
    "%",
    "kg",
    "US gal",
    "custom",
  ]);
  expect(warn).not.toHaveBeenCalled();

  quantityUnitLabel(i18n, "l", "units.volume.missing_for_test");
  expect(warn).toHaveBeenCalledWith("Missing translation", "units.volume.missing_for_test");
});

it("formats report results without confusing a rounded small result with zero", async () => {
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("ru");
  const format = createQuantityFormatter(state.get(), "ru", "decimal_comma");
  const result = (value: number, unit: string, signed = false) =>
    format.quantity({ value, unit }, "brewReport", signed);
  expect(result(0.03, "plato", true)).toBe("< +0,1 °P");
  expect(result(-0.03, "plato", true)).toBe("> -0,1 °P");
  expect(result(0, "plato", true)).toBe("0 °P");
  expect(result(0.0007, "kg")).toBe("< 0,01 кг");
  expect(result(0.03, "l")).toBe("< 0,1 л");
  expect(result(1.05, "sg")).toBe("1,050 SG");
  expect(result(5.2, "ph")).toBe("5,20");
  expect(result(1.1, "wcf")).toBe("1,100");
  expect(result(20.24, "C")).toBe("20,2 °C");
  expect(result(3.24, "l_per_hour")).toBe("3,2 л/ч");
  expect(format.quantity({ value: 12.345, unit: "brix" }, "source")).toBe("12,345 °Bx");
});

it("separates canonical summary steps, water preparation, and exact readings", async () => {
  const i18n = await localization("ru");
  const format = createQuantityFormatter(i18n, "ru", "decimal_comma");
  const display = brewDisplay(i18n, { language: "ru", numberFormat: "decimal_comma" }, "UTC");
  const volume = { value: 1.0814957348507455, unit: "l" };
  expect(format.quantity(volume, "brewReport")).toBe("1,1 л");
  expect(format.quantity(volume, "calculatedWater")).toBe("1,08 л");
  expect(format.quantity(volume, "source")).toBe("1,0814957348507455 л");
  expect(format.quantity({ value: 6.386307076422063, unit: "c_per_min" }, "brewReport")).toBe(
    "6,4 °C/мин",
  );
  expect(display.measurement({ value: 5.2, unit: "pH" })).toBe("5,20");
  expect(display.measurement({ value: 20.239, unit: "F" })).toBe("20,2\u00a0°F");
  expect(display.quantity({ value: 5.23456, unit: "gal" })).toMatch(/^5,23456/);
  expect(display.quantity({ value: 12.34567890123456, unit: "g" })).toBe("12,34567890123456 г");
  expect(format.range(1.01, 1.05, "sg", "recipeTarget")).toBe("1,010–1,050 SG");
  expect(format.number(-0.02, "l", "calculatedWater")).toBe("-0,02");
  expect(format.number(-0.002, "l", "calculatedWater")).toBe(">\u00a0-0,01");
  expect(format.number(0.002, "l", "calculatedWater")).toBe("<\u00a00,01");
});

it.each([
  ["en", "decimal_comma", ","],
  ["ru", "comma_decimal", "."],
] as const)(
  "formats hopping and carbonation summaries in %s with HA %s",
  async (language, regional, separator) => {
    const format = createQuantityFormatter(await localization(language), language, regional);
    const number = (text: string) => text.replace(".", separator);
    expect(format.number(0.9773345336599928, "1", "hopAgingFactor")).toBe(number("0.9773"));
    expect(format.number(0.9803940892907503, "1", "hopAgingFactor")).toBe(number("0.9804"));
    expect(format.number(1, "1", "hopAgingFactor")).toBe("1");
    expect(format.number(0, "1", "hopAgingFactor")).toBe("0");
    expect(format.number(0.000001, "1", "hopAgingFactor")).toBe(number("< 0.0001"));
    expect(format.quantity(undefined, "hopAgingFactor")).toBeUndefined();
    expect(format.number(13.64488661, "%", "hopRemainingAlpha")).toBe(number("13.6"));
    expect(format.number(28.123456789, "l", "hopCalculation")).toBe(number("28.12"));
    expect(format.number(3.456789, "l", "hopCalculation")).toBe(number("3.46"));
    expect(format.number(60.1234567, "g", "hopCalculation")).toBe(number("60.1"));
    expect(format.number(1.234567, "vols", "carbonation")).toBe(number("1.2"));
    expect(format.number(0.002, "vols", "carbonation")).toBe(number("< 0.1"));
    expect(format.number(4.433123, "g/(L·vol)", "primingDetails")).toBe(number("4.433"));
    expect(format.number(123.456789, "g", "primingDetails")).toBe(number("123.5"));
    expect(format.number(0.123456, "bar", "carbonation")).toBe(number("0.12"));
    expect(format.number(12.345678, "C", "carbonation")).toBe(number("12.3"));
    expect(format.number(1.021, "sg", "carbonation")).toBe(number("1.0210"));
    expect(format.number(-12.35, "C", "carbonation")).toBe(number("-12.4"));
    expect(format.number(0.49, "g", "carbonation")).toBe("< 1");
    expect(format.number(-0.49, "g", "carbonation")).toBe("> -1");
  },
);

it.each([
  ["en", "."],
  ["ru", ","],
])("formats %s forecasts independently of whole recipe IBU", async (language, separator) => {
  const format = createQuantityFormatter(await localization(language), language);
  expect([undefined, null, 0, 0.04, 0.05, 24.94].map((value) => format.hopForecast(value))).toEqual(
    ["—", "—", "0 IBU", `<0${separator}1 IBU`, `0${separator}1 IBU`, `24${separator}9 IBU`],
  );
  expect(format.hopForecastRange(0.04, 0.05)).toBe(`<0${separator}1 – 0${separator}1 IBU`);
  expect(format.quantity({ unit: "IBUs", value: 24.94 }, "recipeTarget")).toBe("25 IBU");
});
