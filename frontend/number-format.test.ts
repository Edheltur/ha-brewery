import { expect, it } from "vitest";
import { createNumberFormatter } from "./number-format";

it.each([
  ["comma_decimal", "1,234.5"],
  ["decimal_comma", "1.234,5"],
  ["space_comma", "1\u202f234,5"],
  ["quote_decimal", "1'234.5"],
  ["none", "1234.5"],
])("honors HA's %s preference independently of the UI language", (format, expected) => {
  const value = createNumberFormatter("ru", format).format(1234.5);
  expect(value.replace("’", "'").replace("\u00a0", "\u202f")).toBe(expected);
});
