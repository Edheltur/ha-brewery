import { describe, expect, it } from "vitest";
import en from "./locales/en.json";
import ru from "./locales/ru.json";
import { loadMessages } from "./localization";

describe("card localization", () => {
  it("ships the same keys in both languages", () => {
    expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort());
  });

  it("uses the base language for a regional tag and formats ICU plurals", async () => {
    const t = await loadMessages("ru-RU");
    expect(t("recipe_count", { count: 22 })).toBe("22 рецепта");
  });

  it("uses English grammar when the interface language is unavailable", async () => {
    const t = await loadMessages("uk");
    expect(t("recipe_count", { count: 21 })).toBe("21 recipes");
  });
});
