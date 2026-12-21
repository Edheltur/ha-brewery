import { expect, it } from "vitest";
import { createBreweryLocalization } from "../../shared/localization/localization";
import { formatFermentationDuration } from "./fermentation-duration";

it.each(["ru", "en"] as const)("formats compact fermentation units in %s", async (language) => {
  const localization = createBreweryLocalization();
  await localization.setLocale(language);
  const { t } = localization.state.get();
  const cases = [
    [0, "0 мин", "0 min"],
    [0.001, "< 1 мин", "< 1 min"],
    [59.99, "< 1 мин", "< 1 min"],
    [35 * 60, "35 мин", "35 min"],
    [0.07 * 86400, "1 ч 41 мин", "1 h 41 min"],
    [0.5 * 86400, "12 ч", "12 h"],
    [1.5 * 86400, "1 д 12 ч", "1 d 12 h"],
    [14.25 * 86400, "14 д 6 ч", "14 d 6 h"],
    [21 * 86400, "21 д", "21 d"],
    [3569, "59 мин", "59 min"],
    [3570, "1 ч", "1 h"],
    [3600, "1 ч", "1 h"],
    [86369, "23 ч 59 мин", "23 h 59 min"],
    [86370, "1 д", "1 d"],
    [86400, "1 д", "1 d"],
    [null, undefined, undefined],
    [-1, undefined, undefined],
    [NaN, undefined, undefined],
    [Infinity, undefined, undefined],
  ] as const;

  for (const [duration, ru, en] of cases) {
    for (const status of ["active", "ended"] as const) {
      expect(
        formatFermentationDuration(
          { status, duration, device: "device", abv: null, extract: null, delta: null },
          t,
        ),
        `${status}, ${duration} s`,
      ).toBe(language === "ru" ? ru : en);
    }
  }
  expect(
    formatFermentationDuration(
      { status: "waiting", duration: 0, device: "device", abv: null, extract: null, delta: null },
      t,
    ),
  ).toBeUndefined();
});
