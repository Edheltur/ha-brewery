const regionalLocales: ReadonlyMap<string, string | undefined> = new Map([
  ["comma_decimal", "en-US"],
  ["decimal_comma", "de-DE"],
  ["space_comma", "fr-FR"],
  ["quote_decimal", "de-CH"],
  ["none", "en-US"],
  ["system", undefined],
]);

export function createNumberFormatter(
  language: string,
  format?: string,
  options?: Intl.NumberFormatOptions,
) {
  const locale =
    format && regionalLocales.has(format)
      ? regionalLocales.get(format)
      : language.replaceAll("_", "-");
  return new Intl.NumberFormat(locale, {
    ...options,
    useGrouping: format === "none" ? false : options?.useGrouping,
  });
}
