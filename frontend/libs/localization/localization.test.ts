import { describe, expect, it, vi } from "vitest";
import { createLocalization } from "./index";

const en = {
  card: { title: "Brewery", count: "{count, plural, one {# recipe} other {# recipes}}" },
};
const ru = { card: { title: "Пивоварение" } };

function setup(loadRussian = async () => ru) {
  const loadEnglish = vi.fn(async () => en);
  const loadRegional = vi.fn(async () => ({ card: { regional: "Регион" } }));
  const localization = createLocalization<typeof en>(
    { en: loadEnglish, ru: loadRussian, "ru-ru": loadRegional },
    "en",
  );
  return { ...localization, loadEnglish, loadRegional };
}

describe("localization", () => {
  it("loads the requested chain explicitly and uses the language of the resolved message", async () => {
    const loadRussian = vi.fn(async () => ru);
    const { state, setLocale, loadEnglish, loadRegional } = setup(loadRussian);
    expect(state.get().status).toBe("initial");
    expect(state.get().t("card.title")).toBeUndefined();
    expect(loadRussian).not.toHaveBeenCalled();
    await setLocale("RU_ru");

    const { t, translateDynamic, status } = state.get();
    expect(status).toBe("ready");
    expect(translateDynamic("card.regional")).toBe("Регион");
    expect(t("card.title")).toBe("Пивоварение");
    expect(t("card.count", { count: 21 })).toBe("21 recipes");
    expect(translateDynamic("card.missing")).toBe("card.missing");

    await setLocale("en");
    await setLocale("ru-RU");
    expect(loadRussian).toHaveBeenCalledOnce();
    expect(loadEnglish).toHaveBeenCalledOnce();
    expect(loadRegional).toHaveBeenCalledOnce();
  });

  it.each([
    async () => {
      throw new Error("request failed");
    },
    async () => ({ card: { title: "{" } }),
    async () => ({ card: { title: "{missing}" } }),
  ])("falls back after a resource or ICU error", async (loader) => {
    const { state, setLocale } = setup(loader);
    await setLocale("ru");
    expect(state.get().status).toBe("ready");
    expect(state.get().t("card.title")).toBe("Brewery");
  });

  it("ignores an outdated completion and keeps each context independent", async () => {
    const russian = Promise.withResolvers<typeof ru>();
    const first = setup(() => russian.promise);
    const second = setup();
    await Promise.all([first.setLocale("en"), second.setLocale("ru")]);

    const obsolete = first.setLocale("ru");
    expect(first.state.get().status).toBe("switching");
    expect(first.state.get().t("card.title")).toBe("Brewery");
    await first.setLocale("en");
    russian.resolve(ru);
    await obsolete;

    expect(first.state.get().status).toBe("ready");
    expect(first.state.get().t("card.title")).toBe("Brewery");
    expect(second.state.get().t("card.title")).toBe("Пивоварение");
  });
});
